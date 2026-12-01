import { afterEach, describe, expect, it, vi } from "vitest"
import { aiGateway, aiModel, aiProcessAssignment } from "@/db/schema"
import { invalidateAiRegistryCache, listProcessStatuses } from "./assignments"

const { from } = vi.hoisted(() => ({ from: vi.fn() }))
vi.mock("@/db/drizzle", () => ({ db: { select: () => ({ from }) } }))
vi.mock("@/server/platform-settings", () => ({
  getPlatformSetting: (key: string) => key === "ai.policy.allowed_vendors" ? [] : false,
}))

const primary = "gpt://test-folder/yandexgpt-5.1"
const fallback = `${primary}/latest`
const codeDefault = "google/gemini-3.1-flash-lite"
const unavailable = "gpt://test-folder/missing"

async function chatStatus(assignment: { primaryModelId: string; fallbackModelIds: string[] } | null) {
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
      return [primary, fallback].map((modelId) => ({
        gatewayId: "yandex", modelId, type: "language", isAvailable: true, toolCall: true,
      }))
    }
    throw new Error("Unexpected registry query")
  })

  return (await listProcessStatuses()).find(({ key }) => key === "chat.assistant")
}

afterEach(() => {
  invalidateAiRegistryCache()
  vi.unstubAllEnvs()
})

describe("AI process status", () => {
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
