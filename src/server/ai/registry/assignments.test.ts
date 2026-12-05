import { afterEach, describe, expect, it, vi } from "vitest"
import { aiGateway, aiModel, aiProcessAssignment } from "@/db/schema"
import { invalidateAiRegistryCache, listCompatibleModelIds, listProcessStatuses, resolveProcess } from "./assignments"

const { from } = vi.hoisted(() => ({ from: vi.fn() }))
vi.mock("@/db/drizzle", () => ({ db: { select: () => ({ from }) } }))
vi.mock("@/server/platform-settings", () => ({
  getPlatformSetting: (key: string) => key === "ai.policy.allowed_vendors" ? [] : false,
}))

const primary = "gpt://test-folder/yandexgpt-5.1"
const fallback = `${primary}/latest`
const codeDefault = "google/gemini-3.1-flash-lite"
const unavailable = "gpt://test-folder/missing"
const deepSeek = "gpt://test-folder/deepseek-v4.1-flash/latest"

function mockRegistry(assignment: { primaryModelId: string; fallbackModelIds: string[] } | null) {
  vi.stubEnv("YANDEX_AI_FOLDER_ID", "test-folder")
  from.mockImplementation(async (table) => {
    if (table === aiGateway) {
      return [{ id: "yandex", adapter: "yandex-ai-studio", isEnabled: true, isDefault: true }]
    }
    if (table === aiProcessAssignment) {
      return assignment
        ? [{ ...assignment, processKey: "chat.assistant", gatewayId: "yandex", allowedModelIds: [] }]
        : []
    }
    if (table === aiModel) {
      return [
        { modelId: primary, toolCall: true, structuredOutput: true },
        { modelId: fallback, toolCall: true, structuredOutput: true },
        { modelId: "gpt://test-folder/yandexgpt-5-pro", toolCall: true, structuredOutput: true },
        { modelId: "gpt://test-folder/aliceai-llm-flash", toolCall: true },
        { modelId: "gpt://test-folder/qwen3.6-35b-a3b", inputModalities: ["text", "image"] },
        { modelId: deepSeek, toolCall: true, structuredOutput: true },
      ].map((model) => ({ gatewayId: "yandex", type: "language", isAvailable: true, ...model }))
    }
    throw new Error("Unexpected registry query")
  })
}

async function chatStatus(assignment: Parameters<typeof mockRegistry>[0]) {
  mockRegistry(assignment)
  return (await listProcessStatuses()).find(({ key }) => key === "chat.assistant")
}

afterEach(() => {
  invalidateAiRegistryCache()
  vi.unstubAllEnvs()
})

describe("AI process status", () => {
  it("reads assignment changes and resets committed by another instance", async () => {
    mockRegistry({ primaryModelId: primary, fallbackModelIds: [] })
    await resolveProcess("chat.assistant")

    const updated = await chatStatus({ primaryModelId: fallback, fallbackModelIds: [] })
    expect(updated).toMatchObject({
      assignment: { primaryModelId: fallback },
      effectiveModelId: fallback,
    })

    const reset = await chatStatus(null)
    expect(reset).toMatchObject({ assignment: null, isDefault: true })
  })

  it("omits the unused code default when the assigned Yandex model is compatible", async () => {
    const status = await chatStatus({ primaryModelId: primary, fallbackModelIds: [] })
    expect(status).toMatchObject({ effectiveModelId: primary, problems: [] })
  })

  it("reports an unavailable primary and shows the compatible assigned fallback", async () => {
    const status = await chatStatus({ primaryModelId: unavailable, fallbackModelIds: [fallback] })
    expect(status).toMatchObject({
      effectiveModelId: fallback,
      problems: [{ modelId: unavailable, problem: { reason: "unknown_model" } }],
    })
  })

  it("reports an unavailable assigned fallback even when the primary is compatible", async () => {
    const status = await chatStatus({ primaryModelId: primary, fallbackModelIds: [unavailable] })
    expect(status).toMatchObject({
      effectiveModelId: primary,
      problems: [{ modelId: unavailable, problem: { reason: "unknown_model" } }],
    })
  })

  it("checks the code default when there is no compatible assignment", async () => {
    const status = await chatStatus({ primaryModelId: unavailable, fallbackModelIds: [] })
    expect(status?.problems.map(({ modelId }) => modelId)).toEqual([unavailable, codeDefault])
  })

  it("checks the code default for an unassigned process", async () => {
    const status = await chatStatus(null)
    expect(status?.problems).toEqual([{ modelId: codeDefault, problem: { reason: "unknown_model" } }])
  })
})

describe("Yandex model picker", () => {
  it("offers models by the requirements of each process", async () => {
    mockRegistry(null)
    const pro5 = "gpt://test-folder/yandexgpt-5-pro"
    const flash = "gpt://test-folder/aliceai-llm-flash"
    const qwen = "gpt://test-folder/qwen3.6-35b-a3b"
    const [email, chat, pdf, images, audio, video, search, signals] = await Promise.all([
      listCompatibleModelIds("parsing.email", "yandex"),
      listCompatibleModelIds("chat.assistant", "yandex"),
      listCompatibleModelIds("parsing.pdf", "yandex"),
      listCompatibleModelIds("parsing.image", "yandex"),
      listCompatibleModelIds("parsing.audio", "yandex"),
      listCompatibleModelIds("parsing.video", "yandex"),
      listCompatibleModelIds("chat.web_search", "yandex"),
      listCompatibleModelIds("topics.signal_extraction", "yandex"),
    ])
    expect(email.compatible).toEqual([primary, fallback, pro5, deepSeek])
    expect(chat.compatible).toEqual([primary, fallback, pro5, flash, deepSeek])
    expect(pdf.compatible).toEqual([primary, fallback, pro5, deepSeek])
    expect(images.compatible).toEqual([qwen])
    expect(audio.compatible).toEqual([primary, fallback, pro5, deepSeek])
    expect(video.compatible).toEqual([qwen])
    expect(search.compatible).toEqual([primary, fallback])
    expect(signals.compatible).toEqual([primary, fallback, pro5, deepSeek])
  })
})
