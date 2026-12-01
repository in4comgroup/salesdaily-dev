import "server-only"

import { APICallError, type LanguageModel } from "ai"
import { z } from "zod"

type SearchLanguageModel = Extract<LanguageModel, { specificationVersion: "v4" }>
const tokens = z.number().int().nonnegative()
const searchResponse = z.object({
  id: z.string().optional(),
  model: z.string().optional(),
  status: z.enum(["completed", "incomplete"]),
  incomplete_details: z.object({ reason: z.string().optional() }).nullish(),
  output: z.array(z.object({
    type: z.string(),
    status: z.string().optional(),
    content: z.array(z.object({
      type: z.string(),
      text: z.string().optional(),
      annotations: z.array(z.object({
        type: z.string(),
        url: z.string().optional(),
        title: z.string().nullish(),
      })).nullish(),
    })).nullish(),
  })),
  usage: z.object({
    input_tokens: tokens.optional(),
    output_tokens: tokens.optional(),
    input_tokens_details: z.object({ cached_tokens: tokens.optional() }).nullish(),
    output_tokens_details: z.object({ reasoning_tokens: tokens.optional() }).nullish(),
  }).nullish(),
})

function citationUrl(raw: string): URL | null {
  const value = raw.trim()
  // AI Studio also returns citations with a bare domain.
  const candidate = /^[\p{L}\d.-]+\.[\p{L}\d-]+(?:[/?#]|$)/iu.test(value) ? `https://${value}` : value
  const url = URL.parse(candidate)
  return url && (url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password
    ? url
    : null
}

export function createYandexWebSearchModel(
  modelId: string,
  url: string,
  authorization: string,
  folderId: string,
): SearchLanguageModel {
  return {
    specificationVersion: "v4",
    provider: "yandex-ai-studio.responses",
    modelId,
    supportedUrls: {},
    async doGenerate({ prompt, temperature, maxOutputTokens, abortSignal, tools, responseFormat }) {
      if (tools?.length || responseFormat?.type === "json") {
        throw new Error("Yandex web search supports a dedicated text request")
      }
      const input = prompt.map(({ role, content }) => {
        if (role === "system") return { role, content }
        if (role !== "user" || content.some((part) => part.type !== "text")) {
          throw new Error("Yandex web search accepts only system and user text")
        }
        return { role, content: content.map((part) => part.type === "text" ? part.text : "").join("\n") }
      })
      const requestBody = {
        model: modelId,
        input,
        temperature,
        max_output_tokens: maxOutputTokens,
        max_tool_calls: 5,
        store: false,
        tools: [{ type: "web_search" }],
        tool_choice: "required",
      }
      const timeout = AbortSignal.timeout(45_000)
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: authorization,
          "Content-Type": "application/json",
          "x-project": folderId,
          "x-data-logging-enabled": "false",
        },
        body: JSON.stringify(requestBody),
        signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
        cache: "no-store",
        redirect: "error",
      })
      if (!response.ok) {
        throw new APICallError({
          message: `Yandex Responses web search: HTTP ${response.status}`,
          url,
          requestBodyValues: { model: modelId },
          statusCode: response.status,
        })
      }
      const parsed = searchResponse.safeParse(await response.json())
      if (!parsed.success) throw new Error("Yandex Responses web search returned an invalid response")
      const data = parsed.data

      const sources = new Map<string, { type: "source"; sourceType: "url"; id: string; url: string; title: string }>()
      const text: { type: "text"; text: string }[] = []
      for (const item of data.output) {
        if (item.type !== "message") continue
        for (const part of item.content ?? []) {
          if (part.type !== "output_text") continue
          if (part.text) text.push({ type: "text", text: part.text })
          for (const citation of part.annotations ?? []) {
            if (citation.type !== "url_citation" || !citation.url) continue
            const link = citationUrl(citation.url)
            if (!link || sources.has(link.href)) continue
            sources.set(link.href, {
              type: "source", sourceType: "url", id: link.href, url: link.href,
              title: citation.title?.trim() || link.hostname,
            })
          }
        }
      }
      const searches = data.output.filter((item) => item.type === "web_search_call")
      const webSearchCount = searches.filter((item) => item.status === "completed").length
      const rawReason = data.incomplete_details?.reason ?? data.status
      return {
        content: [...text, ...sources.values()],
        finishReason: {
          unified: data.status === "completed" ? "stop"
            : rawReason === "max_output_tokens" ? "length"
            : rawReason === "content_filter" ? "content-filter" : "other",
          raw: rawReason,
        },
        usage: {
          inputTokens: {
            total: data.usage?.input_tokens,
            noCache: undefined,
            cacheRead: data.usage?.input_tokens_details?.cached_tokens,
            cacheWrite: undefined,
          },
          outputTokens: {
            total: data.usage?.output_tokens,
            text: undefined,
            reasoning: data.usage?.output_tokens_details?.reasoning_tokens,
          },
        },
        providerMetadata: {
          yandex: { webSearchGrounded: sources.size > 0, ...(searches.length ? { webSearchCount } : {}) },
        },
        response: { id: data.id, modelId: data.model },
        warnings: [],
      }
    },
    async doStream() {
      throw new Error("Yandex web search runs as a non-streaming sub-call")
    },
  }
}
