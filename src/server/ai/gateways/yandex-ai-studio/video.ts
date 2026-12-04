import "server-only"

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { z } from "zod"
import type { VideoAnalysisInput } from "@/server/ai/types"
import { runMediaCommand } from "./media-commands"
import { encodeSpeechAudio, MEDIA_PREPARATION_TIMEOUT_MS, recognizeSpeechAudio } from "./speechkit"

const MAX_FRAMES = 8
const probeResult = z.object({
  format: z.object({ duration: z.string().optional(), start_time: z.string().optional() }),
  streams: z.array(z.object({
    index: z.number().int().nonnegative(),
    codec_type: z.string().optional(),
    duration: z.string().optional(),
    start_time: z.string().optional(),
    disposition: z.object({ attached_pic: z.number().optional() }).optional(),
  })),
})

function seconds(value: string | undefined): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

function samplePositions(startSeconds: number, durationSeconds: number): number[] {
  if (durationSeconds <= 1) return [startSeconds]
  const count = Math.min(MAX_FRAMES, Math.max(3, Math.ceil(durationSeconds / 5)))
  return Array.from({ length: count }, (_, index) =>
    startSeconds + (index === 0 ? 0 : (index + 0.5) * durationSeconds / count),
  )
}

export async function prepareVideoForYandex(bytes: Uint8Array, getSpeechKitAuthorization: () => string): Promise<VideoAnalysisInput> {
  const signal = AbortSignal.timeout(MEDIA_PREPARATION_TIMEOUT_MS)
  const dir = await mkdtemp(join(tmpdir(), "salesdaily-video-"))
  try {
    const source = join(dir, "video.mp4")
    await writeFile(source, bytes)
    const probe = await runMediaCommand("ffprobe", [
      "-v", "error", "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov",
      "-show_entries", "format=duration,start_time:stream=index,codec_type,duration,start_time:stream_disposition=attached_pic",
      "-of", "json", source,
    ], signal)
    const { format, streams } = probeResult.parse(JSON.parse(probe))
    const video = streams.find((stream) => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1)
    if (!video) throw new Error("MP4 does not contain a video track")
    const durationSeconds = seconds(format.duration) ?? seconds(video.duration) ?? 0
    const timelineStart = seconds(format.start_time) ?? 0
    const videoStart = Math.max(0, (seconds(video.start_time) ?? timelineStart) - timelineStart)
    const visualDuration = Math.min(seconds(video.duration) ?? durationSeconds, durationSeconds - videoStart)
    if (visualDuration <= 0) throw new Error("Video has no readable duration")

    const frames: VideoAnalysisInput["frames"] = []
    const positions = samplePositions(videoStart, visualDuration)
    for (const [index, position] of positions.entries()) {
      const target = join(dir, `frame-${index}.jpg`)
      const timestamp = position.toFixed(3)
      await runMediaCommand("ffmpeg", [
        "-nostdin", "-v", "error", "-xerror", "-protocol_whitelist", "file,pipe", "-format_whitelist", "mov",
        "-ss", timestamp, "-i", source, "-map", `0:${video.index}`, "-frames:v", "1", "-an", "-sn", "-dn",
        "-vf", "scale=w='min(iw,1024)':h='min(ih,1024)':force_original_aspect_ratio=decrease",
        "-threads", "1", "-q:v", "3", target,
      ], signal)
      try {
        frames.push({ atSeconds: Number(timestamp), bytes: await readFile(target) })
      } catch (error) {
        // A sparse track can have no frame after a seek near its end.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
    if (!frames.length) throw new Error("FFmpeg did not extract any video frames")

    const audio = streams.find((stream) => stream.codec_type === "audio")
    if (!audio) return { durationSeconds, frames, segments: [] }
    const authorization = getSpeechKitAuthorization()
    const { bytes: opus } = await encodeSpeechAudio(source, join(dir, "speech.ogg"), signal)
    const segments = await recognizeSpeechAudio(opus, authorization, signal)
    const offset = Math.max(0, (seconds(audio.start_time) ?? timelineStart) - timelineStart)
    return { durationSeconds, frames, segments: segments.map((segment) => ({
      ...segment,
      startSeconds: segment.startSeconds + offset,
    })) }
  } catch (error) {
    if (signal.aborted) throw new Error("Video preparation exceeded the 90-second processing limit")
    if (error instanceof z.ZodError || error instanceof SyntaxError) throw new Error("Invalid video stream metadata")
    throw error
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
