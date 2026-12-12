export type SweepMode = "off" | "dry-run" | "on";

export function getSweepMode(env: NodeJS.ProcessEnv = process.env): SweepMode {
  const raw = env.EMAIL_VERIFY_SWEEP_MODE?.trim().toLowerCase();
  if (raw === "on" || raw === "off") return raw;
  return "dry-run";
}

export function getSweepBatchSize(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number(env.EMAIL_VERIFY_SWEEP_BATCH);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 500 ? parsed : 50;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasVerificationState(enrichmentData: unknown): boolean {
  if (!isRecord(enrichmentData)) return false;
  const state = enrichmentData.emailVerification;
  return state !== undefined && state !== null;
}

export interface SweepCandidate {
  id: string;
  enrichmentData: unknown;
  qualificationScore: number | null;
  recommendedAction: string | null;
  campaign: {
    qualificationThreshold: number | null;
    linkedInAccountId: string | null;
  };
}

export interface SweepGateInput {
  qualificationScore: number | null;
  recommendedAction: string | null;
  qualificationThreshold: number | null;
  requireVerifiedEmail: boolean;
}

export function selectSweepLeads<T extends SweepCandidate>(
  candidates: readonly T[],
  gate: (input: SweepGateInput) => boolean,
  limit: number,
): T[] {
  const selected: T[] = [];
  for (const lead of candidates) {
    if (selected.length >= limit) break;
    if (hasVerificationState(lead.enrichmentData)) continue;
    const allowed = gate({
      qualificationScore: lead.qualificationScore,
      recommendedAction: lead.recommendedAction,
      qualificationThreshold: lead.campaign.qualificationThreshold,
      requireVerifiedEmail: !lead.campaign.linkedInAccountId,
    });
    if (allowed) selected.push(lead);
  }
  return selected;
}
