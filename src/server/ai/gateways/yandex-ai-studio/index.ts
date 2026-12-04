import "server-only"

import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { wrapLanguageModel } from "ai"
import { z } from "zod"
import type { AiGatewayAdapter, GatewayConfig } from "@/server/ai/types"
import { getCatalogModelDetails, mapCatalogModel, QWEN_VISION_MODEL } from "./catalog"
import { promptedImageOutput } from "./image-output"
import { extractPdfTextForYandex } from "./pdf"
import { transcribeWithSpeechKit } from "./speechkit"
import { prepareVideoForYandex } from "./video"
import { listPro51Prices } from "./pricing"
import { createYandexWebSearchModel } from "./web-search"
import { yandexToolCallRepair } from "./tool-call-repair"

const BASE_URL = "https://ai.api.cloud.yandex.net/v1"
const MODEL_NAME = "yandexgpt-5.1"
const catalogResponse = z.object({
  data: z.array(z.looseObject({ id: z.string().trim().min(1) })),
})
const searchMetadata = z.object({
  yandex: z.object({
    webSearchGrounded: z.boolean(),
    webSearchCount: z.number().int().nonnegative().optional(),
  }),
})

function credentials(gateway: GatewayConfig) {
  const keyName = gateway.credentialsEnv ?? "YANDEX_AI_API_KEY"
  const apiKey = process.env[keyName]?.trim()
  const folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()
  if (!apiKey) throw new Error(`Missing Yandex AI Studio credential: ${keyName}`)
  if (!folderId) throw new Error("Missing YANDEX_AI_FOLDER_ID")
  return { authorization: `Api-Key ${apiKey}`, folderId }
}

function isPro51(uri: string, folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()): boolean {
  if (!folderId) return false
  const modelUri = `gpt://${folderId}/${MODEL_NAME}`
  return uri === modelUri || uri === `${modelUri}/latest`
}

function isQwenVision(uri: string, folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()): boolean {
  if (!folderId) return false
  const modelUri = `gpt://${folderId}/${QWEN_VISION_MODEL}`
  return uri === modelUri || uri === `${modelUri}/latest`
}

function speechKitAuthorization(gateway: GatewayConfig, zeroDataRetention: boolean): string {
  if (zeroDataRetention) throw new Error("SpeechKit is unavailable under the zero data retention policy")
  const key = process.env.YANDEX_SPEECHKIT_API_KEY?.trim()
  return key ? `Api-Key ${key}` : credentials(gateway).authorization
}

export const yandexAiStudioAdapter: AiGatewayAdapter = {
  key: "yandex-ai-studio",
  requiresRegisteredModel: true,
  fallbackModelsSupported: false,
  privacyRouting: false,
  supportsLanguageModel(modelId) {
    const folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()
    return !!folderId && getCatalogModelDetails(modelId, folderId)?.type === "language"
  },
  supportsPromptedImageOutput: isQwenVision,
  extractPdfText(bytes, gateway, { zeroDataRetention }) {
    return extractPdfTextForYandex(bytes, () => credentials(gateway), zeroDataRetention)
  },
  transcribeAudio(bytes, gateway, { zeroDataRetention }) {
    return transcribeWithSpeechKit(bytes, speechKitAuthorization(gateway, zeroDataRetention))
  },
  prepareVideo(bytes, gateway, { zeroDataRetention }) {
    return prepareVideoForYandex(bytes, () => speechKitAuthorization(gateway, zeroDataRetention))
  },
  webSearchModel: {
    supports: isPro51,
    create(modelId, gateway) {
      const { authorization, folderId } = credentials(gateway)
      return createYandexWebSearchModel(modelId, `${BASE_URL}/responses`, authorization, folderId)
    },
  },

  async listCatalog(gateway) {
    const { authorization, folderId } = credentials(gateway)
    const response = await fetch(`${BASE_URL}/models`, {
      headers: { Authorization: authorization, "x-project": folderId },
      cache: "no-store",
      signal: AbortSignal.timeout(30_000),
    })
    if (!response.ok) {
      throw new Error(`Yandex AI Studio /models: HTTP ${response.status}`)
    }

    const result = catalogResponse.safeParse(await response.json())
    if (!result.success) throw new Error("Yandex AI Studio /models: invalid model list")

    const models = result.data.data.map((model) => mapCatalogModel(model, folderId))
    if (!models.some(({ modelId }) => isPro51(modelId, folderId))) return models
    const prices = await listPro51Prices()
    return models.map((model) =>
      isPro51(model.modelId, folderId) ? { ...model, ...prices, webSearch: true } : model,
    )
  },

  languageModel(modelId, gateway) {
    const { authorization, folderId } = credentials(gateway)
    const details = getCatalogModelDetails(modelId, folderId)
    if (details?.type !== "language") {
      throw new Error(`Unknown Yandex AI Studio model: ${modelId}`)
    }

    const provider = createOpenAICompatible({
      name: "yandex-ai-studio",
      baseURL: BASE_URL,
      headers: {
        Authorization: authorization,
        "OpenAI-Project": folderId,
        "x-data-logging-enabled": "false",
      },
      supportsStructuredOutputs: details.structuredOutput === true,
      includeUsage: true,
    })
    return wrapLanguageModel({
      model: provider.languageModel(modelId),
      middleware: isQwenVision(modelId, folderId)
        ? [promptedImageOutput, yandexToolCallRepair]
        : yandexToolCallRepair,
    })
  },

  callOptions() {
    // Keep schema generation enabled and validate the actual result with Zod.
    return { openaiCompatible: { strictJsonSchema: false } }
  },

  readResult(result) {
    const step = result.finalStep ?? result
    const response = step.response
    const search = searchMetadata.safeParse(step.providerMetadata)
    const responseIds = result.steps?.flatMap(({ response: step }) => step?.id ? [step.id] : [])
    return {
      responseId: response?.id,
      responseIds: responseIds?.length ? responseIds : response?.id ? [response.id] : undefined,
      responseModel: response?.modelId,
      providerName: "yandex",
      ...(search.success ? search.data.yandex : {}),
    }
  },

  capabilityTools() {
    return null
  },
}
