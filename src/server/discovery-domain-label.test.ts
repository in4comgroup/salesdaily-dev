import { describe, expect, it, vi } from "vitest"
import { defaultDiscoveryApplyInput } from "@/lib/discovery-default-pick"
import { previewDiscoveryForOrg } from "./discovery-core"

const { where } = vi.hoisted(() => ({ where: vi.fn() }))
vi.mock("@/db/drizzle", () => ({ db: { select: () => ({ from: () => ({ where }) }) } }))
vi.mock("@/server/identity/own-org", () => ({ getOwnOrgContext: () => ({}) }))
vi.mock("@/server/org-identity", () => ({
  ownOrgIdentityFromContext: () => ({
    isOwnCompanyKey: () => false, isOwnEmail: () => false, isOwnDomain: () => false,
  }),
}))
vi.mock("@/server/blocklist", () => ({
  loadOrgBlocklist: () => ({
    isBlockedCompanyKey: () => false, isBlockedEmail: () => false, isBlockedDomain: () => false,
  }),
}))
vi.mock("@/server/contact-links", () => ({ loadContactAddressIndex: () => ({ addressesByContact: new Map() }) }))
vi.mock("@/server/identity/client-enrichment", () => ({ scheduleEnrichOnCreate: vi.fn() }))
vi.mock("@/server/parsers/_shared", () => ({ cleanPhone: vi.fn() }))

type ClientRow = {
  id: string; name: string; aliases: string[] | null; webUrl: string | null; email: string | null; status: string
}
const company: ClientRow = { id: "original", name: "NTechLab", aliases: null, webUrl: null, email: null, status: "active" }
const person = { name: "Демид Балашов", email: "d.balashov@ntechlab.com" }

function preview(clients = [company], webUrl = "https://ntechlab.com") {
  where.mockResolvedValueOnce([{ id: "mail", metadataJson: {
    companies: ["НТехЛаб"], organizations: [{ name: "НТехЛаб", webUrl }], from: [person],
  } }]).mockResolvedValueOnce(clients).mockResolvedValueOnce([])
  return previewDiscoveryForOrg("org")
}

describe("discovery of НТехЛаб from a parser-attributed website", () => {
  it("enriches the existing company and links the new contact to its ID in the default selection", async () => {
    const result = await preview()
    expect(result.clientCandidates).toMatchObject([{ possibleDuplicate: { clientId: company.id } }])
    expect(defaultDiscoveryApplyInput(result)).toMatchObject({
      selectedClientKeys: [],
      selectedContactEmails: [person.email],
      selectedLinks: [{ contact: { kind: "new", email: person.email }, client: { kind: "existing", id: company.id } }],
      clientEnrichments: [{ normalisedKey: "ntechlab", webUrl: "https://ntechlab.com", aliases: ["НТехЛаб"] }],
    })
  })

  it("keeps the existing website owner ahead of the company named like the domain", async () => {
    const owner = { ...company, id: "owner", name: "Holding", webUrl: "https://ntechlab.com" }
    expect((await preview([company, owner])).linkProposals[0].client).toEqual({ kind: "existing", id: owner.id })
  })

  it("requires a unique CRM match and a parser-attributed website", async () => {
    const branch = { ...company, id: "branch", name: "Branch", aliases: ["NTechLab"] }
    expect((await preview([company, branch])).clientEnrichments).toEqual([])
    expect((await preview([company], "")).clientEnrichments).toEqual([])
  })

  it("uses a CRM alias and keeps the primary name key for enrichment", async () => {
    const result = await preview([{ ...company, name: "Holding", aliases: ["NTechLab"] }])
    expect(result.clientCandidates[0]).toMatchObject({ normalisedKey: "holding", possibleDuplicate: { clientId: company.id } })
    expect(result.clientEnrichments[0].normalisedKey).toBe("holding")
  })

  it("skips the fallback when the domain is registered to another client's mailbox", async () => {
    const owner = { ...company, id: "owner", name: "Holding", email: "hello@ntechlab.com" }
    expect((await preview([company, owner])).clientEnrichments).toEqual([])
  })
})
