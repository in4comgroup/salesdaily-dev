import { afterEach, describe, expect, it, vi } from "vitest"
import { getAiProcess } from "@/server/ai/processes"
import { yandexAiStudioAdapter } from "@/server/ai/gateways/yandex-ai-studio"
import { searchWeb } from "@/server/web-search"
import { aiGenerateText } from "./runtime"

const { resolveProcess, recordUsageEvent } = vi.hoisted(() => ({
  resolveProcess: vi.fn(),
  recordUsageEvent: vi.fn(),
}))
vi.mock("@/server/ai/registry/assignments", () => ({ resolveProcess }))
vi.mock("@/server/ai/usage", () => ({ recordUsageEvent }))
vi.mock("@/server/ai/budget", () => ({
  AiBudgetExceededError: class extends Error {},
  getOrgBudgetStatus: () => ({ exceeded: false }),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("Yandex search through the AI runtime", () => {
  it.each(["chat.web_search", "clients.enrichment_research"] as const)(
    "routes %s to Responses and records search usage",
    async (process) => {
      vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
      vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
      const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
      const source = "https://example.com/news"
      resolveProcess.mockResolvedValue({
        process: getAiProcess(process),
        gateway: { id: "yandex" },
        adapter: yandexAiStudioAdapter,
        modelId,
        vendor: "yandex",
        fallbackModelIds: [],
        privacy: { zeroDataRetention: false, noPromptTraining: false },
      })
      const fetch = vi.fn(async (url: string) => {
        expect(url).toBe("https://ai.api.cloud.yandex.net/v1/responses")
        return Response.json({
          id: "test-search", status: "completed", model: modelId,
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{
              type: "output_text", text: "Public news.",
              annotations: [{ type: "url_citation", url: source, title: "News" }],
            }] },
          ],
          usage: { input_tokens: 40, output_tokens: 10 },
        })
      })
      vi.stubGlobal("fetch", fetch)

      const context = { orgId: "test-org", userId: "test-user" }
      const result = process === "chat.web_search"
        ? await searchWeb("Find public news.", context)
        : await aiGenerateText({ ...context, process, capabilities: ["web_search"], prompt: "Find public company news." })

      expect(result.sources).toEqual([expect.objectContaining({ url: source, title: "News" })])
      if ("grounded" in result) expect(result.grounded).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
        status: "ok",
        requestModel: modelId,
        resolved: expect.objectContaining({ process: expect.objectContaining({ key: process }) }),
        usage: expect.objectContaining({ inputTokens: 40, outputTokens: 10 }),
        info: expect.objectContaining({ responseId: "test-search", webSearchGrounded: true, webSearchCount: 1 }),
      }))
    },
  )
})
