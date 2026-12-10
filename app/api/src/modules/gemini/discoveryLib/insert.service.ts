import { Prisma } from "@prisma/client";
import { prisma } from "../../../lib/prisma";
import { upsertCompany, upsertCompanySignal, extractDomain } from "../../../lib/company/company.upsert";
import { isExpectedLeadDuplicate, emailToDomain } from "./discovery";
import type { DiscoveredLead, LeadInsertOutcome } from "./discovery.types";
import { logger } from "../../../lib/logger";

const normEvidence = (s: string) => s.toLowerCase().replace(/[^a-z]/g, "");

/** true/false when evidence exists and a last name is known; null when not comparable. Log-only signal. */
function evidenceNameMatch(lead: DiscoveredLead): boolean | null {
    const last = normEvidence(lead.lastName ?? "");
    const haystack = normEvidence(`${lead.evidenceSnippet ?? ""} ${lead.sourceUrl ?? ""}`);
    if (last.length < 2 || haystack.length === 0) return null;
    return haystack.includes(last);
}

export async function insertLead(
    lead: DiscoveredLead,
    campaignId: string,
): Promise<LeadInsertOutcome> {
    const leadDomain = extractDomain(lead.website) ?? (lead.email ? emailToDomain(lead.email) : null);

    if (evidenceNameMatch(lead) === false) {
        logger.warn(
            { companyName: lead.companyName, source: lead.source },
            "[discovery] Lead last name not found in its source evidence (log-only)",
        );
    }

    try {
        const companyId = await upsertCompany({
            name: lead.companyName,
            website: lead.website,
            linkedinUrl: lead.linkedinUrl,
        });

        const signalResult = await upsertCompanySignal({
            companyId,
            signalType: lead.signalType,
            value: lead.signalValue,
            confidence: lead.rawConfidence,
            source: lead.source,
            explanation: lead.explanation,
        });

        const signalIsNew: boolean = signalResult?.isNew ?? false;

        let leadId: string;
        try {
            const created = await prisma.$transaction(tx =>
                tx.lead.create({
                    data: {
                        companyName: lead.companyName,
                        website: lead.website,
                        domain: leadDomain,
                        linkedinUrl: lead.linkedinUrl,
                        firstName: lead.firstName,
                        lastName: lead.lastName,
                        title: lead.title,
                        email: lead.email,
                        externalId: lead.externalId,
                        source: lead.source,
                        campaignId,
                        companyId,
                        enrichmentData: {
                            discoveredAt: new Date().toISOString(),
                            discoverySource: lead.source,
                            rawConfidence: lead.rawConfidence,
                            sourceWeight: lead.sourceWeight,
                            weightedScore: lead.weightedScore,
                            ...(lead.sourceUrl ? { sourceUrl: lead.sourceUrl } : {}),
                            ...(lead.evidenceSnippet ? { evidenceSnippet: lead.evidenceSnippet } : {}),
                            evidenceNameMatch: evidenceNameMatch(lead),
                        } as unknown as Prisma.InputJsonValue,
                        emailStatus: "NOT_ATTEMPTED",
                        ...(lead.signalValue
                            ? {
                                  signals: {
                                      create: [
                                          {
                                              signalType: lead.signalType,
                                              value: lead.signalValue.slice(0, 500),
                                              confidence: lead.rawConfidence,
                                              source: lead.source,
                                              explanation: lead.explanation ?? null,
                                          },
                                      ],
                                  },
                              }
                            : {}),
                    },
                    select: { id: true },
                })
            );
            leadId = created.id;
        } catch (createErr) {
            if (isExpectedLeadDuplicate(createErr)) {
                return { status: "skipped", companyId, signalIsNew };
            }
            throw createErr;
        }

        return { status: "created", companyId, leadId, signalIsNew, domain: leadDomain, lead };
    } catch (err) {
        return { status: "failed", companyName: lead.companyName, error: err };
    }
}