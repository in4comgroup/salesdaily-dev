import { describe, expect, it, vi } from "vitest"
import { defaultDiscoveryApplyInput, selectableLink } from "@/lib/discovery-default-pick"
import { applyDiscoveryForOrg, previewDiscoveryForOrg } from "./discovery-core"

const { where, values, propose } = vi.hoisted(() => ({
  where: vi.fn(), values: vi.fn(), propose: vi.fn(),
}))
vi.mock("next/server", () => ({ after: vi.fn() }))
vi.mock("@/db/drizzle", () => ({ db: {
  select: () => ({ from: () => ({ where }) }),
  insert: () => ({ values }),
  update: () => ({ set: () => ({ where: vi.fn() }) }),
} }))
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
vi.mock("@/server/contact-links", () => ({ proposeFromDiscovery: propose, loadContactAddressIndex: () => ({ addressesByContact: new Map() }) }))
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

describe("a known contact writes from a new employer", () => {
  const org = "org"
  const email = "bogdanov@crmexpert.team"
  const previous = { ...company, id: "ast", name: "AST" }
  const employer = { ...company, id: "crmexpert", name: "crmexpert", webUrl: "https://crmexpert.team" }
  const known = {
    id: "person", name: "Богданов Евгений Сергеевич", nameNative: "Богданов Евгений Сергеевич",
    status: "active", clientId: previous.id, email: null,
  }
  async function previewMove(clients: ClientRow[], withEmployer = true) {
    where.mockResolvedValueOnce([{ id: "mail", metadataJson: {
      from: [{ email, name: email }], participantDetails: [{ email, nativeName: "Евгений Богданов" }],
      organizations: withEmployer ? [{ name: "CRMEXPERT.TEAM", webUrl: employer.webUrl }] : [],
    } }]).mockResolvedValueOnce(clients).mockResolvedValueOnce([known])
    return previewDiscoveryForOrg(org)
  }

  it("assigns the sender domain only to its named owner when the message mentions two employers", async () => {
    where.mockResolvedValueOnce([{ id: "mail", metadataJson: {
      from: [{ email, name: "Евгений Богданов" }], companies: ["AST", "CRMEXPERT.TEAM"],
      organizations: [{ name: "CRMEXPERT.TEAM", webUrl: employer.webUrl }],
    } }]).mockResolvedValueOnce([]).mockResolvedValueOnce([])
    const result = await previewDiscoveryForOrg(org)
    expect(result.clientCandidates.find((c) => c.displayName === "AST")?.inferredWebUrl).toBeNull()
    expect(result.linkProposals[0].clientName).toBe("CRMEXPERT.TEAM")
  })

  it("keeps the existing person and resolves a same-run employer for the proposal", async () => {
    const preview = await previewMove([previous])
    const input = defaultDiscoveryApplyInput(preview)
    expect(input.selectedContactEmails).toEqual([])
    expect(input.selectedLinks).toEqual([])
    expect(input.selectedClientKeys).toEqual([preview.clientCandidates[0].normalisedKey])
    where.mockResolvedValueOnce([previous]).mockResolvedValueOnce([known]).mockResolvedValueOnce([])
    const result = await applyDiscoveryForOrg(org, { userId: "operator" }, input)
    expect(result).toMatchObject({ contactsCreated: 0, clientsCreated: 1, linksApplied: 0 })
    expect(propose).toHaveBeenLastCalledWith(org, [expect.objectContaining({
      contactId: known.id, toClientId: result.createdClients[0].id, email, sampleItemId: "mail",
    })])
  })

  it("offers a domain-only move and skips an ambiguous destination", async () => {
    const preview = await previewMove([previous], false)
    expect(preview.contactCandidates[0].possibleMove).toMatchObject({ contactId: known.id, toCompanyName: "crmexpert.team" })
    const ambiguous = await previewMove([previous, employer, { ...employer, id: "branch" }])
    expect(ambiguous.contactCandidates[0].possibleMove).toBeNull()
  })

  it("links an explicitly selected new person to the selected branch, including older previews", async () => {
    const clients = [previous, employer]
    const preview = await previewMove(clients)
    const input = defaultDiscoveryApplyInput(preview)
    expect(input).toMatchObject({ selectedClientKeys: [], selectedContactEmails: [], selectedLinks: [] })
    const [branch] = preview.clientCandidates
    const [link] = preview.linkProposals
    expect(selectableLink(link, new Set(), new Set()).blockedReason).toMatch(/Контакт не отмечен/)
    expect(selectableLink(link, new Set(), new Set([email])).proposal.client).toEqual({ kind: "existing", id: employer.id })
    const row = selectableLink(link, new Set([branch.normalisedKey]), new Set([email]))
    expect(row).toMatchObject({ blockedReason: null, proposal: {
      client: { kind: "new", normalisedKey: branch.normalisedKey }, clientName: branch.displayName,
    } })
    values.mockClear()
    where.mockResolvedValueOnce(clients).mockResolvedValueOnce([known])
      .mockImplementationOnce(() => values.mock.calls[1][0])
      .mockImplementationOnce(() => values.mock.calls[0][0])
      .mockResolvedValueOnce([])
    const result = await applyDiscoveryForOrg(org, { userId: "operator" }, {
      ...input, selectedClientKeys: [branch.normalisedKey], selectedContactEmails: [email],
      selectedLinks: [{ contact: link.contact, client: link.client }],
    })
    expect(result).toMatchObject({ contactsCreated: 1, clientsCreated: 1, linksApplied: 1 })
  })
})
