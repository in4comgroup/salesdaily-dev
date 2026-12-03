import { afterEach, describe, expect, it, vi } from "vitest"
import { getAiProcess } from "@/server/ai/processes"
import { yandexAiStudioAdapter } from "@/server/ai/gateways/yandex-ai-studio"
import { parsePdfBytes } from "@/server/parsers/pdf"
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

it("sends extracted PDF text to the assigned Yandex model and keeps the parser result", async () => {
  vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
  vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
  const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
  const pages = "--- Page 1 ---\nSample package: 120"
  const markdown = "| Product | Quantity |\n| --- | ---: |\n| Sample package | 120 |"
  const extractPdfText = vi.fn().mockResolvedValue(pages)
  resolveProcess.mockResolvedValue({
    process: getAiProcess("parsing.pdf"),
    gateway: { id: "yandex" },
    adapter: { ...yandexAiStudioAdapter, extractPdfText },
    modelId,
    vendor: "yandex",
    fallbackModelIds: [],
    privacy: { zeroDataRetention: false, noPromptTraining: false },
  })
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://ai.api.cloud.yandex.net/v1/chat/completions")
    const body = JSON.parse(String(init.body))
    expect(body.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining(pages) })
    expect(body.response_format.type).toBe("json_schema")
    return Response.json({
      id: "parsed-pdf", model: modelId,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        language: "en", summary: "Запрошено 120 упаковок.", senders: [], recipients: [],
        mentions: [], companies: [], products: ["Sample package"], mentionedPeople: [], urls: [],
        contentMarkdown: markdown,
      }) } }],
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    })
  })
  vi.stubGlobal("fetch", fetch)

  const parsed = await parsePdfBytes({
    bytes: Buffer.from("example PDF bytes"), fileName: "request.pdf", sourceId: "fixture:pdf",
    sourceSystem: "Files", parentSourceId: null, threadId: null,
    sourceCreatedAt: null, sourceReceivedAt: null,
  }, { orgId: "test-org", userId: null })
  expect(extractPdfText).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
  expect(parsed.markdown).toContain(markdown)
  expect(parsed.analysis.products).toEqual(["Sample package"])
  expect(parsed.parserModel).toBe(modelId)
})
