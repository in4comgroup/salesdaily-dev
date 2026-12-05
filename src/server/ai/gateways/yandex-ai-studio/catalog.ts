import "server-only"

import type { NormalizedModel } from "@/server/ai/types"

type ModelDetails = Omit<NormalizedModel, "modelId" | "raw">

export const QWEN_VISION_MODEL = "qwen3.6-35b-a3b"

const textModel = { type: "language", inputModalities: ["text"], outputModalities: ["text"] }
const embeddingModel = { vendor: "yandex", type: "embedding", inputModalities: ["text"] }
const pro5 = {
  ...textModel, vendor: "yandex", name: "YandexGPT Pro 5", limitContext: 32_768,
  toolCall: true, structuredOutput: true,
}
const pro51 = {
  ...textModel,
  vendor: "yandex",
  name: "YandexGPT Pro 5.1",
  limitContext: 32_768,
  toolCall: true,
  structuredOutput: true,
  temperature: true,
}

// Model IDs come from /v1/models. The published model and API docs supply extra fields.
// https://aistudio.yandex.ru/ru/docs/ai-studio/concepts/generation/models
// https://aistudio.yandex.ru/ru/docs/ai-studio/concepts/generation/
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-function
// https://aistudio.yandex.ru/ru/docs/ai-studio/operations/generation/completions-structured
// https://aistudio.yandex.ru/ru/docs/ai-studio/concepts/agents/realtime
// https://aistudio.yandex.ru/ru/docs/ai-studio/concepts/embeddings
const modelDetails = new Map<string, ModelDetails>([
  ["gpt/yandexgpt-5.1", pro51],
  ["gpt/yandexgpt/rc", pro51],
  ["gpt/yandexgpt-5-pro", pro5],
  ["gpt/yandexgpt", pro5],
  ["gpt/aliceai-llm", { ...textModel, vendor: "yandex", name: "Alice AI LLM", limitContext: 65_536 }],
  ["gpt/aliceai-llm-flash", {
    ...textModel, vendor: "yandex", name: "Alice AI LLM Flash", limitContext: 65_536, toolCall: true,
  }],
  ["gpt/deepseek-v4.1-flash", {
    ...textModel, vendor: "deepseek", name: "DeepSeek V4.1 Flash",
    limitContext: 524_288, reasoning: true, openWeights: true, toolCall: true, structuredOutput: true,
  }],
  [`gpt/${QWEN_VISION_MODEL}`, {
    ...textModel, vendor: "alibaba", name: "Qwen3.6 35B", inputModalities: ["text", "image"],
    limitContext: 262_144, reasoning: true, openWeights: true,
  }],
  ["art/aliceai-image-art-3.0", {
    vendor: "yandex", name: "Alice AI ART", type: "image",
    inputModalities: ["text"], outputModalities: ["image"],
  }],
  ["gpt/speech-realtime-deepseek-v4-flash", {
    name: "Speech Realtime DeepSeek V4 Flash", type: "realtime",
    inputModalities: ["text", "audio"], outputModalities: ["text", "audio"], limitContext: 1_048_576,
  }],
  ["gpt/speech-realtime-max-tts-live", {
    vendor: "yandex", name: "Speech Realtime Max TTS Live", type: "realtime",
    inputModalities: ["text", "audio"], outputModalities: ["text", "audio"],
    limitContext: 1_048_576, limitOutput: 393_216, toolCall: true,
  }],
  ["gpt/speech-tts-live", {
    vendor: "yandex", name: "Speech TTS Live", type: "realtime",
    inputModalities: ["text"], outputModalities: ["audio"],
  }],
  ["emb/text-embeddings", { ...embeddingModel, name: "Yandex Text Embeddings" }],
  ["emb/text-search-doc", { ...embeddingModel, name: "Yandex Text Embeddings (doc) 1" }],
  ["emb/text-search-query", { ...embeddingModel, name: "Yandex Text Embeddings (query) 1" }],
  ["emb/text-embeddings-v2-doc", { ...embeddingModel, name: "Yandex Text Embeddings v2 (doc)" }],
  ["emb/text-embeddings-v2-query", { ...embeddingModel, name: "Yandex Text Embeddings v2 (query)" }],
])

function parseCatalogId(id: string) {
  const [, scheme, folder, path = ""] = /^([a-z][\w+.-]*):\/\/([^/]+)\/(.+)$/.exec(id) ?? []
  return { scheme, folder, path }
}

function detailsFor({ scheme, folder, path }: ReturnType<typeof parseCatalogId>, folderId: string) {
  if (folder !== folderId) return undefined
  const key = scheme === "emb"
    ? path.replace(/^([^/]+)\/(?:latest(?:@[\w-]+)?)?$/, "$1")
    : path.replace(/^([^/]+)\/latest$/, "$1")
  return modelDetails.get(`${scheme}/${key}`)
}

export function getCatalogModelDetails(id: string, folderId: string) {
  return detailsFor(parseCatalogId(id), folderId)
}

export function mapCatalogModel(raw: { id: string }, folderId: string): NormalizedModel {
  const parsed = parseCatalogId(raw.id)
  const { scheme, path } = parsed
  const type = { gpt: "language", emb: "embedding", art: "image" } as const
  return {
    modelId: raw.id,
    name: path || raw.id,
    type: scheme === "gpt" || scheme === "emb" || scheme === "art" ? type[scheme] : "unknown",
    ...detailsFor(parsed, folderId),
    raw,
  }
}
