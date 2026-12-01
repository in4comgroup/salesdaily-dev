import { beforeEach, describe, expect, it, vi } from "vitest"
import { getGatewayAdapter } from "@/server/ai/gateways"
import { getAiProcess } from "@/server/ai/processes"
import { recordUsageEvent } from "./usage"

const { getModelPrice, noteSpend, values } = vi.hoisted(() => ({
  getModelPrice: vi.fn(),
  noteSpend: vi.fn(),
  values: vi.fn(),
}))
vi.mock("@/db/drizzle", () => ({ db: { insert: () => ({ values }) } }))
vi.mock("@/server/ai/registry/assignments", () => ({ getModelPrice }))
vi.mock("@/server/ai/budget", () => ({ noteSpend }))
vi.mock("@/server/platform-settings", () => ({ getPlatformSetting: () => 10 }))

beforeEach(() => {
  vi.clearAllMocks()
  getModelPrice.mockResolvedValue({ input: 6, output: 12, cacheRead: 3, cacheWrite: null, webSearch: null })
})

describe("AI usage pricing model", () => {
  it.each([
    ["yandex-ai-studio", "gpt://folder/yandexgpt-5.1/latest", "gpt://folder/yandexgpt-5.1",
      "gpt://folder/yandexgpt-5.1/latest"],
    ["vercel-ai-gateway", "google/primary", "google/fallback", "google/fallback"],
  ])("prices %s usage and records the model returned by the provider", async (adapter, requestModel, responseModel, pricedModel) => {
    await recordUsageEvent({
      orgId: "test-org",
      userId: null,
      startedAt: new Date(),
      status: "ok",
      requestModel,
      info: { responseModel },
      usage: { inputTokens: 1000, outputTokens: 500, inputTokenDetails: { cacheReadTokens: 200 } },
      resolved: {
        process: getAiProcess("chat.assistant")!,
        adapter: getGatewayAdapter(adapter),
        gateway: {
          id: "test-gateway",
          name: "Test gateway",
          adapter,
          isEnabled: true,
          isDefault: false,
          catalogSources: ["gateway-api"],
          modelsDevProviderId: null,
          credentialsEnv: null,
          config: {},
          lastSyncedAt: null,
          lastSyncError: null,
          createdAt: new Date(),
          updatedAt: new Date(),
        },
        modelId: requestModel,
        vendor: null,
        fallbackModelIds: [],
        privacy: { zeroDataRetention: false, noPromptTraining: false },
      },
    })

    expect(getModelPrice).toHaveBeenCalledWith("test-gateway", pricedModel)
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      requestModel, responseModel, costEstimateUsd: "0.01140000", costActualUsd: null,
    }))
    expect(noteSpend).toHaveBeenCalledWith("test-org", 0.0114, 10)
  })
})
