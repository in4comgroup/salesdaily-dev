import { NextRequest, NextResponse } from "next/server"
import { start } from "workflow/api"
import { runDailyPipeline } from "@/server/orchestration/daily-pipeline"
import { dailyPipelineWorkflow } from "@/workflows/daily-pipeline.workflow"

// Vercel Cron uses GET to enqueue its workflow. Kubernetes CronJobs use POST
// and wait for the pipeline outcome through the in-cluster Service.
async function handleCron(request: NextRequest) {
  const secret = process.env.CRON_SECRET
  const auth = request.headers.get("authorization")
  if (!secret || auth !== `Bearer ${secret}`) {
    return new NextResponse("Unauthorized", { status: 401 })
  }

  try {
    if (request.method === "POST") {
      const result = await runDailyPipeline({ trigger: "cron" })
      const ok = result.status === "success"
      return NextResponse.json({ ok, ...result }, { status: ok ? 200 : 500 })
    }
    await start(dailyPipelineWorkflow, [])
    return NextResponse.json({ ok: true, started: true })
  } catch (error) {
    console.error("[cron/daily] Pipeline trigger failed:", error)
    const message =
      error instanceof Error ? error.message : "Failed to start workflow"
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export const GET = handleCron
export const POST = handleCron
