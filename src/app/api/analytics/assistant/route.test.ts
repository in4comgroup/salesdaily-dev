import { afterEach, describe, expect, it, vi } from "vitest"
import { getAiProcess } from "@/server/ai/processes"
import { yandexAiStudioAdapter } from "@/server/ai/gateways/yandex-ai-studio"
import { parseSse } from "@/server/chat/eval/turn-result"
import { POST } from "./route"

const { resolveProcess, runAnalyticsQuery } = vi.hoisted(() => ({
  resolveProcess: vi.fn(),
  runAnalyticsQuery: vi.fn(),
}))
vi.mock("@/lib/get-session", () => ({
  getServerSession: async () => ({ session: { activeOrganizationId: "session-org" }, user: { id: "session-user" } }),
}))
vi.mock("@/server/analytics-query", () => ({
  computeAnalyticsBounds: async () => ({ first: "2026-10-01", last: "2026-11-30" }),
}))
vi.mock("@/server/analytics-semantic", () => ({ runAnalyticsQuery }))
vi.mock("@/server/ai/registry/assignments", () => ({ resolveProcess }))
vi.mock("@/server/ai/budget", () => ({ getOrgBudgetStatus: async () => ({ exceeded: false }) }))
vi.mock("@/server/ai/usage", () => ({ recordUsageEvent: vi.fn() }))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

const query = { measure: "revenue", dimension: "time.month", from: "2026-10-01", to: "2026-12-01", chart: "line" }

describe("analytics assistant tool calls", () => {
  it.each([
    ["printed", { queryAnalytics: query }, true],
    ["native", { queryAnalytics: query }, true],
    ["invalid measure", { queryAnalytics: { ...query, measure: "SELECT * FROM orders" } }, false],
    ["multiple tools", { queryAnalytics: query, draftCompany: {} }, false],
    ["different tool", { draftCompany: { name: "Example" } }, false],
  ] as const)("handles %s output", async (variant, output, runsQuery) => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
    resolveProcess.mockResolvedValue({
      process: getAiProcess("analytics.assistant"),
      gateway: { id: "yandex" },
      adapter: yandexAiStudioAdapter,
      modelId, vendor: "yandex", fallbackModelIds: [],
      privacy: { zeroDataRetention: false, noPromptTraining: false },
    })
    runAnalyticsQuery.mockResolvedValue({
      scalar: null,
      meta: { total: 130, rowCount: 1, measureLabel: "Выручка", dimensionLabel: "По месяцам", chart: "line" },
      rows: [{ label: "Октябрь", value: 130 }],
    })
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      const followup = request.messages.some(({ role }: { role: string }) => role === "tool")
      const native = !followup && variant === "native"
      const text = followup ? "Выручка за период — 130 ₽." : `\x60\x60\x60json\n${JSON.stringify(output)}\n\x60\x60\x60`
      const deltas = native
        ? [{ tool_calls: [{
          index: 0, id: "native-tool", type: "function",
          function: { name: "queryAnalytics", arguments: JSON.stringify(query) },
        }] }]
        : [text.slice(0, 9), text.slice(9, 20), text.slice(20)].map((content) => ({ content }))
      const chunks = [
        ...deltas.map((delta) => ({ id: "completion", model: modelId, choices: [{ index: 0, delta, finish_reason: null }] })),
        {
          id: "completion", model: modelId,
          choices: [{ index: 0, delta: {}, finish_reason: native ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
      ]
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    })
    vi.stubGlobal("fetch", fetch)

    const response = await POST(new Request("http://test/api/analytics/assistant", {
      method: "POST",
      body: JSON.stringify({
        messages: [{ id: "m", role: "user", parts: [{ type: "text", text: "Покажи выручку по месяцам." }] }],
      }),
    }))
    expect(response.status).toBe(200)
    const chunks = parseSse(await response.text())

    expect(runAnalyticsQuery).toHaveBeenCalledTimes(runsQuery ? 1 : 0)
    if (runsQuery) {
      expect(runAnalyticsQuery).toHaveBeenCalledWith("session-org", query, expect.anything())
      expect(chunks).toContainEqual(expect.objectContaining({
        type: "tool-output-available",
        output: expect.objectContaining({ total: 130, __render: expect.objectContaining({ rows: [{ label: "Октябрь", value: 130 }] }) }),
      }))
      expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.delta).join(""))
        .toBe("Выручка за период — 130 ₽.")
    } else {
      expect(chunks.some((chunk) => chunk.type === "tool-output-available")).toBe(false)
    }
  })
})
