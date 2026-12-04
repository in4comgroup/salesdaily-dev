import "server-only"

import { execFile } from "node:child_process"
import { promisify } from "node:util"

const exec = promisify(execFile)

export async function runMediaCommand(command: "ffmpeg" | "ffprobe", args: string[], signal: AbortSignal) {
  try {
    const { stdout } = await exec(command, args, {
      signal, timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8",
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, LC_ALL: "C" },
    })
    return stdout
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("Media processing requires FFmpeg and ffprobe on the application server")
    }
    throw new Error(`Unable to process the media with ${command}`)
  }
}
