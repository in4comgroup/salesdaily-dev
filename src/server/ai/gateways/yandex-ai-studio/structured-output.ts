import type { LanguageModelMiddleware } from "ai"
import { unwrapCodeBlock } from "./response-text"

export function yandexStructuredOutput(promptImageSchema: boolean): LanguageModelMiddleware {
  return {
    specificationVersion: "v4",
    async wrapGenerate({ doGenerate, model, params }) {
      const format = params.responseFormat
      if (format?.type !== "json") return doGenerate()

      // Qwen uses the schema in the prompt when images are attached.
      const hasImage = promptImageSchema && params.prompt.some((message) => message.role === "user" &&
        message.content.some((part) => part.type === "file" && part.mediaType.startsWith("image/")))
      let result: Awaited<ReturnType<typeof doGenerate>>
      if (hasImage && format.schema) {
        const instruction = `Return exactly one JSON object matching this schema. Do not include surrounding prose.\n${JSON.stringify(format.schema)}`
        const [first, ...rest] = params.prompt
        const prompt = first?.role === "system"
          ? [{ ...first, content: `${first.content}\n\n${instruction}` }, ...rest]
          : [{ role: "system" as const, content: instruction }, ...params.prompt]
        result = await model.doGenerate({ ...params, prompt, responseFormat: undefined })
      } else {
        result = await doGenerate()
      }

      // Remove only a whole-response fence. The SDK still parses and validates the JSON.
      return {
        ...result,
        ...(result.structuredOutputText === undefined ? {} : {
          structuredOutputText: unwrapCodeBlock(result.structuredOutputText),
        }),
        content: result.content.map((part) => part.type === "text"
          ? { ...part, text: unwrapCodeBlock(part.text) }
          : part),
      }
    },
  }
}
