import { NextRequest } from "next/server"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import * as daily from "./daily/route"
import * as topics from "./topics/route"
import * as notifications from "./notifications/route"

const { start, runDailyPipeline, runTopicsPipeline, runAllNotificationChecks } = vi.hoisted(() => ({
  start: vi.fn(),
  runDailyPipeline: vi.fn(),
  runTopicsPipeline: vi.fn(),
  runAllNotificationChecks: vi.fn(),
}))
vi.mock("workflow/api", () => ({ start }))
vi.mock("@/workflows/daily-pipeline.workflow", () => ({ dailyPipelineWorkflow: "daily-workflow" }))
vi.mock("@/workflows/topics-pipeline.workflow", () => ({ topicsPipelineWorkflow: "topics-workflow" }))
vi.mock("@/server/orchestration/daily-pipeline", () => ({ runDailyPipeline }))
vi.mock("@/server/orchestration/topics-pipeline", () => ({ runTopicsPipeline }))
vi.mock("@/server/notifications/checks", () => ({ runAllNotificationChecks }))

function request(path: string, method: "GET" | "POST", authorization = "Bearer test-secret") {
  return new NextRequest(`http://crm/api/cron/${path}`, { method, headers: { authorization } })
}

beforeEach(() => {
  vi.stubEnv("CRON_SECRET", "test-secret")
})

afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllEnvs()
})

describe("cron routes", () => {
  const routes = [["daily", daily], ["topics", topics], ["notifications", notifications]] as const

  it.each(routes)("rejects an incorrect bearer for %s", async (path, route) => {
    expect((await route.GET(request(path, "GET", "Bearer wrong"))).status).toBe(401)
    expect((await route.POST(request(path, "POST", "Bearer wrong"))).status).toBe(401)
    expect(start).not.toHaveBeenCalled()
    expect(runDailyPipeline).not.toHaveBeenCalled()
    expect(runTopicsPipeline).not.toHaveBeenCalled()
    expect(runAllNotificationChecks).not.toHaveBeenCalled()
  })

  it("rejects requests without a configured secret", async () => {
    vi.stubEnv("CRON_SECRET", undefined)
    expect((await daily.POST(request("daily", "POST", "Bearer undefined"))).status).toBe(401)
    expect(runDailyPipeline).not.toHaveBeenCalled()
  })

  it.each([["daily", daily], ["topics", topics]] as const)(
    "queues the Vercel workflow on GET %s",
    async (path, route) => {
      const response = await route.GET(request(path, "GET"))
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true, started: true })
      expect(start).toHaveBeenCalledWith(`${path}-workflow`, [])
      expect(runDailyPipeline).not.toHaveBeenCalled()
      expect(runTopicsPipeline).not.toHaveBeenCalled()
    },
  )

  it.each([["success", 200], ["failed", 500]] as const)(
    "returns the daily pipeline's %s result to Kubernetes",
    async (status, httpStatus) => {
      runDailyPipeline.mockResolvedValue({ status, pipelineRunId: "daily-run" })
      const response = await daily.POST(request("daily", "POST"))
      expect(response.status).toBe(httpStatus)
      expect(await response.json()).toEqual({ ok: status === "success", status, pipelineRunId: "daily-run" })
      expect(runDailyPipeline).toHaveBeenCalledWith({ trigger: "cron" })
      expect(start).not.toHaveBeenCalled()
    },
  )

  it.each([["success", 200], ["failed", 500]] as const)(
    "returns a summary of the topics pipeline's %s result",
    async (status, httpStatus) => {
      const errors = status === "failed" ? [{ message: "provider failed" }] : []
      runTopicsPipeline.mockResolvedValue({ status, topicsRunId: "topics-run", orgsProcessed: 1, errors })
      const response = await topics.POST(request("topics", "POST"))
      expect(response.status).toBe(httpStatus)
      expect(await response.json()).toEqual({
        ok: status === "success", status, topicsRunId: "topics-run", orgsProcessed: 1, errorCount: errors.length,
      })
      expect(runTopicsPipeline).toHaveBeenCalledWith({ trigger: "cron" })
      expect(start).not.toHaveBeenCalled()
    },
  )

  it("identifies an already running topics pipeline", async () => {
    runTopicsPipeline.mockResolvedValue({ status: "skipped", reason: "already running", runningRunId: "in-flight" })
    const response = await topics.POST(request("topics", "POST"))
    expect(response.status).toBe(409)
    expect(await response.json()).toMatchObject({ ok: false, status: "skipped", runningRunId: "in-flight" })
  })

  it.each([
    ["success", { failedOrgs: 0, checkErrors: 0, purged: 0 }, 200],
    ["failed check", { failedOrgs: 0, checkErrors: 1, purged: 0 }, 500],
    ["failed organization", { failedOrgs: 1, checkErrors: 0, purged: 0 }, 500],
    ["failed cleanup", { failedOrgs: 0, checkErrors: 0, purged: null }, 500],
  ] as const)("returns notification status for %s", async (_label, result, httpStatus) => {
    runAllNotificationChecks.mockResolvedValue(result)
    const response = await notifications.POST(request("notifications", "POST"))
    expect(response.status).toBe(httpStatus)
    expect(await response.json()).toEqual({ ...result, ok: httpStatus === 200 })
  })
})
