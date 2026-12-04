import type { LanguageModelMiddleware } from "ai"
import { unwrapCodeBlock } from "./response-text"

// Qwen can read the original image. Ask for JSON in the prompt because native
// JSON Schema output for this vision model is not documented by Yandex.
// The SDK still validates the returned object against the caller's schema.
export const promptedImageOutput: LanguageModelMiddleware = {
  specificationVersion: "v4",
  async wrapGenerate({ doGenerate, model, params }) {
    const format = params.responseFormat
    if (format?.type !== "json" || !format.schema) return doGenerate()
    const hasImage = params.prompt.some((message) => message.role === "user" &&
      message.content.some((part) => part.type === "file" && part.mediaType.startsWith("image/")))
    if (!hasImage) return doGenerate()

    const instruction = `Return exactly one JSON object matching this schema. Do not include surrounding prose.\n${JSON.stringify(format.schema)}`
    const [first, ...rest] = params.prompt
    const prompt = first?.role === "system"
      ? [{ ...first, content: `${first.content}\n\n${instruction}` }, ...rest]
      : [{ role: "system" as const, content: instruction }, ...params.prompt]
    const result = await model.doGenerate({ ...params, prompt, responseFormat: undefined })
    return {
      ...result,
      content: result.content.map((part) => part.type === "text"
        ? { ...part, text: unwrapCodeBlock(part.text) }
        : part),
    }
  },
}
