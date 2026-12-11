import { expect, it, vi } from "vitest"
import { PgDialect } from "drizzle-orm/pg-core"
import { decideProposal, proposeFromDiscovery } from "./contact-links"

const { read, set, insertCompany, existingWebsites, updateWhere } = vi.hoisted(() => ({
  read: vi.fn(), set: vi.fn(), insertCompany: vi.fn(), existingWebsites: vi.fn(), updateWhere: vi.fn(),
}))
vi.mock("@/server/notifications/engine", () => ({ resolveNotifications: vi.fn() }))
vi.mock("@/server/topics/contact-moved", () => ({ openContactMovedTopic: vi.fn() }))
vi.mock("@/db/drizzle", () => ({
  db: {
    select: () => ({ from: () => ({ where: read, innerJoin: () => ({ where: () => [] }) }) }),
    insert: () => ({ values: () => ({
      onConflictDoNothing: () => ({ returning: () => [] }), onConflictDoUpdate: vi.fn(),
    }) }),
    update: () => ({ set: (patch: unknown) => { set(patch); return { where: updateWhere } } }),
    batch: vi.fn(),
    transaction: (run: (tx: unknown) => unknown) => run({
      execute: vi.fn(),
      select: () => ({ from: () => ({ where: existingWebsites }) }),
      insert: () => ({ values: insertCompany }),
    }),
  },
}))

it("fills the unresolved destination of a pending move when discovery sees the same address", async () => {
  const count = await proposeFromDiscovery("org", [{
    contactId: "person", fromClientId: "ast", toClientId: "crmexpert",
    email: "bogdanov@crmexpert.team", sampleItemId: "mail",
  }])
  expect(count).toBe(0)
  expect(set).toHaveBeenLastCalledWith({ toClientId: "crmexpert", toCompanyName: null })
  const condition = new PgDialect().sqlToQuery(updateWhere.mock.lastCall![0])
  expect(condition.params).toEqual(["org", "addr:person:email:bogdanov@crmexpert.team", "pending", "moved"])
  expect(condition.sql).toContain('"to_client_id" is null')
})

it("reuses the company created since parsing when the user confirms the move", async () => {
  const at = new Date("2026-12-10T09:18:00Z")
  read.mockResolvedValueOnce([{
    id: "p", status: "pending", fromClientId: "ast", contactId: "person", toClientId: null,
    newAddress: "bogdanov@crmexpert.team", newAddressKind: "email", evidenceAt: at,
  }]).mockResolvedValueOnce([{ id: "person", name: "Богданов", clientId: "ast", createdAt: at }])
    .mockResolvedValueOnce([]).mockResolvedValueOnce([
      { id: "ast", name: "AST" }, { id: "new", name: "CRMEXPERT.TEAM" },
    ])
  existingWebsites.mockResolvedValueOnce([{ id: "new", webUrl: "https://www.crmexpert.team/" }])
  await decideProposal("org", "p", { decision: "moved", createCompanyName: "CRMEXPERT.TEAM" }, "user")
  expect(insertCompany).not.toHaveBeenCalled()
  expect(set).toHaveBeenCalledWith({ clientId: "new" })
  expect(set).toHaveBeenCalledWith(expect.objectContaining({ status: "accepted", toClientId: "new" }))
})
