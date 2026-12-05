import { constants, generateKeyPairSync, verify } from "node:crypto"
import { generateText, isStepCount, Output, streamText, tool } from "ai"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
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

beforeEach(() => {
  vi.stubEnv("YANDEX_AI_BILLING_AUTHORIZED_KEY", undefined)
  vi.stubEnv("YANDEX_AI_PRO_51_SKUS", undefined)
})

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("Yandex AI Studio adapter", () => {
  it.each([
    ["Найди в интернете официальный журнал изменений Yandex AI Studio. Назови дату.", "официальный журнал изменений Yandex AI Studio", "repaired"],
    ["Найди в интернете официальный журнал изменений Yandex AI Studio.", "официальный журнал изменений Yandex AI Studio", "json"],
    ["Покажи пример вызова searchWeb для журнала изменений.", "журнал изменений", "text"],
    ["Найди в интернете официальный журнал изменений Yandex AI Studio.", "другая организация", "text"],
    ["Найди в интернете документацию Yandex AI Studio.", "документацию Yandex AI Studio", "native"],
  ] as const)("handles the search output for %s", async (prompt, query, behavior) => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const uri = "gpt://test-folder/yandexgpt-5.1"
    const block = behavior === "json"
      ? `\x60\x60\x60json\n${JSON.stringify({ searchWeb: { query } })}\n\x60\x60\x60`
      : `\x60\x60\x60python\nsearchWeb(query=${JSON.stringify(query)})\n\x60\x60\x60`
    const execute = vi.fn(async () => ({ grounded: true, findings: "Release notes" }))
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      const request = JSON.parse(String(init.body))
      const followup = request.messages.some(({ role }: { role: string }) => role === "tool")
      const nativeCall = !followup && behavior === "native"
      const text = followup ? "Вот найденный журнал изменений." : block
      const deltas = nativeCall
        ? [{ tool_calls: [{
          index: 0, id: "native-tool", type: "function",
          function: { name: "searchWeb", arguments: JSON.stringify({ query }) },
        }] }]
        : [text.slice(0, 7), text.slice(7, 24), text.slice(24)].map((content) => ({ content }))
      const chunks = [
        ...deltas.map((delta) => ({
          id: "completion", model: uri, choices: [{ index: 0, delta, finish_reason: null }],
        })),
        {
          id: "completion", model: uri,
          choices: [{ index: 0, delta: {}, finish_reason: nativeCall ? "tool_calls" : "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
      ]
      return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
        headers: { "Content-Type": "text/event-stream" },
      })
    })
    vi.stubGlobal("fetch", fetch)

    const result = streamText({
      model: yandexAiStudioAdapter.languageModel(uri, gateway),
      prompt,
      tools: { searchWeb: tool({ inputSchema: z.object({ query: z.string() }), execute }) },
      stopWhen: isStepCount(2),
      maxRetries: 0,
    })

    const searched = behavior !== "text"
    expect(await result.text).toBe(searched ? "Вот найденный журнал изменений." : block)
    expect(fetch).toHaveBeenCalledTimes(searched ? 2 : 1)
    expect(execute).toHaveBeenCalledTimes(searched ? 1 : 0)
    if (searched) expect(execute).toHaveBeenCalledWith({ query }, expect.anything())
  })

  it("imports the current USD tariffs for Pro 5.1 using Billing SKU Get", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 })
    vi.stubEnv("YANDEX_AI_BILLING_AUTHORIZED_KEY", JSON.stringify({
      id: "test-key-id",
      service_account_id: "test-account",
      private_key: `PLEASE DO NOT REMOVE THIS LINE! Test header\n${privateKey.export({ type: "pkcs8", format: "pem" })}`,
    }))
    const meter = (id: string) => ({ id, pricingUnit: "1000 tokens", tokensPerUnit: 1000 })
    vi.stubEnv("YANDEX_AI_PRO_51_SKUS", JSON.stringify({
      input: meter("input-meter"), output: meter("output-meter"), cacheRead: meter("cached-meter"),
    }))
    const uri = "gpt://test-folder/yandexgpt-5.1"
    const other = "gpt://test-folder/aliceai-llm"
    const meterPrices = { "input-meter": "0.006", "output-meter": "0.012", "cached-meter": "0.003" }
    const pricingVersion = (type: string, effectiveTime: string, unitPrice: string) => ({
      type, effectiveTime, pricingExpressions: [{
        rates: [{ currency: "USD", startPricingQuantity: "0", unitPrice }],
      }],
    })
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith("/models")) return Response.json({ data: [{ id: uri }, { id: `${uri}/latest` }, { id: other }] })
      if (url.endsWith("/iam/v1/tokens")) {
        expect(init.method).toBe("POST")
        const [header, claims, signature] = JSON.parse(String(init.body)).jwt.split(".")
        expect(JSON.parse(Buffer.from(header, "base64url").toString())).toMatchObject({
          kid: "test-key-id", alg: "PS256",
        })
        expect(JSON.parse(Buffer.from(claims, "base64url").toString())).toMatchObject({
          iss: "test-account", aud: url,
        })
        expect(verify("sha256", Buffer.from(`${header}.${claims}`), {
          key: publicKey,
          padding: constants.RSA_PKCS1_PSS_PADDING,
          saltLength: constants.RSA_PSS_SALTLEN_DIGEST,
        }, Buffer.from(signature, "base64url"))).toBe(true)
        return Response.json({ iamToken: "test-iam-token" })
      }

      const request = new URL(url)
      const id = request.pathname.split("/").at(-1) as keyof typeof meterPrices
      expect(request.origin).toBe("https://billing.api.cloud.yandex.net")
      expect(request.searchParams.get("currency")).toBe("USD")
      expect(new Headers(init.headers).get("authorization")).toBe("Bearer test-iam-token")
      return Response.json({
        id, pricingUnit: "1000 tokens",
        pricingVersions: [
          pricingVersion("STREET_PRICE", "2020-01-01T00:00:00Z", "0.999"),
          pricingVersion("STREET_PRICE", "2021-01-01T00:00:00Z", meterPrices[id]),
          pricingVersion("CONTRACT_PRICE", "2022-01-01T00:00:00Z", "0.001"),
          pricingVersion("STREET_PRICE", "9999-01-01T00:00:00Z", "9"),
        ],
      })
    }))

    await expect(yandexAiStudioAdapter.listCatalog!(gateway)).resolves.toEqual([
      expect.objectContaining({ modelId: uri, costInput: 6, costOutput: 12, costCacheRead: 3 }),
      expect.objectContaining({ modelId: `${uri}/latest`, costInput: 6, costOutput: 12, costCacheRead: 3 }),
      expect.not.objectContaining({ costInput: expect.anything() }),
    ])
  })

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
        modelId: pilot.id, toolCall: true, structuredOutput: true, temperature: true, webSearch: true,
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

  it("uses documented catalog models for Chat Completions and keeps search on Pro 5.1", async () => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const supported = [
      "gpt://test-folder/yandexgpt/latest",
      "gpt://test-folder/yandexgpt/rc",
      "gpt://test-folder/yandexgpt-5.1",
      "gpt://test-folder/yandexgpt-5.1/latest",
      "gpt://test-folder/yandexgpt-5-pro",
      "gpt://test-folder/aliceai-llm",
      "gpt://test-folder/aliceai-llm-flash",
      "gpt://test-folder/deepseek-v4.1-flash/latest",
      "gpt://test-folder/qwen3.6-35b-a3b",
    ]
    const unsupported = [
      "gpt://test-folder/yandexgpt-5.1-custom",
      "gpt://other-folder/yandexgpt-5.1",
      "gpt://test-folder/speech-realtime-max-tts-live/latest",
      "art://test-folder/aliceai-image-art-3.0",
      "emb://test-folder/text-search-doc",
    ]
    const ids = [...supported, ...unsupported]
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ data: ids.map((id) => ({ id })) })))

    const models = await yandexAiStudioAdapter.listCatalog!(gateway)
    expect(models.map(({ modelId }) => modelId)).toEqual(ids)
    expect(models).toContainEqual(expect.objectContaining({
      modelId: "gpt://test-folder/deepseek-v4.1-flash/latest",
      structuredOutput: true,
      limitContext: 524_288,
    }))
    for (const modelId of supported) {
      expect(yandexAiStudioAdapter.supportsLanguageModel!(modelId)).toBe(true)
      expect(yandexAiStudioAdapter.languageModel(modelId, gateway)).toMatchObject({ modelId })
    }
    for (const modelId of unsupported) {
      expect(yandexAiStudioAdapter.supportsLanguageModel!(modelId)).toBe(false)
      expect(() => yandexAiStudioAdapter.languageModel(modelId, gateway)).toThrow("Unknown Yandex AI Studio model")
    }
    const searchModels = ["gpt://test-folder/yandexgpt-5.1", "gpt://test-folder/yandexgpt-5.1/latest"]
    expect(models.filter((model) => model.webSearch).map(({ modelId }) => modelId)).toEqual(searchModels)
    expect(ids.filter((id) => yandexAiStudioAdapter.webSearchModel!.supports(id))).toEqual(searchModels)
  })

  it.each([true, false])("returns only provider citations and reports search grounding (%s)", async (grounded) => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const uri = "gpt://test-folder/yandexgpt-5.1/latest"
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://ai.api.cloud.yandex.net/v1/responses")
      const headers = new Headers(init.headers)
      expect(headers.get("authorization")).toBe("Api-Key test-key")
      expect(headers.get("x-project")).toBe("test-folder")
      expect(headers.get("x-data-logging-enabled")).toBe("false")
      expect(JSON.parse(String(init.body))).toMatchObject({
        model: uri,
        input: [{ role: "system", content: "Research public information." }, { role: "user", content: "Find the release notes." }],
        tools: [{ type: "web_search" }],
        tool_choice: "required",
        temperature: 0,
        max_tool_calls: 5,
        store: false,
      })
      return Response.json({
        id: "response-id", model: uri, status: "completed",
        output: [
          { type: "web_search_call", status: "completed" },
          { type: "web_search_call", status: "failed" },
          { type: "message", content: [{
            type: "output_text", text: "The release notes are available at https://claimed.example.com.",
            annotations: [
              ...(grounded ? [
                { type: "url_citation", url: "docs.example.com/release", title: "" },
                { type: "url_citation", url: "https://docs.example.com/release" },
              ] : []),
              { type: "url_citation", url: "javascript:alert(1)" },
            ],
          }] },
        ],
        usage: { input_tokens: 30, output_tokens: 5, input_tokens_details: { cached_tokens: 10 } },
      })
    })
    vi.stubGlobal("fetch", fetch)

    const result = await generateText({
      model: yandexAiStudioAdapter.webSearchModel!.create(uri, gateway),
      instructions: "Research public information.",
      prompt: "Find the release notes.",
      temperature: 0,
      maxRetries: 0,
    })

    expect(fetch).toHaveBeenCalledOnce()
    expect(result.sources).toEqual(grounded ? [expect.objectContaining({
      sourceType: "url", url: "https://docs.example.com/release", title: "docs.example.com",
    })] : [])
    expect(result.usage).toMatchObject({ inputTokens: 30, outputTokens: 5, inputTokenDetails: { cacheReadTokens: 10 } })
    expect(yandexAiStudioAdapter.readResult(result, gateway)).toMatchObject({
      responseId: "response-id", responseModel: uri, webSearchGrounded: grounded, webSearchCount: 1,
    })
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

  it.each(["yandexgpt-5.1/latest", "yandexgpt-5-pro", "deepseek-v4.1-flash/latest"] as const)("sends structured text requests for %s", async (model) => {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    const uri = `gpt://test-folder/${model}`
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
