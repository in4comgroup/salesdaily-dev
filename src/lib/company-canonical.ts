// Pure helpers for collapsing the many spellings/URL-forms of ONE real company
// into a single canonical identity, used by discovery's client dedup. No DB, no
// server-only imports — safe to unit-test in isolation.

import { extractEmailDomain, extractWebsiteDomain, isFreemailDomain } from "./email-domain"
import { companyMatchKey } from "./translit-ru"

/** A conservative fallback for plain business domains. Hosts with more labels
 * need a known domain owner (a suffix such as github.io can host many firms). */
export function domainLabelKey(domain: string): string {
  const host = domain.trim().toLowerCase()
  const match = /^([a-z0-9](?:[a-z0-9-]*[a-z0-9])?)\.[a-z]{2,}$/.exec(host)
  if (!match || isFreemailDomain(host)) return ""
  const key = companyMatchKey(match[1])
  return key.length >= 4 ? key : ""
}

/** Explicit ownership from company websites and CRM email addresses. */
export function indexCompanyDomains(
  clients: readonly { id: string; webUrl: string | null; email: string | null }[],
  contacts: readonly {
    clientId: string | null
    email: string | null
    extraEmails?: { clientId: string | null; email: string }[]
  }[],
): Map<string, Set<string>> {
  const owners = new Map<string, Set<string>>()
  function add(domain: string, id: string | null) {
    if (!id || !domain || isFreemailDomain(domain)) return
    const ids = owners.get(domain) ?? new Set<string>()
    ids.add(id)
    owners.set(domain, ids)
  }
  for (const c of clients) {
    if (c.webUrl) add(extractWebsiteDomain(c.webUrl), c.id)
    if (c.email) add(extractEmailDomain(c.email), c.id)
  }
  for (const p of contacts) {
    if (p.email) add(extractEmailDomain(p.email), p.clientId)
    for (const e of p.extraEmails ?? []) add(extractEmailDomain(e.email), e.clientId)
  }
  return owners
}

/** A company mention pulled off a source_item's metadata. `authoritative` is
 *  true for entries from `organizations[]` (they carry the real name + aliases
 *  + webUrl) and false for bare `companies[]` strings — used to prefer the real
 *  org name over an alias when picking a candidate's display name. */
export type CompanySignal = {
  spelling: string
  aliases: string[]
  webUrl: string
  authoritative: boolean
}

/** Pull the company signals off a source_item's metadata: the flat
 *  `companies: string[]` list plus the enriched `organizations[]` list
 *  (name + aliases + webUrl). Shared by the canonicalisation pre-pass and the
 *  main aggregation loop so both see exactly the same signals. */
export function extractCompanySignals(
  meta: Record<string, unknown>,
): CompanySignal[] {
  const out: CompanySignal[] = []
  const rawCompanies = meta.companies
  if (Array.isArray(rawCompanies)) {
    for (const item of rawCompanies) {
      if (typeof item !== "string") continue
      const name = item.trim()
      if (name)
        out.push({ spelling: name, aliases: [], webUrl: "", authoritative: false })
    }
  }
  const rawOrgs = meta.organizations
  if (Array.isArray(rawOrgs)) {
    for (const o of rawOrgs) {
      if (!o || typeof o !== "object") continue
      const rec = o as Record<string, unknown>
      const name = (typeof rec.name === "string" ? rec.name : "").trim()
      if (!name) continue
      const aliases = Array.isArray(rec.aliases)
        ? rec.aliases
            .filter((a): a is string => typeof a === "string")
            .map((a) => a.trim())
            .filter(Boolean)
        : []
      const webUrl = (typeof rec.webUrl === "string" ? rec.webUrl : "").trim()
      out.push({ spelling: name, aliases, webUrl, authoritative: true })
    }
  }
  return out
}

/** Minimal union-find over company match-keys. Collapses spellings the parser
 *  tied together — declared aliases AND a shared website domain — into one
 *  canonical class, so the same real company under two names ("NGR Softlab" +
 *  its alias "NGR Администрация") or two URL forms (www vs apex, both normalise
 *  to one domain) becomes a SINGLE candidate instead of two clients. */
export class CompanyUnionFind {
  private parent = new Map<string, string>()
  add(key: string): void {
    if (!this.parent.has(key)) this.parent.set(key, key)
  }
  find(key: string): string {
    this.add(key)
    let root = key
    while (this.parent.get(root) !== root) root = this.parent.get(root)!
    // Path-compress so repeated lookups stay flat.
    let cur = key
    while (this.parent.get(cur) !== root) {
      const next = this.parent.get(cur)!
      this.parent.set(cur, root)
      cur = next
    }
    return root
  }
  /** Merge `child`'s class into `parentKey`'s class (parentKey stays the root
   *  when both are fresh — lets callers keep the authoritative name as root). */
  union(child: string, parentKey: string): void {
    const rc = this.find(child)
    const rp = this.find(parentKey)
    if (rc !== rp) this.parent.set(rc, rp)
  }
}

/** Resolve unmatched groups only after the stronger alias and website edges
 * have settled. The returned keys must also work in apply's CRM name index. */
export function matchWebsiteLabels(
  groups: CompanyUnionFind,
  websiteKeys: ReadonlyMap<string, string>,
  clients: readonly { id: string; name: string; aliases: string[] | null; status: string; webUrl: string | null }[],
  domainOwners: ReadonlyMap<string, Set<string>>,
  excludedKey: (key: string) => boolean,
): Map<string, string> {
  const storedKeys = new Set<string>()
  const clientByRoot = new Map<string, (typeof clients)[number] | null>()
  for (const client of clients) {
    if (client.status === "deleted") continue
    for (const spelling of [client.name, ...(client.aliases ?? [])]) {
      const key = companyMatchKey(spelling)
      if (!key) continue
      storedKeys.add(key)
      const root = groups.find(key)
      if (!clientByRoot.has(root)) clientByRoot.set(root, client)
      else if (clientByRoot.get(root)?.id !== client.id) clientByRoot.set(root, null)
    }
  }

  const domainByRoot = new Map<string, string | null>()
  for (const [domain, key] of websiteKeys) {
    const root = groups.find(key)
    domainByRoot.set(root, domainByRoot.has(root) ? null : domain)
  }
  const matches = new Map<string, string>()
  for (const [root, domain] of domainByRoot) {
    if (!domain || clientByRoot.has(root) || excludedKey(root)) continue
    const label = domainLabelKey(domain)
    if (!storedKeys.has(label) || excludedKey(label)) continue
    const targetRoot = groups.find(label)
    if (domainByRoot.has(targetRoot)) continue
    const target = clientByRoot.get(targetRoot)
    if (!target || (target.status !== "active" && target.status !== "initial") || target.webUrl) continue
    const owners = domainOwners.get(domain)
    if (owners && (owners.size !== 1 || !owners.has(target.id))) continue
    const nameKey = companyMatchKey(target.name)
    if (!nameKey || excludedKey(nameKey) || excludedKey(targetRoot)) continue
    matches.set(root, nameKey)
    matches.set(targetRoot, nameKey)
  }
  return matches
}
