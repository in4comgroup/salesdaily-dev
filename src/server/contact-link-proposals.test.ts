import { expect, it, vi } from "vitest"
import { PgDialect } from "drizzle-orm/pg-core"
import { decideProposal, proposeFromDiscovery } from "./contact-links"

const { read, set, insertCompany, updateWhere } = vi.hoisted(() => ({
  read: vi.fn(), set: vi.fn(), insertCompany: vi.fn(), updateWhere: vi.fn(),
}))
vi.mock("@/server/notifications/engine", () => ({ resolveNotifications: vi.fn() }))
vi.mock("@/server/topics/contact-moved", () => ({ openContactMovedTopic: vi.fn() }))
vi.mock("@/db/drizzle", async () => {
  const { sql } = await import("drizzle-orm")
  const write = sql`select 1`
  updateWhere.mockReturnValue(write)
  const db = {
    select: () => ({ from: () => ({
      where: () => {
        const rows = read()
        return Object.assign(rows, { for: () => rows })
      },
      innerJoin: () => ({ where: () => [] }),
    }) }),
    insert: () => ({ values: () => Object.assign(write, {
      onConflictDoNothing: () => ({ returning: () => [] }), onConflictDoUpdate: () => write,
    }) }),
    update: () => ({ set: (patch: unknown) => { set(patch); return { where: updateWhere } } }),
  }
  return { db: { ...db, transaction: (run: (tx: unknown) => unknown) => run({
    ...db, execute: vi.fn(), insert: () => ({ values: insertCompany }),
  }) } }
})

it("fills the unresolved destination of a pending move when discovery sees the same address", async () => {
  const count = await proposeFromDiscovery("org", [{
    contactId: "person", fromClientId: "ast", toClientId: "crmexpert",
    email: "bogdanov@crmexpert.team", sampleItemId: "mail",
  }])
  expect(count).toBe(0)
  expect(set).toHaveBeenLastCalledWith({ toClientId: "crmexpert", toCompanyName: null })
  const condition = new PgDialect().sqlToQuery(updateWhere.mock.lastCall![0])
  expect(condition.params).toContain("pending")
  expect(condition.params).toContain("addr:person:email:bogdanov@crmexpert.team")
  expect(condition.sql).toContain("not exists")
  expect(condition.sql).toContain('"to_client_id"')
  expect(set).toHaveBeenCalledWith(expect.objectContaining({ evidence: { sourceItemIds: ["mail"], quote: null } }))
})

it("reuses the company created since parsing when the user confirms the move", async () => {
  const at = new Date("2026-12-10T09:18:00Z")
  read.mockResolvedValueOnce([{
    id: "p", status: "pending", fromClientId: "ast", contactId: "person", toClientId: null,
    newAddress: "bogdanov@crmexpert.team", newAddressKind: "email", evidenceAt: at,
  }]).mockResolvedValueOnce([{ id: "new", webUrl: "https://www.crmexpert.team/" }])
    .mockResolvedValueOnce([{ id: "person", name: "Богданов", clientId: "ast", createdAt: at }])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "ast", name: "AST" }, { id: "new", name: "CRMEXPERT.TEAM" },
    ])

  await decideProposal("org", "p", { decision: "moved", createCompanyName: "CRMEXPERT.TEAM" }, "user")
  expect(insertCompany).not.toHaveBeenCalled()
  expect(set).toHaveBeenCalledWith({ email: "bogdanov@crmexpert.team" })
  expect(set).toHaveBeenCalledWith({ clientId: "new" })
  expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "accepted", toClientId: "new" }))
})

it("keeps a move pending when all referenced emails have disappeared", async () => {
  read.mockResolvedValueOnce([{ id: "p", status: "pending", contactId: "person",
    toClientId: "old", evidence: { sourceItemIds: ["removed-mail"] } }]).mockResolvedValueOnce([])
  await expect(decideProposal("org", "p", { decision: "moved" }, "user")).rejects.toThrow("Исходное письмо удалено")
})

it("asks to rescan a move whose employer is no longer available", async () => {
  read.mockResolvedValueOnce([{ id: "p", status: "pending", contactId: "person",
    toClientId: "deleted" }]).mockResolvedValueOnce([])
  await expect(decideProposal("org", "p", { decision: "moved" }, "user")).rejects.toThrow("Новая компания недоступна")
})
