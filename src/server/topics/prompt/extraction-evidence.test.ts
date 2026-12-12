import { expect, it, vi } from "vitest"
import { normalizeExtraction, type ExtractionEnvelope, type ExtractionOutput } from "./extraction"

vi.mock("@/server/identity/prompt-context", () => ({ getTopicsOrgPrompt: vi.fn() }))
vi.mock("@/server/signals/registry", () => ({ getCurrentVersion: vi.fn(), getEffectiveSignals: vi.fn(), getRegistry: vi.fn() }))

const text = "Просим рассчитать поставку большой партии."
const subject = "Запрос на КП"
const code = "SALES_OFFER_REQUESTED"
function verify(envelope: ExtractionEnvelope, evidence: string) {
  const output: ExtractionOutput = {
    direction: "inbound", attributes: [], subjects: [],
    facts: { amounts: [], deadlines: [], contractEndDate: "", proposedMeetingDate: "", paymentTermsDays: -1, creditLimitRequested: -1 },
    signals: [{ code, confidence: "high", subjectIndex: -1, evidence }],
  }
  return normalizeExtraction(output, { text, envelope, allowedCodes: [code], attributes: [] }).signals[0].evidenceFound
}

it.each(["imap", "nylas"])("accepts a quote spanning the original %s subject and body", (provider) => {
  expect(verify({ provider, subject }, subject + " … " + text)).toBe(true)
})

it.each([
  { provider: "imap", subject: "Re: " + subject },
  { provider: "nylas", subject: "Пересл: " + subject },
  { provider: "imap", subject, originalAuthor: "sender" },
  { provider: "telegram", subject },
  { provider: "imap", counterpartyLine: subject },
])("rejects evidence found only in inherited headers or other metadata", (env) => {
  expect(verify(env, subject)).toBe(false)
})
