import { writeFile } from "node:fs/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { prepareVideoForYandex } from "./video"

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: exec }),
}))

function stubMedia(hasAudio: boolean, duration = 11) {
  exec.mockImplementation(async (command: string, args: string[]) => {
    if (command === "ffprobe" && args.at(-1)?.endsWith("video.mp4")) {
      return { stdout: JSON.stringify({
        format: { duration: String(duration), start_time: "0" },
        streams: [
          { index: 0, codec_type: "video", disposition: { attached_pic: 1 } },
          { index: 1, codec_type: "video", duration: String(duration) },
          ...(hasAudio ? [{ index: 2, codec_type: "audio", start_time: "1.25" }] : []),
        ],
      }) }
    }
    if (command === "ffprobe") return { stdout: "8.9" }
    if (command === "ffmpeg") {
      await writeFile(args.at(-1)!, args.includes("-frames:v") ? "fixture JPEG" : "fixture Opus")
      return { stdout: "" }
    }
    throw new Error(`Unexpected command ${command}`)
  })
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("Yandex video preparation", () => {
  it("samples the video track and aligns the SpeechKit timings to the video start", async () => {
    stubMedia(true)
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "video-audio", done: true }))
      .mockResolvedValueOnce(Response.json({ result: { final: {
        alternatives: [{ text: "Предложение до пятницы.", startTimeMs: "200", endTimeMs: "1800" }],
      } } }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetch)
    const result = await prepareVideoForYandex(Buffer.from("source video"), () => "Api-Key fixture")
    expect(result.frames.map((frame) => frame.atSeconds)).toEqual([0, 5.5, 9.167])
    const frameCommands = exec.mock.calls.filter(([, args]) => args.includes("-frames:v"))
    expect(frameCommands.every(([, args]) => args[args.indexOf("-map") + 1] === "0:1")).toBe(true)
    expect(JSON.parse(fetch.mock.calls[0][1].body).content).toBe(Buffer.from("fixture Opus").toString("base64"))
    expect(result.segments).toEqual([{
      speaker: "Speaker 1", startSeconds: 1.45, durationSeconds: 1.6, transcript: "Предложение до пятницы.",
    }])
  })

  it("caps the number of frames and skips SpeechKit for a video without an audio track", async () => {
    stubMedia(false, 600)
    const credentials = vi.fn()
    const result = await prepareVideoForYandex(Buffer.from("silent video"), credentials)
    expect(result.frames).toHaveLength(8)
    expect(result.frames.at(-1)?.atSeconds).toBe(562.5)
    expect(result.segments).toEqual([])
    expect(credentials).not.toHaveBeenCalled()
  })
})
