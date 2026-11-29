import "server-only"

import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import type { AiGatewayAdapter } from "@/server/ai/types"

const MODEL_NAME = "yandexgpt-5.1"
const MODEL_ID = `yandex/${MODEL_NAME}`

export const yandexAiStudioAdapter: AiGatewayAdapter = {
  key: "yandex-ai-studio",
  requiresRegisteredModel: true,
  fallbackModelsSupported: false,
  privacyRouting: false,

  async listCatalog() {
    return [{
      modelId: MODEL_ID,
      name: "YandexGPT Pro 5.1",
      vendor: "yandex",
      type: "language",
      inputModalities: ["text"],
      outputModalities: ["text"],
      structuredOutput: true,
      limitContext: 32_768,
      raw: { model: MODEL_NAME },
    }]
  },

  languageModel(modelId, gateway) {
    if (modelId !== MODEL_ID) {
      throw new Error(`Unknown Yandex AI Studio model: ${modelId}`)
    }

    const keyName = gateway.credentialsEnv ?? "YANDEX_AI_API_KEY"
    const apiKey = process.env[keyName]?.trim()
    const folderId = process.env.YANDEX_AI_FOLDER_ID?.trim()
    if (!apiKey) throw new Error(`Missing Yandex AI Studio credential: ${keyName}`)
    if (!folderId) throw new Error("Missing YANDEX_AI_FOLDER_ID")

    const provider = createOpenAICompatible({
      name: "yandex-ai-studio",
      baseURL: "https://ai.api.cloud.yandex.net/v1",
      headers: {
        Authorization: `Api-Key ${apiKey}`,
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
