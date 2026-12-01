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
  it("imports every provider model under its catalog ID", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const pilot = { id: "gpt://test-folder/yandexgpt-5.1/latest", owned_by: "Yandex" }
    const legacy = { id: "gpt://test-folder/yandexgpt/rc" }
    const text = { id: "gpt://test-folder/aliceai-llm/latest", owned_by: "Yandex" }
    const embedding = { id: "emb://test-folder/text-embeddings/latest@version" }
    const other = { id: "other://test-folder/new-model" }
    const vision = { id: "gpt://test-folder/qwen3.6-35b-a3b" }
    const image = { id: "art://test-folder/aliceai-image-art-3.0" }
    const voice = { id: "gpt://test-folder/speech-realtime-max-tts-live/latest" }
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://ai.api.cloud.yandex.net/v1/models")
      const headers = new Headers(init.headers)
      expect(headers.get("authorization")).toBe("Api-Key test-key")
      expect(headers.get("x-project")).toBe("test-folder")
      return Response.json({ object: "list", data: [legacy, pilot, text, embedding, other, vision, image, voice] })
    })
    vi.stubGlobal("fetch", fetch)

    const models = await yandexAiStudioAdapter.listCatalog!(gateway)

    await expect(yandexAiStudioAdapter.listCatalog!(gateway)).resolves.toEqual(models)
    expect(models).toEqual([
      expect.objectContaining({ modelId: legacy.id, name: "YandexGPT Pro 5.1", raw: legacy }),
      expect.objectContaining({
        modelId: pilot.id, toolCall: true, structuredOutput: true, temperature: true,
        limitContext: 32_768, raw: pilot,
      }),
      expect.objectContaining({ modelId: text.id, name: "Alice AI LLM", limitContext: 65_536, raw: text }),
      expect.objectContaining({ modelId: embedding.id, type: "embedding", inputModalities: ["text"], raw: embedding }),
      { modelId: other.id, name: "new-model", type: "unknown", raw: other },
      expect.objectContaining({ modelId: vision.id, inputModalities: ["text", "image"], raw: vision }),
      expect.objectContaining({ modelId: image.id, type: "image", outputModalities: ["image"], raw: image }),
      expect.objectContaining({ modelId: voice.id, type: "realtime", limitOutput: 393_216, raw: voice }),
    ])
  })

  it("keeps catalog metadata separate from language model execution support", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const ids = [
      "gpt://test-folder/yandexgpt/latest",
      "gpt://test-folder/aliceai-llm-flash",
      "gpt://test-folder/yandexgpt-5.1-custom",
      "gpt://other-folder/yandexgpt-5.1",
    ]
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: ids.map((id) => ({ id })) })))

    const models = await yandexAiStudioAdapter.listCatalog!(gateway)
    expect(models.map(({ modelId }) => modelId)).toEqual(ids)
    expect(models[0].structuredOutput).toBe(true)
    expect(models[1].toolCall).toBe(true)
    expect(models.slice(2).map(({ toolCall, structuredOutput }) => [toolCall, structuredOutput]))
      .toEqual([[undefined, undefined], [undefined, undefined]])
    for (const model of models) {
      expect(yandexAiStudioAdapter.supportsLanguageModel!(model.modelId)).toBe(false)
      expect(() => yandexAiStudioAdapter.languageModel(model.modelId, gateway))
        .toThrow("Unknown Yandex AI Studio model")
    }
    expect(yandexAiStudioAdapter.supportsLanguageModel!("gpt://test-folder/yandexgpt-5.1")).toBe(true)
    expect(yandexAiStudioAdapter.supportsLanguageModel!("gpt://test-folder/yandexgpt-5.1/latest")).toBe(true)
  })

  it("fails catalog sync on HTTP errors or malformed responses", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ data: [{ id: "valid" }, { id: null }] }))
    vi.stubGlobal("fetch", fetch)

    await expect(yandexAiStudioAdapter.listCatalog!(gateway)).rejects.toThrow("HTTP 403")
    await expect(yandexAiStudioAdapter.listCatalog!(gateway)).rejects.toThrow("invalid model list")
  })

  it("sends a structured text request and reports its usage and registry model", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const uri = "gpt://test-folder/yandexgpt-5.1/latest"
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

    const result = await generateText({
      model: yandexAiStudioAdapter.languageModel(uri, gateway),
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
      responseModel: uri,
      providerName: "yandex",
    })
  })

  it("rejects foreign models and missing runtime configuration before making a request", () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "")
    const { languageModel } = yandexAiStudioAdapter
    const uri = "gpt://test-folder/yandexgpt-5.1/latest"
    expect(() => languageModel(uri, gateway)).toThrow("YANDEX_AI_API_KEY")
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    expect(() => languageModel(uri, gateway)).toThrow("YANDEX_AI_FOLDER_ID")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    expect(() => languageModel("yandex/yandexgpt-5.1", gateway))
      .toThrow("Unknown Yandex AI Studio model")
  })
})
