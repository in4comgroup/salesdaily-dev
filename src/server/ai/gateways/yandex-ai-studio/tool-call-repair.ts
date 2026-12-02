import "server-only"

import type { LanguageModelMiddleware } from "ai"

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>
type StreamPart = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>["stream"] extends ReadableStream<infer Part>
  ? Part
  : never

const WEB_REQUEST = /^(?:(?:пожалуйста,?\s+)?(?:найди(?:те)?|поищи(?:те)?|проверь(?:те)?|посмотри(?:те)?)\s+в\s+(?:интернете|сети)\s+|(?:please\s+)?(?:search|look up)\s+(?:the\s+)?(?:web|internet)\s+(?:for\s+)?)/iu
const SEARCH_CALL = /^searchWeb\(\s*query\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*\)$/
const MAX_BUFFER = 1024
type RecoverableTool = "queryAnalytics" | "searchWeb"

function possibleCall(text: string, toolName: RecoverableTool): boolean {
  const start = text.trimStart()
  if ("```".startsWith(start)) return true
  const newline = start.indexOf("\n")
  if (start.startsWith("```") && newline < 0) return true
  const body = start.startsWith("```") ? start.slice(newline + 1).trimStart() : start
  if (body.startsWith("{")) {
    const key = `"${toolName}"`
    const firstKey = body.slice(1).trimStart()
    return key.startsWith(firstKey) || firstKey.startsWith(key)
  }
  if (toolName === "queryAnalytics") return body === ""
  return "searchWeb(".startsWith(body) || body.startsWith("searchWeb(")
}

function unwrapCodeBlock(text: string): string {
  const answer = text.trim()
  const fenced = /^\x60{3}[\w-]*[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/.exec(answer)
  return fenced ? fenced[1].trim() : answer
}

function parseSearchQuery(text: string, subject: string): string | null {
  const call = SEARCH_CALL.exec(text)
  try {
    const input = call ? { query: JSON.parse(call[1]) } : parseToolInput(text, "searchWeb")
    if (!input || Object.keys(input).length !== 1 || typeof input.query !== "string") return null
    const query = input.query.trim()
    // The correction can only search literal text from the current user request.
    const target = subject.replace(/^[«"“]/, "").toLowerCase()
    const tail = target.slice(query.length)
    return query && !/[\r\n]/.test(query) && target.startsWith(query.toLowerCase()) &&
      (!tail || /^[\s.,!?;:»"”]/.test(tail)) ? JSON.stringify({ query }) : null
  } catch {
    return null
  }
}

function parseToolInput(text: string, toolName: RecoverableTool): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text)
    if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== 1 || !Object.hasOwn(parsed, toolName)) {
      return null
    }
    const input = (parsed as Record<string, unknown>)[toolName]
    return input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null
  } catch {
    return null
  }
}

// Recover only the two supported read-only call shapes before the SDK dispatches tools.
export const yandexToolCallRepair: LanguageModelMiddleware = {
  specificationVersion: "v4",
  async wrapStream({ doStream, params }) {
    const result = await doStream()
    const choice = params.toolChoice
    const latest = params.prompt.at(-1)
    if (choice?.type === "none" || latest?.role !== "user") return result
    const analytics = params.tools?.length === 1 &&
      params.tools[0].type === "function" && params.tools[0].name === "queryAnalytics"
    const toolName = analytics ? "queryAnalytics" : "searchWeb"
    if (choice?.type === "tool" && choice.toolName !== toolName) return result
    let subject = ""
    if (!analytics) {
      if (latest.content.length !== 1 ||
          !params.tools?.some((tool) => tool.type === "function" && tool.name === "searchWeb")) return result
      const part = latest.content[0]
      if (part.type !== "text") return result
      const request = part.text.trim()
      const prefix = WEB_REQUEST.exec(request)
      if (!prefix) return result
      subject = request.slice(prefix[0].length)
    }
    let active = true
    let text = ""
    let textId: string | undefined
    const pending: StreamPart[] = []
    const release = (controller: TransformStreamDefaultController<StreamPart>) => {
      for (const chunk of pending) controller.enqueue(chunk)
      pending.length = 0
      active = false
    }

    return { ...result, stream: result.stream.pipeThrough(new TransformStream<StreamPart, StreamPart>({
      transform(chunk, controller) {
        if (active && chunk.type === "text-start" && !textId) {
          textId = chunk.id
          pending.push(chunk)
          return
        }
        if (active && chunk.type === "text-delta" && chunk.id === textId) {
          pending.push(chunk)
          text += chunk.delta
          if (text.length > MAX_BUFFER || !possibleCall(text, toolName)) release(controller)
          return
        }
        if (active && chunk.type === "text-end" && chunk.id === textId) {
          pending.push(chunk)
          return
        }
        if (active && chunk.type === "finish" &&
            (chunk.finishReason.unified === "stop" || chunk.finishReason.unified === "tool-calls")) {
          const body = unwrapCodeBlock(text)
          const input = analytics ? parseToolInput(body, toolName) : null
          // The SDK validates recovered arguments with the original tool's input schema.
          const args = analytics ? (input && JSON.stringify(input)) : parseSearchQuery(body, subject)
          if (args) {
            pending.length = 0
            active = false
            controller.enqueue({
              type: "tool-call",
              toolCallId: crypto.randomUUID(),
              toolName,
              input: args,
            })
            controller.enqueue({ ...chunk, finishReason: { unified: "tool-calls", raw: chunk.finishReason.raw } })
            return
          }
        }
        if (active && (chunk.type === "finish" || chunk.type.startsWith("tool-") ||
            chunk.type === "error" || chunk.type.startsWith("text-"))) release(controller)
        controller.enqueue(chunk)
      },
      flush: release,
    })) }
  },
}
