export interface CampaignMailboxShape {
  senderMailboxId?: string | null;
  senderMailboxes?: ReadonlyArray<{ id: string }> | null;
  linkedInAccountId?: string | null;
}

/**
 * Resolves all deduplicated email mailbox IDs configured on a campaign,
 * combining the legacy single `senderMailboxId` with the M:N `senderMailboxes` pool.
 */
export function resolveCampaignMailboxIds(campaign: {
  senderMailboxId?: string | null;
  senderMailboxes?: ReadonlyArray<{ id: string }> | null;
}): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];

  if (campaign.senderMailboxId) {
    seen.add(campaign.senderMailboxId);
    ordered.push(campaign.senderMailboxId);
  }

  for (const mailbox of campaign.senderMailboxes ?? []) {
    if (mailbox?.id && !seen.has(mailbox.id)) {
      seen.add(mailbox.id);
      ordered.push(mailbox.id);
    }
  }

  return ordered;
}

/**
 * Returns true if the campaign has at least one configured email sender mailbox
 * via either legacy `senderMailboxId` or the multi-mailbox `senderMailboxes` pool.
 */
export function hasConfiguredEmailMailbox(campaign: {
  senderMailboxId?: string | null;
  senderMailboxes?: ReadonlyArray<{ id: string }> | null;
}): boolean {
  return resolveCampaignMailboxIds(campaign).length > 0;
}

/**
 * Returns true if the campaign has at least one outbound channel configured
 * (email mailbox or LinkedIn account).
 */
export function hasConfiguredOutboundChannel(campaign: CampaignMailboxShape): boolean {
  return hasConfiguredEmailMailbox(campaign) || Boolean(campaign.linkedInAccountId);
}

