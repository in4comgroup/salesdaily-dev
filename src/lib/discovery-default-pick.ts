// Default choice of «Найти в источниках» (2026-11-24): which candidates are
// pre-checked in the dialog AND which ones the automatic run creates
// (`src/server/discovery-auto.ts`) — ONE rule, so «automatic» = «a person
// pressed «Применить» without changing the checkboxes».
//
// Picked: confidence high / medium, not a possible duplicate (company /
// contact), not a possible move (contact). Low-confidence candidates and
// links stay for a person (the dialog with «Повторно просканировать»).
// Pure, no server imports; unit-tested in discovery-default-pick.test.ts.

import type {
  ApplyDiscoveryInput,
  ClientCandidate,
  ContactCandidate,
  DiscoveryPreview,
  LinkProposal,
} from "@/server/discovery-core"

export function isDefaultClientPick(c: Pick<ClientCandidate, "confidence" | "possibleDuplicate">): boolean {
  return !c.possibleDuplicate && c.confidence !== "low"
}

export function isDefaultContactPick(
  c: Pick<ContactCandidate, "confidence" | "possibleDuplicate" | "possibleMove">,
): boolean {
  return !c.possibleDuplicate && !c.possibleMove && c.confidence !== "low"
}

export function isDefaultLinkPick(l: Pick<LinkProposal, "confidence">): boolean {
  return l.confidence !== "low"
}

/** Resolve the displayed and submitted target from the same selection. */
export function selectableLink(link: LinkProposal, clients: ReadonlySet<string>, contacts: ReadonlySet<string>) {
  const alt = link.altClient
  const proposal: LinkProposal = alt && clients.has(alt.normalisedKey)
    ? { ...link, client: { kind: "new", normalisedKey: alt.normalisedKey }, clientName: alt.displayName }
    : link
  let blockedReason: string | null = null
  if (proposal.contact.kind === "new" && !contacts.has(proposal.contact.email)) {
    blockedReason = "Контакт не отмечен — связь не будет создана"
  } else if (proposal.client.kind === "new" && !clients.has(proposal.client.normalisedKey)) {
    blockedReason = "Компания не отмечена — связь не будет создана"
  }
  return { proposal, blockedReason }
}

/** The apply input of the default choice (no name overrides). */
export function defaultDiscoveryApplyInput(preview: DiscoveryPreview): ApplyDiscoveryInput {
  const clients = new Set(preview.clientCandidates.filter(isDefaultClientPick).map((c) => c.normalisedKey))
  const contacts = new Set(preview.contactCandidates.filter(isDefaultContactPick).map((c) => c.email))
  return {
    selectedClientKeys: [...clients],
    selectedContactEmails: [...contacts],
    contactNameOverrides: {},
    selectedLinks: preview.linkProposals.filter(isDefaultLinkPick)
      .map((link) => selectableLink(link, clients, contacts))
      .filter((row) => !row.blockedReason)
      .map(({ proposal }) => ({ contact: proposal.contact, client: proposal.client })),
    scannedRowIds: preview.scannedRowIds,
    candidates: { clients: preview.clientCandidates, contacts: preview.contactCandidates },
    clientEnrichments: preview.clientEnrichments,
    nativeNames: preview.nativeNames,
    displayNames: preview.displayNames,
    phones: preview.phones,
    positions: preview.positions,
  }
}
