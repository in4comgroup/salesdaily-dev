import "server-only"

import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"
import type { AudioTranscription } from "@/server/ai/types"

const exec = promisify(execFile)
const SPEECHKIT_URL = "https://stt.api.cloud.yandex.net/stt/v3"
const OPERATION_URL = "https://operation.api.cloud.yandex.net/operations"
const MAX_DURATION_SECONDS = 4 * 60 * 60
const MAX_REQUEST_AUDIO_BYTES = 60_000_000
const TRANSCRIPTION_TIMEOUT_MS = 90_000
const POLL_DELAY_MS = 2_000

const integer = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative())
const timing = z.object({ startTimeMs: integer.optional(), endTimeMs: integer.optional() })
const alternative = timing.extend({ text: z.string(), words: z.array(timing).optional() })
const hypothesis = z.object({ channelTag: z.string().optional(), alternatives: z.array(alternative) })
const event = z.object({
  audioCursors: z.object({ receivedDataMs: integer.optional(), finalIndex: integer.optional() }).optional(),
  channelTag: z.string().optional(),
  final: hypothesis.optional(),
  partial: hypothesis.optional(),
  finalRefinement: z.object({ finalIndex: integer, normalizedText: hypothesis }).optional(),
})
const envelope = z.looseObject({ result: z.unknown().optional(), error: z.unknown().optional() })
const operation = z.object({ id: z.string().min(1), done: z.boolean().default(false), error: z.unknown().optional() })

async function normalizeAudio(bytes: Uint8Array, signal: AbortSignal) {
  const dir = await mkdtemp(join(tmpdir(), "salesdaily-audio-"))
  try {
    const source = join(dir, "source.audio")
    const target = join(dir, "speech.ogg")
    await writeFile(source, bytes)
    const options = {
      signal, timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8" as const,
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, LC_ALL: "C" },
    }
    try {
      await exec("ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe",
        "-format_whitelist", "wav,ogg,mp3,mov,aac", "-i", source, "-map", "0:a:0",
        "-map_metadata", "-1", "-map_metadata:s:a", "-1", "-ac", "1", "-ar", "16000",
        "-t", String(MAX_DURATION_SECONDS + 1), "-c:a", "libopus", "-b:a", "24k", "-vbr", "off", target,
      ], options)
      const { stdout } = await exec("ffprobe", [
        "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", target,
      ], options)
      const durationSeconds = Number(stdout.trim())
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
        throw new Error("Audio has no readable duration")
      }
      // Opus adds a few milliseconds of encoder delay to the container duration.
      if (durationSeconds > MAX_DURATION_SECONDS + 0.02) throw new Error("Audio exceeds the 4-hour SpeechKit limit")
      const audio = await readFile(target)
      if (audio.byteLength > MAX_REQUEST_AUDIO_BYTES) throw new Error("Audio exceeds the 60 MB SpeechKit request limit")
      return { bytes: audio, durationSeconds }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error("Audio transcription requires FFmpeg and ffprobe on the application server")
      }
      if (error instanceof Error && "cmd" in error) throw new Error("Unable to decode the audio with FFmpeg")
      throw error
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function parseEvents(body: string): z.infer<typeof event>[] {
  try {
    return body.trim().split(/\r?\n/).map((line) => {
      const item = envelope.parse(JSON.parse(line))
      if (item.error) throw new Error("SpeechKit returned an error in the recognition result")
      return event.parse(item.result ?? item)
    })
  } catch (error) {
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error("Invalid SpeechKit recognition response")
    throw error
  }
}

function readSegments(body: string): AudioTranscription["segments"] {
  type Hypothesis = { tag: string; alternative: z.infer<typeof alternative> }
  const finals = new Map<number, Hypothesis>()
  const refinements = new Map<number, Hypothesis>()
  let audioReceived = false
  let hadPartialText = false
  for (const item of parseEvents(body)) {
    audioReceived ||= (item.audioCursors?.receivedDataMs ?? 0) > 0
    hadPartialText ||= item.partial?.alternatives.some(({ text }) => !!text.trim()) === true
    if (item.final?.alternatives[0]) {
      finals.set(item.audioCursors?.finalIndex ?? finals.size, {
        tag: item.channelTag ?? item.final.channelTag ?? "0",
        alternative: item.final.alternatives[0],
      })
    }
    const normalized = item.finalRefinement?.normalizedText
    if (item.finalRefinement && normalized?.alternatives[0]) {
      refinements.set(item.finalRefinement.finalIndex, {
        tag: item.channelTag ?? normalized.channelTag ?? "",
        alternative: normalized.alternatives[0],
      })
    }
  }

  const indices = new Set([...finals.keys(), ...refinements.keys()])
  const timings = [...indices].flatMap((index) => {
    const raw = finals.get(index)
    const refined = refinements.get(index)
    const timing = raw?.alternative ?? refined!.alternative
    const transcript = refined?.alternative.text.trim() || timing.text.trim()
    if (!transcript) return []
    const start = timing.startTimeMs ?? timing.words?.[0]?.startTimeMs
    const end = timing.endTimeMs ?? timing.words?.at(-1)?.endTimeMs
    if (start === undefined || end === undefined || end < start) throw new Error("SpeechKit returned invalid segment timings")
    return [{ start, end, transcript, tag: refined?.tag || raw?.tag || "0" }]
  }).sort((a, b) => a.start - b.start)

  if (!timings.length && (!audioReceived || hadPartialText)) throw new Error("SpeechKit returned an incomplete recognition result")
  const speakers = new Map<string, string>()
  return timings.map(({ start, end, tag, transcript }) => {
    if (!speakers.has(tag)) speakers.set(tag, `Speaker ${speakers.size + 1}`)
    return { startSeconds: start / 1000, durationSeconds: (end - start) / 1000, speaker: speakers.get(tag)!, transcript }
  })
}

async function speechKitRequest(url: string, init: RequestInit, signal: AbortSignal): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, {
      ...init, cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
    })
    if (response.ok) return response.text()
    await response.body?.cancel()
    // A timed-out POST may have started a billable operation. Retry only reads.
    if (init.method || attempt === 1 || (response.status < 500 && response.status !== 429)) {
      throw new Error(`SpeechKit HTTP ${response.status}`)
    }
    await delay(POLL_DELAY_MS, undefined, { signal })
  }
}

export async function transcribeWithSpeechKit(bytes: Uint8Array, authorization: string): Promise<AudioTranscription> {
  const signal = AbortSignal.timeout(TRANSCRIPTION_TIMEOUT_MS)
  try {
    const normalized = await normalizeAudio(bytes, signal)
    const headers = { Authorization: authorization, "x-data-logging-enabled": "false" }
    const request = await speechKitRequest(`${SPEECHKIT_URL}/recognizeFileAsync`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        content: normalized.bytes.toString("base64"),
        recognitionModel: {
          model: "general", audioProcessingType: "FULL_DATA",
          audioFormat: { containerAudio: { containerAudioType: "OGG_OPUS" } },
          languageRestriction: { restrictionType: "WHITELIST", languageCode: ["auto"] },
          textNormalization: { textNormalization: "TEXT_NORMALIZATION_ENABLED" },
        },
        speakerLabeling: { speakerLabeling: "SPEAKER_LABELING_ENABLED" },
      }),
    }, signal)
    const initial = operation.parse(JSON.parse(request))
    const statusUrl = `${OPERATION_URL}/${encodeURIComponent(initial.id)}`
    let status = initial
    while (!status.done && !status.error) {
      await delay(POLL_DELAY_MS, undefined, { signal })
      status = operation.parse(JSON.parse(await speechKitRequest(statusUrl, { headers }, signal)))
    }
    if (status.error) throw new Error("SpeechKit could not complete the recognition operation")

    const query = new URLSearchParams({ operation_id: initial.id })
    const body = await speechKitRequest(`${SPEECHKIT_URL}/getRecognition?${query}`, { headers }, signal)
    const segments = readSegments(body)
    try {
      await speechKitRequest(`${SPEECHKIT_URL}/deleteRecognition?${query}`, { headers, method: "DELETE" },
        AbortSignal.any([signal, AbortSignal.timeout(3_000)]))
    } catch (error) {
      console.warn("[speechkit] Unable to delete recognition result:", error instanceof Error ? error.message : "unknown error")
    }
    return { durationSeconds: normalized.durationSeconds, segments }
  } catch (error) {
    if (signal.aborted) throw new Error("SpeechKit transcription exceeded the 90-second processing limit")
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error("Invalid SpeechKit operation response")
    throw error
  }
}
