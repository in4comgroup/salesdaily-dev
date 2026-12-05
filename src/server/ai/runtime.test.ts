import { afterEach, describe, expect, it, vi } from "vitest"
import { getAiProcess } from "@/server/ai/processes"
import { yandexAiStudioAdapter } from "@/server/ai/gateways/yandex-ai-studio"
import { parseAudioBytes } from "@/server/parsers/audio"
import { parseImageBytes } from "@/server/parsers/image"
import { parsePdfBytes } from "@/server/parsers/pdf"
import { analyzeAndAssembleEmail } from "@/server/parsers/text"
import { parseVideoBytes } from "@/server/parsers/video"
import { searchWeb } from "@/server/web-search"
import { aiGenerateText } from "./runtime"

const { resolveProcess, recordUsageEvent } = vi.hoisted(() => ({
  resolveProcess: vi.fn(),
  recordUsageEvent: vi.fn(),
}))
vi.mock("@/server/ai/registry/assignments", () => ({ resolveProcess }))
vi.mock("@/server/ai/usage", () => ({ recordUsageEvent }))
vi.mock("@/lib/nylas", () => ({ getNylasClient: vi.fn() }))
vi.mock("@/server/ai/budget", () => ({
  AiBudgetExceededError: class extends Error {},
  getOrgBudgetStatus: () => ({ exceeded: false }),
}))

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe("email parsing with Yandex structured output", () => {
  const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
  const bodyText = "Просим поставить 120 упаковок «Образец А»."
  const input = {
    sourceId: "imap:test", sourceSystem: "Email", subject: "Запрос поставки",
    senders: ["purchasing@example.test"], recipients: ["sales@example.test"], bodyHtml: "", bodyText,
    sourceCreatedAt: null, threadId: null, calendarEvent: null,
  }
  const context = { orgId: "test-org", userId: null }
  const analysis = {
    relevance: { isJunk: false, category: null, reason: "" }, language: "ru", summary: "Запрос поставки.",
    mentions: [], companies: [], organizations: [], products: ["Образец А"],
    mentionedPeople: [], participantDetails: [],
  }

  function respondWith(...responses: { content: string; finishReason?: string }[]) {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    resolveProcess.mockResolvedValue({
      process: getAiProcess("parsing.email"), gateway: { id: "yandex" }, adapter: yandexAiStudioAdapter,
      modelId, vendor: "yandex", fallbackModelIds: [],
      privacy: { zeroDataRetention: false, noPromptTraining: false },
    })
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      expect(JSON.parse(String(init.body)).response_format.type).toBe("json_schema")
      const { content, finishReason = "stop" } = responses.shift()!
      return Response.json({
        id: "parsed-email", model: modelId,
        choices: [{ index: 0, finish_reason: finishReason, message: { role: "assistant", content } }],
        usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
      })
    })
    vi.stubGlobal("fetch", fetch)
    return fetch
  }

  it("accepts a fenced JSON object and still validates it against the email schema", async () => {
    const fetch = respondWith({ content: ["```json", JSON.stringify({ ...analysis, contentMarkdown: bodyText }), "```"].join("\n") })
    const parsed = await analyzeAndAssembleEmail(context, input)
    expect(fetch).toHaveBeenCalledOnce()
    expect(parsed.markdown).toContain(bodyText)
    expect(parsed.analysis.products).toEqual(["Образец А"])
    expect(parsed.parserModel).toBe(modelId)
  })

  it("retries for metadata after truncation and preserves the untruncated source text", async () => {
    vi.stubEnv("AI_EMAIL_MAX_OUTPUT_TOKENS", "4096")
    const fetch = respondWith(
      { content: '{"summary":', finishReason: "length" },
      { content: JSON.stringify(analysis) },
    )
    const tail = "Перед отправкой согласуйте дату поставки."
    const longBody = `${bodyText}\n${"Text from the original email.\n".repeat(2100)}\n${tail}`
    const parsed = await analyzeAndAssembleEmail(context, { ...input, bodyText: longBody })
    expect(fetch).toHaveBeenCalledTimes(2)
    const requests = fetch.mock.calls.map(([, { body }]) => JSON.parse(String(body)))
    expect(requests.map(({ max_tokens }) => max_tokens)).toEqual([4096, 4096])
    expect(requests[0].response_format.json_schema.schema.properties).toHaveProperty("contentMarkdown")
    expect(requests[1].response_format.json_schema.schema.properties).not.toHaveProperty("contentMarkdown")
    expect(requests[1].messages.at(-1).content).not.toContain(tail)
    expect(parsed.markdown).toContain(longBody)
    expect(parsed.analysis.products).toEqual(["Образец А"])
    expect(parsed.parserModel).toBe(modelId)
  })

  it("keeps the failure if metadata is also truncated", async () => {
    const response = { content: '{"summary":', finishReason: "length" }
    const fetch = respondWith(response, response)
    await expect(analyzeAndAssembleEmail(context, input)).rejects.toThrow("модель достигла лимита длины ответа")
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it("records the failed call's usage and logs only structured diagnostics", async () => {
    vi.stubEnv("AI_EMAIL_MAX_OUTPUT_TOKENS", undefined)
    const privateText = "Private content from the model response"
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      respondWith({ content: `{"summary":"${privateText}`, finishReason: "length" }, { content: JSON.stringify(analysis) })
      await analyzeAndAssembleEmail(context, input)
      expect(recordUsageEvent).toHaveBeenNthCalledWith(1, expect.objectContaining({
        status: "error",
        requestModel: modelId,
        usage: expect.objectContaining({ inputTokens: 80, outputTokens: 30 }),
        info: expect.objectContaining({ responseId: "parsed-email", responseModel: modelId }),
      }))
      expect(warning).toHaveBeenCalledWith("[ai] Structured output validation failed", expect.any(String))
      const [, diagnostics] = warning.mock.calls.find(([message]) => message === "[ai] Structured output validation failed")!
      expect(JSON.parse(diagnostics)).toMatchObject({
        process: "parsing.email", gatewayId: "yandex", responseId: "parsed-email", finishReason: "length",
        inputTokens: 80, outputTokens: 30, maxOutputTokens: null,
      })
      expect(JSON.stringify(warning.mock.calls)).not.toContain(privateText)
      expect(JSON.stringify(warning.mock.calls)).not.toContain(bodyText)
    } finally {
      warning.mockRestore()
    }
  })

  it.each([
    ['{"summary":', "stop", "модель вернула некорректный JSON"],
    ["```json\n{}\n```", "stop", "ответ модели не соответствует схеме разбора"],
  ])("describes a failed response without returning partial email content", async (content, finish, message) => {
    const fetch = respondWith({ content, finishReason: finish })
    await expect(analyzeAndAssembleEmail(context, input)).rejects.toThrow(message)
    expect(fetch).toHaveBeenCalledOnce()
    expect(recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "error" }))
  })
})

describe("Yandex search through the AI runtime", () => {
  it.each(["chat.web_search", "clients.enrichment_research"] as const)(
    "routes %s to Responses and records search usage",
    async (process) => {
      vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
      vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
      const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
      const source = "https://example.com/news"
      resolveProcess.mockResolvedValue({
        process: getAiProcess(process),
        gateway: { id: "yandex" },
        adapter: yandexAiStudioAdapter,
        modelId,
        vendor: "yandex",
        fallbackModelIds: [],
        privacy: { zeroDataRetention: false, noPromptTraining: false },
      })
      const fetch = vi.fn(async (url: string) => {
        expect(url).toBe("https://ai.api.cloud.yandex.net/v1/responses")
        return Response.json({
          id: "test-search", status: "completed", model: modelId,
          output: [
            { type: "web_search_call", status: "completed" },
            { type: "message", content: [{
              type: "output_text", text: "Public news.",
              annotations: [{ type: "url_citation", url: source, title: "News" }],
            }] },
          ],
          usage: { input_tokens: 40, output_tokens: 10 },
        })
      })
      vi.stubGlobal("fetch", fetch)

      const context = { orgId: "test-org", userId: "test-user" }
      const result = process === "chat.web_search"
        ? await searchWeb("Find public news.", context)
        : await aiGenerateText({ ...context, process, capabilities: ["web_search"], prompt: "Find public company news." })

      expect(result.sources).toEqual([expect.objectContaining({ url: source, title: "News" })])
      if ("grounded" in result) expect(result.grounded).toBe(true)
      expect(fetch).toHaveBeenCalledOnce()
      expect(recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({
        status: "ok",
        requestModel: modelId,
        resolved: expect.objectContaining({ process: expect.objectContaining({ key: process }) }),
        usage: expect.objectContaining({ inputTokens: 40, outputTokens: 10 }),
        info: expect.objectContaining({ responseId: "test-search", webSearchGrounded: true, webSearchCount: 1 }),
      }))
    },
  )
})

it("sends extracted PDF text to the assigned Yandex model and keeps the parser result", async () => {
  vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
  vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
  const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
  const pages = "--- Page 1 ---\nSample package: 120"
  const markdown = "| Product | Quantity |\n| --- | ---: |\n| Sample package | 120 |"
  const extractPdfText = vi.fn().mockResolvedValue(pages)
  resolveProcess.mockResolvedValue({
    process: getAiProcess("parsing.pdf"),
    gateway: { id: "yandex" },
    adapter: { ...yandexAiStudioAdapter, extractPdfText },
    modelId,
    vendor: "yandex",
    fallbackModelIds: [],
    privacy: { zeroDataRetention: false, noPromptTraining: false },
  })
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://ai.api.cloud.yandex.net/v1/chat/completions")
    const body = JSON.parse(String(init.body))
    expect(body.messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining(pages) })
    expect(body.response_format.type).toBe("json_schema")
    return Response.json({
      id: "parsed-pdf", model: modelId,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        language: "en", summary: "Запрошено 120 упаковок.", senders: [], recipients: [],
        mentions: [], companies: [], products: ["Sample package"], mentionedPeople: [], urls: [],
        contentMarkdown: markdown,
      }) } }],
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    })
  })
  vi.stubGlobal("fetch", fetch)

  const parsed = await parsePdfBytes({
    bytes: Buffer.from("example PDF bytes"), fileName: "request.pdf", sourceId: "fixture:pdf",
    sourceSystem: "Files", parentSourceId: null, threadId: null,
    sourceCreatedAt: null, sourceReceivedAt: null,
  }, { orgId: "test-org", userId: null })
  expect(extractPdfText).toHaveBeenCalledOnce()
  expect(fetch).toHaveBeenCalledOnce()
  expect(parsed.markdown).toContain(markdown)
  expect(parsed.analysis.products).toEqual(["Sample package"])
  expect(parsed.parserModel).toBe(modelId)
})

describe("image parsing with Qwen through Yandex", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNoaGgAAAMEAYFL09IQAAAAAElFTkSuQmCC"
  const modelId = "gpt://test-folder/qwen3.6-35b-a3b/latest"
  const input = {
    bytes: Buffer.from(png, "base64"), fileName: "request.PNG", mediaType: "application/octet-stream",
    sourceId: "fixture:image", sourceSystem: "Files", parentSourceId: null, threadId: null,
    sourceCreatedAt: null, sourceReceivedAt: null,
  }
  const context = { orgId: "test-org", userId: null }

  function respondWith(content: string) {
    vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
    vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
    resolveProcess.mockResolvedValue({
      process: getAiProcess("parsing.image"), gateway: { id: "yandex" }, adapter: yandexAiStudioAdapter,
      modelId, vendor: "alibaba", fallbackModelIds: [],
      privacy: { zeroDataRetention: false, noPromptTraining: false },
    })
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe("https://ai.api.cloud.yandex.net/v1/chat/completions")
      const body = JSON.parse(String(init.body))
      expect(body.model).toBe(modelId)
      expect(body.response_format).toBeUndefined()
      expect(body.messages[0]).toMatchObject({ role: "system", content: expect.stringContaining('"isBoilerplate"') })
      expect(body.messages.at(-1)).toMatchObject({ role: "user", content: expect.arrayContaining([
        { type: "image_url", image_url: { url: `data:image/png;base64,${png}` } },
      ]) })
      return Response.json({
        id: "parsed-image", model: modelId,
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
        usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
      })
    })
    vi.stubGlobal("fetch", fetch)
    return fetch
  }

  it("sends the original image, parses fenced JSON and records the model call", async () => {
    const contentMarkdown = "Табличка «Образец А», 120 упаковок."
    const analysis = {
      isBoilerplate: false, language: "ru", summary: "Фото таблички.", senders: [], recipients: [],
      mentions: [], companies: [], products: ["Образец А"], mentionedPeople: [], urls: [], contentMarkdown,
    }
    const fetch = respondWith(["```json", JSON.stringify(analysis), "```"].join("\n"))
    const parsed = await parseImageBytes(input, context)
    expect(fetch).toHaveBeenCalledOnce()
    expect(parsed.markdown).toContain(contentMarkdown)
    expect(parsed.analysis.products).toEqual(["Образец А"])
    expect(parsed.decorative).toBe(false)
    expect(parsed.parserModel).toBe(modelId)
    expect(recordUsageEvent).toHaveBeenCalledWith(expect.objectContaining({ status: "ok", requestModel: modelId }))
  })

  it("rejects output that does not match the image schema", async () => {
    const fetch = respondWith('{"summary":"Only one field"}')
    await expect(parseImageBytes(input, context)).rejects.toThrow(/response did not match schema/i)
    expect(fetch).toHaveBeenCalledOnce()
  })
})

it("keeps the SpeechKit transcript and uses the assigned model only for audio metadata", async () => {
  vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
  vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
  const modelId = "gpt://test-folder/yandexgpt-5.1/latest"
  const transcribeAudio = vi.fn().mockResolvedValue({
    durationSeconds: 24,
    segments: [
      { speaker: "Speaker 1", startSeconds: 1, durationSeconds: 4, transcript: "Нужно 200 позиций." },
      { speaker: "Speaker 2", startSeconds: 6, durationSeconds: 3, transcript: "КП отправим до пятницы." },
    ],
  })
  resolveProcess.mockResolvedValue({
    process: getAiProcess("parsing.audio"), gateway: { id: "yandex" },
    adapter: { ...yandexAiStudioAdapter, transcribeAudio }, modelId, vendor: "yandex", fallbackModelIds: [],
    privacy: { zeroDataRetention: false, noPromptTraining: false },
  })
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe("https://ai.api.cloud.yandex.net/v1/chat/completions")
    const body = JSON.parse(String(init.body))
    expect(body.messages.at(-1)?.content).toContain("Speaker 2: КП отправим до пятницы.")
    expect(Object.keys(body.response_format.json_schema.schema.properties)).not.toContain("segments")
    return Response.json({
      id: "analyzed-audio", model: modelId,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        language: "ru", summary: "Обсудили коммерческое предложение.", mentions: [], companies: [],
        products: [], mentionedPeople: [], urls: [],
      }) } }],
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    })
  }))

  const parsed = await parseAudioBytes({
    bytes: Buffer.from("example audio"), fileName: "request.m4a", mediaType: "audio/mp4",
    sourceId: "fixture:audio", sourceSystem: "Files", parentSourceId: null, threadId: null,
    sourceCreatedAt: null, sourceReceivedAt: null,
  }, { orgId: "test-org", userId: null })
  expect(transcribeAudio).toHaveBeenCalledOnce()
  expect(parsed.transcript).toBe("Speaker 1: Нужно 200 позиций.\nSpeaker 2: КП отправим до пятницы.")
  expect(parsed.markdown).toContain("**0:06** · *3s* · **Speaker 2**")
  expect(parsed.metadata).toMatchObject({ durationSeconds: 24, speakerCount: 2 })
  expect(parsed.parserModel).toBe(modelId)
})

it.each([true, false])("sends sampled video frames and preserves separate source blocks (speech: %s)", async (hasSpeech) => {
  vi.stubEnv("YANDEX_AI_API_KEY", "test-key")
  vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
  const modelId = "gpt://test-folder/qwen3.6-35b-a3b"
  const prepareVideo = vi.fn().mockResolvedValue({
    durationSeconds: 11,
    frames: [{ atSeconds: 0, bytes: Buffer.from("first") }, { atSeconds: 9, bytes: Buffer.from("last") }],
    segments: hasSpeech ? [{
      startSeconds: 4, durationSeconds: 2, speaker: "Speaker 1", transcript: "Предложение до пятницы.",
    }] : [],
  })
  resolveProcess.mockResolvedValue({
    process: getAiProcess("parsing.video"), gateway: { id: "yandex" },
    adapter: { ...yandexAiStudioAdapter, prepareVideo }, modelId, vendor: "alibaba", fallbackModelIds: [],
    privacy: { zeroDataRetention: false, noPromptTraining: false },
  })
  const fetch = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    const parts = body.messages.at(-1).content
    expect(parts[0].text.includes("Speaker 1: Предложение до пятницы.")).toBe(hasSpeech)
    expect(parts[3]).toMatchObject({ type: "text", text: "Frame near 9 seconds" })
    expect(parts.filter(({ type }: { type: string }) => type === "image_url").map(({ image_url }: { image_url: { url: string } }) => image_url.url)).toEqual([
      `data:image/jpeg;base64,${Buffer.from("first").toString("base64")}`,
      `data:image/jpeg;base64,${Buffer.from("last").toString("base64")}`,
    ])
    return Response.json({
      id: "parsed-video", model: modelId,
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: JSON.stringify({
        language: "ru", videoSummary: "Карточки с надписями.", videoContent: "На кадрах указано 200 позиций.",
        audioSummary: "Обсудили срок предложения.", mentions: [], companies: ["Вектор"],
        products: [], mentionedPeople: [], urls: [],
      }) } }],
      usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 },
    })
  })
  vi.stubGlobal("fetch", fetch)
  const parsed = await parseVideoBytes({
    bytes: Buffer.from("example MP4"), fileName: "request.mp4", mediaType: "video/mp4",
    videoSourceId: "fixture:video", videoParentSourceId: "fixture:mail",
    audioSourceId: "fixture:video:audio", audioParentSourceId: "fixture:video",
    sourceSystem: "Files", threadId: null, sourceCreatedAt: null, sourceReceivedAt: null,
  }, { orgId: "test-org", userId: null })
  expect(fetch).toHaveBeenCalledOnce()
  expect(parsed.videoMarkdown).toContain('parent_source_id: "fixture:mail"')
  expect(parsed.videoMarkdown).toContain("На кадрах указано 200 позиций.")
  expect(parsed.audioMarkdown).toContain('parent_source_id: "fixture:video"')
  expect(parsed.audioMarkdown).toContain(hasSpeech ? "**0:04** · *2s* · **Speaker 1**" : "В видео нет речи.")
  expect(parsed.audioMarkdown.includes("Предложение до пятницы.")).toBe(hasSpeech)
  expect(parsed.metadata).toMatchObject({ durationSeconds: 11, speakerCount: hasSpeech ? 1 : 0 })
  expect(parsed.parserModel).toBe(modelId)
})
