import "server-only"

import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { promisify } from "node:util"
import { z } from "zod"

const exec = promisify(execFile)
const OCR_URL = "https://ai.api.cloud.yandex.net/ocr/v1/"
const OCR_MAX_BYTES = 10_000_000
const OCR_MAX_PAGES = 200
const localTimeout = 20_000
const pdfTimeout = 90_000

const integer = z.union([z.number(), z.string().regex(/^\d+$/).transform(Number)])
  .pipe(z.number().int().nonnegative())
const textLine = z.object({ text: z.string() })
const cell = z.union([
  z.object({ rowIndex: integer, columnIndex: integer, text: z.string() }),
  z.object({ row_index: integer, column_index: integer, text: z.string() })
    .transform(({ row_index, column_index, text }) => ({ rowIndex: row_index, columnIndex: column_index, text })),
])
const annotation = z.object({
  fullText: z.string().optional(),
  full_text: z.string().optional(),
  blocks: z.array(z.object({ lines: z.array(textLine).optional() })).optional(),
  tables: z.array(z.object({ cells: z.array(cell) })).optional(),
})
const ocrPage = z.union([
  z.object({ page: integer, textAnnotation: annotation }),
  z.object({ page: integer, text_annotation: annotation })
    .transform(({ page, text_annotation }) => ({ page, textAnnotation: text_annotation })),
])
const ocrEnvelope = z.looseObject({ result: z.unknown().optional(), error: z.unknown().optional() })

type OcrCredentials = { authorization: string; folderId: string }
type PdfPage = { number: number; path: string }

async function poppler(command: string, args: string[], signal: AbortSignal): Promise<string> {
  try {
    const { stdout } = await exec(command, args, {
      env: { PATH: process.env.PATH, NODE_ENV: process.env.NODE_ENV, LC_ALL: "C" },
      encoding: "utf8",
      timeout: localTimeout,
      maxBuffer: 8 * 1024 * 1024,
      signal,
    })
    return stdout
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error("PDF extraction requires Poppler utilities on the application server")
    }
    throw new Error(`PDF extraction failed during ${command}`)
  }
}

// Text layers with only a running page number, or broken glyph mappings, need OCR too.
function hasReadableText(text: string): boolean {
  return !text.includes("\uFFFD") && (text.match(/[\p{L}\p{N}]/gu)?.length ?? 0) >= 12
}

async function readPages(path: string, signal: AbortSignal): Promise<string[]> {
  const info = await poppler("pdfinfo", [path], signal)
  const count = Number(/^Pages:\s+([1-9]\d*)\s*$/m.exec(info)?.[1])
  const pages = (await poppler("pdftotext", ["-layout", "-enc", "UTF-8", path, "-"], signal)).split("\f")
  if (pages.at(-1) === "") pages.pop()
  if (pages.length !== count) throw new Error("PDF extraction did not return every page")
  return pages.map((page) => page.trimEnd())
}

function ocrText({ textAnnotation }: z.infer<typeof ocrPage>): string {
  const text = textAnnotation.fullText?.trimEnd() || textAnnotation.full_text?.trimEnd() ||
    textAnnotation.blocks?.flatMap((b) => b.lines?.map((line) => line.text) ?? []).join("\n").trimEnd() || ""
  const tables = textAnnotation.tables?.flatMap(({ cells }) => {
    const rows = new Map<number, Record<number, string>>()
    for (const { rowIndex, columnIndex, text } of cells) {
      const row = rows.get(rowIndex) ?? {}
      row[columnIndex + 1] = text
      rows.set(rowIndex, row)
    }
    return rows.size ? [[...rows.entries()].sort(([a], [b]) => a - b).map(([, row]) => row)] : []
  }) ?? []
  return tables.length ? `${text}\n\nOCR table data (rows in order, keyed by column number):\n${JSON.stringify(tables)}` : text
}

// Async results are JSONL and have zero-based page indices within the request.
function readOcrPages(body: string, count: number): string[] {
  const pages = new Map<number, string>()
  for (const line of body.trim().split(/\r?\n/)) {
    const envelope = ocrEnvelope.parse(JSON.parse(line))
    if (envelope.error) throw new Error("Vision OCR returned a page error")
    const result = ocrPage.parse(envelope.result ?? envelope)
    if (result.page >= count || pages.has(result.page)) {
      throw new Error("Vision OCR returned an unexpected page index")
    }
    pages.set(result.page, ocrText(result))
  }
  if (pages.size !== count) throw new Error("Vision OCR returned an incomplete set of pages")
  return Array.from({ length: count }, (_, index) => pages.get(index)!)
}

async function requestOcr(path: string, init: RequestInit, signal: AbortSignal, polling = false): Promise<string> {
  // Retry a transient request in place. Poll failures keep the same operation ID.
  for (let attempt = 0; ; attempt++) {
    let response: Response
    let body: string
    try {
      response = await fetch(new URL(path, OCR_URL), {
        ...init,
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      })
      body = await response.text()
    } catch (error) {
      if (attempt === 1 || signal.aborted) throw error
      await delay(500, undefined, { signal })
      continue
    }
    if (response.ok) return body
    if (polling && response.status === 404) return ""
    if (attempt === 1 || (response.status !== 429 && response.status < 500)) {
      throw new Error(`Vision OCR HTTP ${response.status}`)
    }
    await delay(500, undefined, { signal })
  }
}

async function recognize(
  bytes: Uint8Array, count: number, credentials: OcrCredentials, signal: AbortSignal,
): Promise<string[]> {
  const headers = {
    "Content-Type": "application/json",
    Authorization: credentials.authorization,
    "x-folder-id": credentials.folderId,
    "x-data-logging-enabled": "false",
  }
  const body = JSON.stringify({
    mimeType: "application/pdf", languageCodes: ["*"], model: "page",
    content: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64"),
  })
  const response = await requestOcr(count === 1 ? "recognizeText" : "recognizeTextAsync", {
    method: "POST", headers, body,
  }, signal)
  if (count === 1) return readOcrPages(response, 1)

  const { id } = z.object({ id: z.string().min(1) }).parse(JSON.parse(response))
  const path = `getRecognition?${new URLSearchParams({ operationId: id })}`
  while (true) {
    await delay(1_000, undefined, { signal })
    const result = await requestOcr(path, { headers }, signal, true)
    if (result.trim()) return readOcrPages(result, count)
  }
}

async function recognizeBatch(
  batch: PdfPage[], combined: string, recognizePages: (bytes: Uint8Array, indices: number[]) => Promise<void>,
  signal: AbortSignal,
): Promise<void> {
  let path = batch[0].path
  if (batch.length > 1) {
    await poppler("pdfunite", [...batch.map((p) => p.path), combined], signal)
    path = combined
  }
  if ((await stat(path)).size <= OCR_MAX_BYTES) {
    await recognizePages(await readFile(path), batch.map((page) => page.number))
    return
  }
  if (batch.length === 1) throw new Error(`PDF page ${batch[0].number + 1} exceeds the 10 MB Vision OCR limit`)
  const middle = Math.floor(batch.length / 2)
  await recognizeBatch(batch.slice(0, middle), combined, recognizePages, signal)
  await recognizeBatch(batch.slice(middle), combined, recognizePages, signal)
}

export async function extractPdfTextForYandex(
  bytes: Uint8Array, getCredentials: () => OcrCredentials, zeroDataRetention: boolean,
): Promise<string> {
  const signal = AbortSignal.timeout(pdfTimeout)
  const dir = await mkdtemp(join(tmpdir(), "salesdaily-pdf-"))
  try {
    const source = join(dir, "document.pdf")
    await writeFile(source, bytes)
    const pages = await readPages(source, signal)
    const scanned = pages.flatMap((page, index) => hasReadableText(page) ? [] : [index])
    if (scanned.length) {
      if (zeroDataRetention) throw new Error("Vision OCR is unavailable under the zero data retention policy")
      const credentials = getCredentials()
      const recognizePages = async (pdf: Uint8Array, indices: number[]) => {
        try {
          const texts = await recognize(pdf, indices.length, credentials, signal)
          indices.forEach((index, i) => {
            const local = pages[index]
            pages[index] = texts[i] || (local.includes("\uFFFD") ? "" : local)
          })
        } catch (error) {
          const reason = error instanceof z.ZodError || error instanceof SyntaxError
            ? "invalid Vision OCR response"
            : error instanceof Error ? error.message : "Vision OCR failed"
          throw new Error(`PDF OCR failed on pages ${indices.map((i) => i + 1).join(", ")}: ${reason}`)
        }
      }
      if (scanned.length === pages.length && bytes.byteLength <= OCR_MAX_BYTES && scanned.length <= OCR_MAX_PAGES) {
        await recognizePages(bytes, scanned)
      } else {
        const pattern = join(dir, "page-%d.pdf")
        const combined = join(dir, "batch.pdf")
        let batch: PdfPage[] = []
        let size = 0
        for (const number of scanned) {
          const page = String(number + 1)
          await poppler("pdfseparate", ["-f", page, "-l", page, source, pattern], signal)
          const path = join(dir, `page-${page}.pdf`)
          const { size: pageBytes } = await stat(path)
          if (batch.length && (batch.length === OCR_MAX_PAGES || size + pageBytes > OCR_MAX_BYTES)) {
            await recognizeBatch(batch, combined, recognizePages, signal)
            batch = []
            size = 0
          }
          batch.push({ number, path })
          size += pageBytes
        }
        if (batch.length) await recognizeBatch(batch, combined, recognizePages, signal)
      }
    }
    if (!pages.some((page) => /[\p{L}\p{N}]/u.test(page))) {
      throw new Error("PDF has no readable text after extraction")
    }
    return pages.map((text, index) => `--- Page ${index + 1} ---\n${text || "[No text recognized]"}`).join("\n\n")
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
