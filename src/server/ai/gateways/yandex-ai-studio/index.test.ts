import { generateText, Output } from "ai"
import { afterEach, describe, expect, it, vi } from "vitest"
import { z } from "zod"
import type { GatewayConfig } from "@/server/ai/types"
import { yandexAiStudioAdapter } from "./index"

const gateway = {
  id: "yandex",
  name: "Yandex AI Studio",
  adapter: "yandex-ai-studio",
  catalogSources: ["gateway-api"],
  modelsDevProviderId: null,
  isEnabled: true,
  isDefault: false,
  config: {},
  credentialsEnv: "YANDEX_AI_API_KEY",
  lastSyncedAt: null,
  lastSyncError: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
} satisfies GatewayConfig

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("Yandex AI Studio adapter", () => {
  it("sends a structured text request and reports its usage and registry model", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const uri = "gpt://test-folder/yandexgpt-5.1"
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://ai.api.cloud.yandex.net/v1/chat/completions")
      const headers = new Headers(init.headers)
      expect(headers.get("authorization")).toBe("Api-Key test-key")
      expect(headers.get("openai-project")).toBe("test-folder")
      expect(headers.get("x-data-logging-enabled")).toBe("false")
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: uri,
        response_format: {
          type: "json_schema",
          json_schema: {
            strict: false,
            schema: { properties: { quantity: { type: "number" } } },
          },
        },
      })
      return Response.json({
        id: "completion-id",
        model: uri,
        choices: [{
          index: 0,
          message: { role: "assistant", content: '{"quantity":2}' },
          finish_reason: "stop",
        }],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    })
    vi.stubGlobal("fetch", fetch)

    const [catalogModel] = await yandexAiStudioAdapter.listCatalog!(gateway)
    const result = await generateText({
      model: yandexAiStudioAdapter.languageModel(catalogModel.modelId, gateway),
      prompt: "Two bottles",
      output: Output.object({ schema: z.object({ quantity: z.number() }) }),
      providerOptions: yandexAiStudioAdapter.callOptions({
        process: "orders.request_split",
        orgId: "test-org",
        userId: "test-user",
        fallbackModelIds: [],
        privacy: { zeroDataRetention: false, noPromptTraining: false },
      }, gateway),
      maxRetries: 0,
    })

    expect(fetch).toHaveBeenCalledOnce()
    expect(result.output).toEqual({ quantity: 2 })
    expect(result.usage).toMatchObject({ inputTokens: 10, outputTokens: 5 })
    expect(yandexAiStudioAdapter.readResult(result, gateway)).toMatchObject({
      responseId: "completion-id",
      responseIds: ["completion-id"],
      responseModel: catalogModel.modelId,
      providerName: "yandex",
    })
  })

  it("rejects foreign models and missing runtime configuration before making a request", () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "")
    const { languageModel } = yandexAiStudioAdapter
    expect(() => languageModel("foreign-model", gateway)).toThrow("Unknown Yandex AI Studio model")
    expect(() => languageModel("yandex/yandexgpt-5.1", gateway)).toThrow("YANDEX_AI_API_KEY")
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    expect(() => languageModel("yandex/yandexgpt-5.1", gateway)).toThrow("YANDEX_AI_FOLDER_ID")
  })
})
