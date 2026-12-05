import "server-only"

import {
  generateText,
  NoObjectGeneratedError,
  streamText,
  type Output,
  type GenerateTextResult,
  type StreamTextResult,
  type LanguageModel,
  type ModelMessage,
  type ToolSet,
} from "ai"
import type { AiProcessKey } from "@/server/ai/processes"
import { resolveProcess, type ResolvedProcess } from "@/server/ai/registry/assignments"
import { recordUsageEvent, sumUsage, type UsageLike } from "@/server/ai/usage"
import { AiBudgetExceededError, getOrgBudgetStatus } from "@/server/ai/budget"
import type {
  AiProviderOptions,
  AiResultInfo,
  AiResultLike,
  AiToolCapability,
} from "@/server/ai/types"

// Runtime entry points (docs/specs/models/01-gateway-providers.md §6).
//
// Business code calls aiGenerateText / aiStreamText with a PROCESS key —
// never a model id, a gateway or a vendor package. Per call:
//   1. resolve the process → gateway + model + fallbacks (03 §4);
//   2. the gateway adapter builds the model handle, provider options and
//      any capability tools (e.g. web search);
//   3. call AI SDK core with the caller's params;
//   4. record one usage event (ai_usage_event) per call — ok, error or
//      aborted; recording never breaks the call.
// The SDK result is returned unchanged; aiCallInfo(result) tells what ran.

type AnyOutput = Output.Output
// AI SDK 7 added a RUNTIME_CONTEXT type parameter (shared state for tools /
// prepareStep). The runtime does not use it, so it is the SDK default shape.
type RuntimeContext = Record<string, unknown>
type GenerateParams<TOOLS extends ToolSet, OUTPUT extends AnyOutput> = Parameters<
  typeof generateText<TOOLS, RuntimeContext, OUTPUT>
>[0]
type StreamParams<TOOLS extends ToolSet, OUTPUT extends AnyOutput> = Parameters<
  typeof streamText<TOOLS, RuntimeContext, OUTPUT>
>[0]

/**
 * Who and what a call is for. `orgId` and `userId` are required keys: pass
 * null explicitly when there is none (background jobs have no user). A call
 * without an organization must say `systemCall: true`.
 */
export type AiCallContext = {
  process: AiProcessKey
  userId: string | null
  // User's pick, only honoured for user-selectable processes and only from
  // the admin-allowed list; otherwise ignored.
  requestedModelId?: string | null
  // Vendor tools to attach, supplied by the gateway adapter for the
  // resolved model (e.g. "web_search" → Google grounding on Google models).
  capabilities?: AiToolCapability[]
  // Optional business reference stored on the usage event, e.g.
  // { sourceItemId }.
  ref?: Record<string, unknown>
  // A person waits for this call right now (e.g. a file parsed when an AI
  // chat message is sent): the DAILY budget gate treats it like an
  // interactive process. The monthly limit is unchanged.
  interactive?: boolean
} & ({ orgId: string; systemCall?: false } | { orgId: null; systemCall: true })

export type AiCallInfo = AiResultInfo & {
  process: string
  gatewayId: string
  requestModel: string
}

// Result object → what ran. Results are SDK class instances (getters), so
// they are not copied or extended; the info sits beside them.
const callInfo = new WeakMap<object, { resolved: ResolvedProcess }>()

export class AiCapabilityUnavailableError extends Error {}
export { AiBudgetExceededError }

/**
 * Budget gate (docs/specs/models/07-daily-budget.md + 08-monthly-limit.md). Background
 * processes are refused when the org's budget is used up (a `blocked`
 * usage event is written, then AiBudgetExceededError is thrown); interactive
 * processes run anyway and only log — except those marked
 * `stopAtMonthlyLimit` (the AI chat, docs/specs/ai-chat Q15), which are
 * refused once the MONTHLY limit is used up. Calls without an org are not budgeted.
 */
async function enforceBudget(ctx: AiCallContext, resolved: ResolvedProcess) {
  if (!ctx.orgId) return
  const status = await getOrgBudgetStatus(ctx.orgId)
  if (!status.exceeded) return
  // The monthly limit wins the message when both are used up.
  const monthUsedUp = status.monthly.level === "exceeded"
  const period: "day" | "month" = monthUsedUp ? "month" : "day"
  const budget = period === "month" ? status.monthly.budgetUsd : status.budgetUsd
  const spent = period === "month" ? status.monthly.spentUsd : status.spentUsd
  const interactiveStops = resolved.process.stopAtMonthlyLimit === true && monthUsedUp
  if ((resolved.process.kind === "interactive" || (ctx.interactive === true && !monthUsedUp)) && !interactiveStops) {
    console.warn(
      `[ai] ${period === "month" ? "monthly limit" : "daily budget"} used up for org ${ctx.orgId} ($${spent.toFixed(2)} of $${budget}); interactive process ${ctx.process} runs anyway`,
    )
    return
  }
  await recordUsageEvent({
    resolved,
    orgId: ctx.orgId,
    userId: ctx.userId,
    ref: ctx.ref,
    startedAt: new Date(),
    status: "blocked",
    blockedBy: period,
    requestModel: resolved.modelId,
  })
  throw new AiBudgetExceededError(ctx.orgId, budget, spent, period)
}

function prepare(
  ctx: AiCallContext,
  resolved: ResolvedProcess,
  modelId: string,
  fallbackModelIds: string[],
  callerTools: ToolSet | undefined,
  callerProviderOptions: AiProviderOptions | undefined,
) {
  const { adapter, gateway } = resolved
  let tools: ToolSet | undefined = callerTools
  let model: LanguageModel | undefined
  for (const cap of ctx.capabilities ?? []) {
    if (cap === "web_search" && adapter.webSearchModel?.supports(modelId)) {
      model = adapter.webSearchModel.create(modelId, gateway)
      continue
    }
    const capTools = adapter.capabilityTools(cap, { modelId, vendor: resolved.vendor })
    if (!capTools) {
      throw new AiCapabilityUnavailableError(
        `Capability ${cap} is not available for ${modelId} (process ${ctx.process})`,
      )
    }
    tools = { ...(tools ?? {}), ...capTools }
  }
  const gatewayOptions = adapter.callOptions(
    {
      process: ctx.process,
      orgId: ctx.orgId,
      userId: ctx.userId,
      fallbackModelIds: adapter.fallbackModelsSupported ? fallbackModelIds : [],
      privacy: resolved.privacy,
    },
    gateway,
  )
  // Caller options (e.g. a vendor's thinking config) are merged per vendor key.
  const providerOptions: AiProviderOptions = { ...(callerProviderOptions ?? {}) }
  for (const [k, v] of Object.entries(gatewayOptions)) {
    providerOptions[k] = { ...(providerOptions[k] ?? {}), ...v }
  }
  return {
    model: model ?? adapter.languageModel(modelId, gateway),
    tools,
    providerOptions,
  }
}

function applySettings<T extends { temperature?: number; maxOutputTokens?: number }>(
  params: T,
  settings: ResolvedProcess["assignmentSettings"],
): T {
  if (!settings) return params
  return {
    ...params,
    ...(params.temperature === undefined && settings.temperature !== undefined
      ? { temperature: settings.temperature }
      : {}),
    ...(params.maxOutputTokens === undefined && settings.maxOutputTokens !== undefined
      ? { maxOutputTokens: settings.maxOutputTokens }
      : {}),
  }
}

function splitContext<T extends AiCallContext>(args: T) {
  const { process, orgId, userId, requestedModelId, capabilities, systemCall, ref, interactive, ...params } = args
  return {
    ctx: { process, orgId, userId, requestedModelId, capabilities, systemCall, ref, interactive } as AiCallContext,
    params,
  }
}

export async function aiGenerateText<
  TOOLS extends ToolSet = ToolSet,
  OUTPUT extends AnyOutput = Output.Output<string, string>,
>(
  args: AiCallContext & Omit<GenerateParams<TOOLS, OUTPUT>, "model"> & {
    prepareInput?: (resolved: ResolvedProcess) => Promise<{ messages: ModelMessage[]; output?: OUTPUT }>
  },
): Promise<GenerateTextResult<TOOLS, RuntimeContext, OUTPUT>> {
  const { prepareInput, ...call } = args
  const { ctx, params } = splitContext(call)
  const resolved = await resolveProcess(ctx.process, ctx.requestedModelId)
  await enforceBudget(ctx, resolved)
  const base = applySettings(
    // Pass-through: the caller's params are the SDK params minus `model`
    // (v7's prompt-or-messages union does not survive Omit, hence unknown).
    params as unknown as Omit<GenerateParams<TOOLS, OUTPUT>, "model">,
    resolved.assignmentSettings,
  )
  const prepared = await prepareInput?.(resolved)

  // Gateways without their own model fallback: retry the list here.
  const chain = resolved.adapter.fallbackModelsSupported
    ? [resolved.modelId]
    : [resolved.modelId, ...resolved.fallbackModelIds]
  let lastError: unknown
  for (const [i, modelId] of chain.entries()) {
    const startedAt = new Date()
    try {
      const { model, tools, providerOptions } = prepare(
        ctx,
        resolved,
        modelId,
        resolved.fallbackModelIds,
        base.tools as ToolSet | undefined,
        base.providerOptions,
      )
      const result = await generateText<TOOLS, RuntimeContext, OUTPUT>({
        ...base,
        ...prepared,
        model,
        ...(tools ? { tools: tools as TOOLS } : {}),
        providerOptions,
      } as GenerateParams<TOOLS, OUTPUT>)
      callInfo.set(result, { resolved: { ...resolved, modelId } })
      await recordUsageEvent({
        resolved,
        orgId: ctx.orgId,
        userId: ctx.userId,
        ref: ctx.ref,
        startedAt,
        status: "ok",
        // v7: `usage` is the total over all steps (v6 `totalUsage`).
        usage: result.usage as UsageLike,
        steps: result.steps.length,
        info: resolved.adapter.readResult(result, resolved.gateway),
        requestModel: modelId,
      })
      return result
    } catch (error) {
      lastError = error
      const structuredError = NoObjectGeneratedError.isInstance(error) ? error : null
      let info: AiResultInfo | undefined
      if (structuredError) {
        const response = structuredError.response
        const gatewayInfo = resolved.adapter.readResult({ response }, resolved.gateway)
        info = {
          ...gatewayInfo,
          responseId: gatewayInfo.responseId ?? response?.id,
          responseModel: gatewayInfo.responseModel ?? response?.modelId,
        }
        console.warn("[ai] Structured output validation failed", JSON.stringify({
          process: ctx.process,
          gatewayId: resolved.gateway.id,
          requestModel: modelId,
          responseModel: info.responseModel,
          responseId: info.responseId,
          finishReason: structuredError.finishReason,
          inputTokens: structuredError.usage?.inputTokens,
          outputTokens: structuredError.usage?.outputTokens,
          reasoningTokens: structuredError.usage?.outputTokenDetails?.reasoningTokens,
          maxOutputTokens: base.maxOutputTokens ?? null,
          nextModel: chain[i + 1],
        }))
      }
      if (!(error instanceof AiCapabilityUnavailableError)) {
        await recordUsageEvent({
          resolved,
          orgId: ctx.orgId,
          userId: ctx.userId,
          ref: ctx.ref,
          startedAt,
          status: "error",
          error,
          usage: structuredError?.usage,
          info,
          requestModel: modelId,
        })
      }
      if (i === chain.length - 1 || error instanceof AiCapabilityUnavailableError) throw error
      if (!structuredError) console.warn(`[ai] ${ctx.process}: ${modelId} failed, trying next fallback`, error)
    }
  }
  throw lastError
}

export async function aiStreamText<
  TOOLS extends ToolSet = ToolSet,
  OUTPUT extends AnyOutput = Output.Output<string, string, never>,
>(
  args: AiCallContext & Omit<StreamParams<TOOLS, OUTPUT>, "model">,
): Promise<StreamTextResult<TOOLS, RuntimeContext, OUTPUT>> {
  const { ctx, params } = splitContext(args)
  const resolved = await resolveProcess(ctx.process, ctx.requestedModelId)
  await enforceBudget(ctx, resolved)
  const base = applySettings(
    params as unknown as Omit<StreamParams<TOOLS, OUTPUT>, "model">,
    resolved.assignmentSettings,
  )
  // Streams rely on gateway-side fallbacks only (a mid-stream retry would
  // duplicate output).
  const { model, tools, providerOptions } = prepare(
    ctx,
    resolved,
    resolved.modelId,
    resolved.fallbackModelIds,
    base.tools as ToolSet | undefined,
    base.providerOptions,
  )
  const startedAt = new Date()
  const record = (
    status: "ok" | "error" | "aborted",
    extra: Partial<Parameters<typeof recordUsageEvent>[0]>,
  ) =>
    recordUsageEvent({
      resolved,
      orgId: ctx.orgId,
      userId: ctx.userId,
      ref: ctx.ref,
      startedAt,
      status,
      requestModel: resolved.modelId,
      ...extra,
    })
  // v7 renamed onFinish → onEnd (onFinish is a deprecated alias). Callers
  // may still pass either; both run after the usage row is written.
  const { onEnd, onFinish, onError, onAbort } = base
  const result = streamText<TOOLS, RuntimeContext, OUTPUT>({
    ...base,
    model,
    ...(tools ? { tools: tools as TOOLS } : {}),
    providerOptions,
    // Usage recording wraps the caller's own callbacks (which still run).
    onFinish: undefined,
    onEnd: async (event) => {
      await record("ok", {
        // v7: `usage` is the total over all steps (v6 `totalUsage`).
        usage: event.usage as UsageLike,
        steps: event.steps.length,
        info: resolved.adapter.readResult(event, resolved.gateway),
      })
      await onEnd?.(event)
      await onFinish?.(event)
    },
    onError: async (event) => {
      await record("error", { error: event.error })
      await onError?.(event)
    },
    onAbort: async (event) => {
      await record("aborted", {
        usage: sumUsage(event.steps.map((s) => s.usage as UsageLike)),
        steps: event.steps.length,
        info: event.steps.length
          ? resolved.adapter.readResult(
              { ...event.steps[event.steps.length - 1], steps: event.steps },
              resolved.gateway,
            )
          : null,
      })
      await onAbort?.(event)
    },
  } as StreamParams<TOOLS, OUTPUT>)
  callInfo.set(result, { resolved })
  return result
}

/**
 * What actually ran for a result of aiGenerateText / aiStreamText, in
 * OpenTelemetry GenAI terms. `responseModel` falls back to the requested
 * model when the gateway does not report one. Use it e.g. to stamp
 * `source_item.parser_model`.
 */
export function aiCallInfo(result: object & AiResultLike): AiCallInfo | null {
  const entry = callInfo.get(result)
  if (!entry) return null
  const { resolved } = entry
  const info = resolved.adapter.readResult(result, resolved.gateway)
  return {
    ...info,
    responseModel: info.responseModel ?? resolved.modelId,
    process: resolved.process.key,
    gatewayId: resolved.gateway.id,
    requestModel: resolved.modelId,
  }
}
