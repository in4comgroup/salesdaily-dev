import { writeFile } from "node:fs/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { transcribeWithSpeechKit } from "./speechkit"

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: exec }),
}))

function stubEncoder() {
  exec.mockImplementation(async (command: string, args: string[]) => {
    if (command === "ffmpeg") {
      expect(args).toContain("libopus")
      expect(args[args.indexOf("-ac") + 1]).toBe("1")
      await writeFile(args.at(-1)!, "fixture opus")
      return { stdout: "" }
    }
    if (command === "ffprobe") return { stdout: "14.5\n" }
    throw new Error(`Unexpected command ${command}`)
  })
}

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

describe("SpeechKit audio transcription", () => {
  it("keeps exact timing, normalized text and stable speaker labels", async () => {
    stubEncoder()
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "audio-id", done: false }))
      .mockResolvedValueOnce(Response.json({ id: "audio-id", done: true }))
      .mockResolvedValueOnce(new Response([
        { partial: { alternatives: [{ text: "Intermediate text" }] } },
        { channelTag: "1", audioCursors: { finalIndex: "0" }, final: { alternatives: [{ text: "двести", startTimeMs: "1500", endTimeMs: "3920" }] } },
        { channelTag: "1", finalRefinement: { finalIndex: "0", normalizedText: { alternatives: [{ text: "200 позиций." }] } } },
        { channelTag: "0", audioCursors: { finalIndex: "1" }, final: { alternatives: [{ text: "До пятницы.", words: [{ startTimeMs: "5010", endTimeMs: "7800" }] }] } },
        { audioCursors: { receivedDataMs: "14500" } },
      ].map((result) => JSON.stringify({ result })).join("\n")))
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
    vi.stubGlobal("fetch", fetch)
    await expect(transcribeWithSpeechKit(Buffer.from("source"), "Api-Key fixture")).resolves.toEqual({
      durationSeconds: 14.5,
      segments: [
        { speaker: "Speaker 1", startSeconds: 1.5, durationSeconds: 2.42, transcript: "200 позиций." },
        { speaker: "Speaker 2", startSeconds: 5.01, durationSeconds: 2.79, transcript: "До пятницы." },
      ],
    })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "https://stt.api.cloud.yandex.net/stt/v3/recognizeFileAsync",
      "https://operation.api.cloud.yandex.net/operations/audio-id",
      "https://stt.api.cloud.yandex.net/stt/v3/getRecognition?operation_id=audio-id",
      "https://stt.api.cloud.yandex.net/stt/v3/deleteRecognition?operation_id=audio-id",
    ])
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      content: Buffer.from("fixture opus").toString("base64"),
      speakerLabeling: { speakerLabeling: "SPEAKER_LABELING_ENABLED" },
      recognitionModel: { audioFormat: { containerAudio: { containerAudioType: "OGG_OPUS" } } },
    })
    expect(fetch.mock.calls.at(-1)?.[1].method).toBe("DELETE")
  })

  it("rejects an error event instead of returning the preceding transcript", async () => {
    stubEncoder()
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "audio-id", done: true }))
      .mockResolvedValueOnce(new Response([
        JSON.stringify({ result: { final: { alternatives: [{ text: "Recognized start", startTimeMs: "1", endTimeMs: "300" }] } } }),
        JSON.stringify({ error: { code: 13 } }),
      ].join("\n"))))
    await expect(transcribeWithSpeechKit(Buffer.from("source"), "Api-Key fixture"))
      .rejects.toThrow("SpeechKit returned an error in the recognition result")
  })

  it("does not re-submit a rejected recognition request", async () => {
    stubEncoder()
    const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    vi.stubGlobal("fetch", fetch)
    await expect(transcribeWithSpeechKit(Buffer.from("source"), "Api-Key fixture")).rejects.toThrow("SpeechKit HTTP 503")
    expect(fetch).toHaveBeenCalledOnce()
  })
})
