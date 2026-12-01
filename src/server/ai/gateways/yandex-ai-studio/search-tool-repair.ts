import "server-only"

import type { LanguageModelMiddleware } from "ai"

type WrapStream = NonNullable<LanguageModelMiddleware["wrapStream"]>
type StreamPart = Awaited<ReturnType<Parameters<WrapStream>[0]["doStream"]>>["stream"] extends ReadableStream<infer Part>
  ? Part
  : never

const WEB_REQUEST = /^(?:(?:пожалуйста,?\s+)?(?:найди(?:те)?|поищи(?:те)?|проверь(?:те)?|посмотри(?:те)?)\s+в\s+(?:интернете|сети)\s+|(?:please\s+)?(?:search|look up)\s+(?:the\s+)?(?:web|internet)\s+(?:for\s+)?)/iu
const SEARCH_CALL = /^searchWeb\(\s*query\s*=\s*("(?:[^"\\\r\n]|\\.)*")\s*\)$/
const MAX_BUFFER = 1024

function possibleCall(text: string): boolean {
  const start = text.trimStart()
  if ("```".startsWith(start)) return true
  const newline = start.indexOf("\n")
  if (start.startsWith("```") && newline < 0) return true
  const body = start.startsWith("```") ? start.slice(newline + 1).trimStart() : start
  return "searchWeb(".startsWith(body) || body.startsWith("searchWeb(")
}

function parseSearchQuery(text: string, subject: string): string | null {
  const answer = text.trim()
  const fenced = /^\x60{3}[\w-]*[ \t]*\r?\n([\s\S]+)\r?\n\x60{3}$/.exec(answer)
  const call = SEARCH_CALL.exec(fenced ? fenced[1].trim() : answer)
  if (!call) return null
  try {
    const query: string = JSON.parse(call[1]).trim()
    // The correction can only search literal text from the current user request.
    const target = subject.replace(/^[«"“]/, "").toLowerCase()
    const tail = target.slice(query.length)
    return query && !/[\r\n]/.test(query) && target.startsWith(query.toLowerCase()) &&
      (!tail || /^[\s.,!?;:»"”]/.test(tail)) ? query : null
  } catch {
    return null
  }
}

// Pro 5.1 sometimes prints a single search call instead of returning tool_calls.
// Recover that exact read-only call before the SDK dispatches tools.
export const yandexSearchToolRepair: LanguageModelMiddleware = {
  specificationVersion: "v4",
  async wrapStream({ doStream, params }) {
    const result = await doStream()
    const latest = params.prompt.at(-1)
    const choice = params.toolChoice
    if (choice?.type === "none" || (choice?.type === "tool" && choice.toolName !== "searchWeb")) return result
    if (latest?.role !== "user" || latest.content.length !== 1 ||
        !params.tools?.some((tool) => tool.type === "function" && tool.name === "searchWeb")) return result
    const part = latest.content[0]
    if (part.type !== "text") return result
    const request = part.text.trim()
    const prefix = WEB_REQUEST.exec(request)
    if (!prefix) return result
    const subject = request.slice(prefix[0].length)
    let active = true
    let text = ""
    let textId: string | undefined
    const pending: StreamPart[] = []
    const release = (controller: TransformStreamDefaultController<StreamPart>) => {
      for (const chunk of pending) controller.enqueue(chunk)
      pending.length = 0
      active = false
    }

    return { ...result, stream: result.stream.pipeThrough(new TransformStream<StreamPart, StreamPart>({
      transform(chunk, controller) {
        if (active && chunk.type === "text-start" && !textId) {
          textId = chunk.id
          pending.push(chunk)
          return
        }
        if (active && chunk.type === "text-delta" && chunk.id === textId) {
          pending.push(chunk)
          text += chunk.delta
          if (text.length > MAX_BUFFER || !possibleCall(text)) release(controller)
          return
        }
        if (active && chunk.type === "text-end" && chunk.id === textId) {
          pending.push(chunk)
          return
        }
        if (active && chunk.type === "finish" && chunk.finishReason.unified === "stop") {
          const query = parseSearchQuery(text, subject)
          if (query) {
            pending.length = 0
            active = false
            controller.enqueue({
              type: "tool-call",
              toolCallId: crypto.randomUUID(),
              toolName: "searchWeb",
              input: JSON.stringify({ query }),
            })
            controller.enqueue({ ...chunk, finishReason: { unified: "tool-calls", raw: chunk.finishReason.raw } })
            return
          }
        }
        if (active && (chunk.type === "finish" || chunk.type.startsWith("tool-") ||
            chunk.type === "error" || chunk.type.startsWith("text-"))) release(controller)
        controller.enqueue(chunk)
      },
      flush: release,
    })) }
  },
}
