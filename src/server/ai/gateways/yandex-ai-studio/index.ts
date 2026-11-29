import "server-only"

import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { z } from "zod"
import type { AiGatewayAdapter, GatewayConfig, NormalizedModel } from "@/server/ai/types"

const BASE_URL = "https://ai.api.cloud.yandex.net/v1"
const MODEL_NAME = "yandexgpt-5.1"
const MODEL_ID = `yandex/${MODEL_NAME}`
const catalogResponse = z.object({
  data: z.array(z.looseObject({ id: z.string().trim().min(1) })),
})

function credentials(gateway: GatewayConfig) {
  const keyName = gateway.credentialsEnv ?? "YANDEX_AI_API_KEY"
  const apiKey = process.env[keyName]?.trim()
  const folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()
  if (!apiKey) throw new Error(`Missing Yandex AI Studio credential: ${keyName}`)
  if (!folderId) throw new Error("Missing YANDEX_AI_FOLDER_ID")
  return { authorization: `Api-Key ${apiKey}`, folderId }
}

function mapCatalogModel(raw: { id: string }, pilotUri: string): NormalizedModel {
  if (raw.id === pilotUri) {
    return {
      modelId: MODEL_ID,
      name: "YandexGPT Pro 5.1",
      vendor: "yandex",
      type: "language",
      inputModalities: ["text"],
      outputModalities: ["text"],
      structuredOutput: true,
      limitContext: 32_768,
      raw,
    }
  }

  const [, scheme, modelPath] = /^([a-z][\w+.-]*):\/\/[^/]+\/(.+)$/.exec(raw.id) ?? []
  const type = { gpt: "language", emb: "embedding", art: "image" } as const
  return {
    modelId: raw.id,
    name: modelPath ?? raw.id,
    type: scheme === "gpt" || scheme === "emb" || scheme === "art" ? type[scheme] : "unknown",
    raw,
  }
}

export const yandexAiStudioAdapter: AiGatewayAdapter = {
  key: "yandex-ai-studio",
  requiresRegisteredModel: true,
  fallbackModelsSupported: false,
  privacyRouting: false,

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

    // Preserve the assigned pilot ID. The API returns basic discovery metadata,
    // so new entries only get capabilities after the adapter supports them.
    const pilotUri = `gpt://${folderId}/${MODEL_NAME}`
    return result.data.data.map((model) => mapCatalogModel(model, pilotUri))
  },

  languageModel(modelId, gateway) {
    if (modelId !== MODEL_ID) {
      throw new Error(`Unknown Yandex AI Studio model: ${modelId}`)
    }

    const { authorization, folderId } = credentials(gateway)

    const provider = createOpenAICompatible({
      name: "yandex-ai-studio",
      baseURL: BASE_URL,
      headers: {
        Authorization: authorization,
        "OpenAI-Project": folderId,
        "x-data-logging-enabled": "false",
      },
      supportsStructuredOutputs: true,
      includeUsage: true,
    })
    return provider.languageModel(`gpt://${folderId}/${MODEL_NAME}`)
  },

  callOptions() {
    // Keep schema generation enabled and validate the actual result with Zod.
    return { openaiCompatible: { strictJsonSchema: false } }
  },

  readResult(result) {
    const response = (result.finalStep ?? result).response
    const model = response?.modelId
    const responseModel = model?.startsWith("gpt://") && model.split("/").at(-1) === MODEL_NAME
      ? MODEL_ID
      : model
    const responseIds = result.steps?.flatMap(({ response: step }) => step?.id ? [step.id] : [])
    return {
      responseId: response?.id,
      responseIds: responseIds?.length ? responseIds : response?.id ? [response.id] : undefined,
      responseModel,
      providerName: "yandex",
    }
  },

  capabilityTools() {
    return null
  },
}
