import { truncate, writeFile } from "node:fs/promises"
import { afterEach, describe, expect, it, vi } from "vitest"
import { extractPdfTextForYandex } from "./pdf"

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock("node:child_process", () => ({
  execFile: Object.assign(() => {}, { [Symbol.for("nodejs.util.promisify.custom")]: exec }),
}))

const pdf = Buffer.from("example PDF bytes")
const credentials = () => ({ authorization: "Api-Key fixture", folderId: "fixture" })

function localPages(text: string[], splitPageBytes?: number) {
  exec.mockImplementation(async (command: string, args: string[]) => {
    if (command === "pdfinfo") return { stdout: `Pages: ${text.length}\n` }
    if (command === "pdftotext") return { stdout: `${text.join("\f")}\f` }
    if (command === "pdfseparate") {
      const path = args.at(-1)!.replace("%d", args[1])
      await writeFile(path, `page ${args[1]}`)
      if (splitPageBytes) await truncate(path, splitPageBytes)
      return { stdout: "" }
    }
    if (command === "pdfunite") {
      await writeFile(args.at(-1)!, "combined pages")
      return { stdout: "" }
    }
    throw new Error(`Unexpected command ${command}`)
  })
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("Yandex PDF extraction", () => {
  it("keeps local pages and table alignment without obtaining OCR credentials", async () => {
    localPages(["Product      Quantity\nExample      12", "Local document appendix"])
    const getCredentials = vi.fn(credentials)
    const result = await extractPdfTextForYandex(pdf, getCredentials, false)
    expect(result).toBe("--- Page 1 ---\nProduct      Quantity\nExample      12\n\n--- Page 2 ---\nLocal document appendix")
    expect(getCredentials).not.toHaveBeenCalled()
  })

  it("recognizes only missing pages and restores their positions from unordered JSONL", async () => {
    localPages(["Local first page", "", "Local third page", "4"])
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "scan" }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(new Response([
        JSON.stringify({ result: { page: "1", text_annotation: { blocks: [{ lines: [{ text: "Fourth page scan" }] }] } } }),
        JSON.stringify({ result: { page: "0", text_annotation: { full_text: "Second page scan", tables: [{ cells: [
          { row_index: "0", column_index: "1", text: "12" },
          { row_index: "0", column_index: "0", text: "Example" },
        ] }] } } }),
      ].join("\n")))
    vi.stubGlobal("fetch", fetch)
    const result = await extractPdfTextForYandex(pdf, credentials, false)
    expect(result).toMatch(/Page 1 ---\nLocal first page\n\n--- Page 2 ---\nSecond page scan[\s\S]*Page 3 ---\nLocal third page\n\n--- Page 4 ---\nFourth page scan/)
    expect(result).toContain('{"1":"Example","2":"12"}')
    const separated = exec.mock.calls.filter(([name]) => name === "pdfseparate")
    expect(separated.map(([, args]) => args[1])).toEqual(["2", "4"])
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual([
      "/ocr/v1/recognizeTextAsync", "/ocr/v1/getRecognition", "/ocr/v1/getRecognition",
    ])
  })

  it("splits a large scan at page boundaries and retries only the affected request", async () => {
    localPages(["", ""], 6_000_000)
    const response = (fullText: string) => Response.json({ result: { page: "0", textAnnotation: { fullText } } })
    const fetch = vi.fn()
      .mockResolvedValueOnce(response("First scan"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(response("Second scan"))
    vi.stubGlobal("fetch", fetch)
    const result = await extractPdfTextForYandex(Buffer.alloc(12_000_000), credentials, false)
    expect(result).toBe("--- Page 1 ---\nFirst scan\n\n--- Page 2 ---\nSecond scan")
    expect(fetch.mock.calls.map(([url]) => url.pathname)).toEqual(Array(3).fill("/ocr/v1/recognizeText"))
    const bodies = fetch.mock.calls.map(([, init]) => init.body)
    expect(bodies[0]).not.toBe(bodies[1])
    expect(bodies[1]).toBe(bodies[2])
  })

  it("fails a batch when the OCR result is missing a page", async () => {
    localPages(["", ""])
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({ id: "scan" }))
      .mockResolvedValueOnce(Response.json({ result: { page: "0", text_annotation: { full_text: "First scan" } } })))
    await expect(extractPdfTextForYandex(pdf, credentials, false))
      .rejects.toThrow("PDF OCR failed on pages 1, 2: Vision OCR returned an incomplete set of pages")
  })

  it("reports an oversized single page without sending it to OCR", async () => {
    localPages([""], 10_000_001)
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    await expect(extractPdfTextForYandex(Buffer.alloc(10_000_001), credentials, false))
      .rejects.toThrow("PDF page 1 exceeds the 10 MB Vision OCR limit")
    expect(fetch).not.toHaveBeenCalled()
  })
})
