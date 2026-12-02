// Yandex keeps these compatibility aliases alongside the versioned model URIs.
export function isLegacyYandexModelUri(modelId: string): boolean {
  return /^gpt:\/\/[^/]+\/yandexgpt\/(?:latest|rc)$/.test(modelId)
}
