import { createHash } from "crypto";
import pLimit from "p-limit";
import { prisma } from "@/app/api/src/lib/prisma";
import { logger } from "@/app/api/src/lib/logger";
import { ApiKeyVault } from "@/app/api/src/lib/key-manager";
import { emitCampaignEvent } from "@/app/api/src/lib/campaign-events";
import { upsertCompany } from "@/app/api/src/lib/company/company.upsert";
import { leadScoringQueue } from "@/app/api/src/modules/gemini/campaign.queue";
import { scrapeCompanyText } from "./scrape";
import {
    extractSignals,
    synthesiseICP,
    enrichCompanyViaApollo,
    extractSignalsViaParametricKnowledge,
    CompanySignals,
    ICPProfile,
} from "./extract-signals";
import { queryApolloOrgs, ApolloOrg } from "./apolloCompanies";
import { rerankBySimilarity, RankedOrg } from "./rerank";

export interface LookalikeInput {
    clientUrls: string[];
    campaignId: string;
    userId: string;
    competitorTechUids?: string[];
}

export interface LookalikeResult {
    icpKeywords: string[];
    totalCandidates: number;
    skippedAlreadyEnriched: number;
    competitorLeadsFound: number;
    leads: Array<{
        apolloId: string;
        name: string;
        website?: string;
        industry?: string;
        employees?: number;
        description?: string;
        similarityScore: number;
        competitorSignal?: boolean;
        competitorTech?: string[];
    }>;
}

const SCRAPE_CONCURRENCY = 3;
const PERSIST_CONCURRENCY = 10;
const TOP_N = 50;

function urlHash(url: string): string {
    return createHash("sha256").update(url).digest("hex").slice(0, 16);
}

function normaliseDomain(raw: string | undefined): string | null {
    if (!raw) return null;
    try {
        const u = new URL(raw.startsWith("http") ? raw : `https://${raw}`);
        return u.hostname.replace(/^www\./, "").toLowerCase();
    } catch {
        return raw.replace(/^www\./, "").toLowerCase();
    }
}

async function loadEnrichedDeduplicationSets(campaignId: string): Promise<{
    enrichedExternalIds: Set<string>;
    enrichedDomains: Set<string>;
    enrichedWebsites: Set<string>;
}> {
    const existing = await prisma.lead.findMany({
        where: {
            campaignId,
            deletedAt: null,
        },
        select: {
            externalId: true,
            website: true,
            enrichmentData: true,
        },
    });

    const enrichedExternalIds = new Set<string>();
    const enrichedDomains = new Set<string>();
    const enrichedWebsites = new Set<string>();

    for (const lead of existing) {
        if (lead.externalId) enrichedExternalIds.add(lead.externalId);

        const domain = normaliseDomain(lead.website ?? undefined);
        if (domain) enrichedDomains.add(domain);

        if (lead.website) enrichedWebsites.add(lead.website.toLowerCase());

        const ed = lead.enrichmentData as Record<string, unknown> | null;
        if (ed?.domain && typeof ed.domain === "string") {
            const edDomain = normaliseDomain(ed.domain);
            if (edDomain) enrichedDomains.add(edDomain);
        }
    }

    return { enrichedExternalIds, enrichedDomains, enrichedWebsites };
}

function isAlreadyEnriched(
    org: ApolloOrg,
    sets: {
        enrichedExternalIds: Set<string>;
        enrichedDomains: Set<string>;
        enrichedWebsites: Set<string>;
    }
): { skip: boolean; reason: string } {
    if (sets.enrichedExternalIds.has(org.id)) {
        return { skip: true, reason: "externalId already in campaign" };
    }

    const websiteDomain = normaliseDomain(org.website_url);
    if (websiteDomain && sets.enrichedDomains.has(websiteDomain)) {
        return { skip: true, reason: `domain ${websiteDomain} already in campaign` };
    }

    const primaryDomain = normaliseDomain(org.primary_domain);
    if (primaryDomain && sets.enrichedDomains.has(primaryDomain)) {
        return { skip: true, reason: `primary_domain ${primaryDomain} already in campaign` };
    }

    if (org.website_url && sets.enrichedWebsites.has(org.website_url.toLowerCase())) {
        return { skip: true, reason: "website_url already in campaign" };
    }

    const emailDomain = org.email ? normaliseDomain(org.email.split("@")[1]) : null;
    if (emailDomain && sets.enrichedDomains.has(emailDomain)) {
        return { skip: true, reason: `email domain ${emailDomain} already in campaign` };
    }

    return { skip: false, reason: "" };
}

async function loadCachedSignals(
    campaignId: string
): Promise<Record<string, CompanySignals>> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { enrichmentData: true },
    });
    const ed = campaign?.enrichmentData as Record<string, unknown> | null;
    return (ed?.clientSignals as Record<string, CompanySignals>) ?? {};
}

const apolloPeopleVault = new ApiKeyVault("apollo-lookalike-people", "APOLLO_API_KEYS");

interface ApolloLookalikePerson {
    id?: string;
    first_name?: string;
    last_name?: string;
    title?: string;
    email?: string;
    linkedin_url?: string;
    seniority?: string;
    department?: string;
    departments?: string[];
}

function hashClientSignals(clientSignals: CompanySignals[]): string {
    const canonical = clientSignals.map((s) => ({
        businessModel: s.businessModel,
        targetCustomer: s.targetCustomer,
        valueProposition: s.valueProposition,
        apolloIndustries: [...s.apolloIndustries].sort(),
        employeeRanges: [...s.employeeRanges].sort(),
        keywords: [...s.keywords].sort(),
    }));
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 16);
}

async function fetchDecisionMakersForOrg(
    org: RankedOrg,
    resolvedDomain: string | null,
    apolloTitles: string[],
): Promise<ApolloLookalikePerson[]> {
    let key: string;
    try {
        key = await apolloPeopleVault.acquireKey();
    } catch {
        key = process.env.APOLLO_API_KEY ?? "";
    }
    if (!key) return [];

    const titles = apolloTitles.length > 0
        ? apolloTitles.slice(0, 6)
        : ["CEO", "Founder", "Co-Founder", "VP Sales", "CTO"];

    try {
        const res = await fetch("https://api.apollo.io/api/v1/mixed_people/search", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-cache",
                "X-Api-Key": key,
            },
            body: JSON.stringify({
                ...(resolvedDomain
                    ? { q_organization_domains_list: [resolvedDomain] }
                    : org.id
                        ? { organization_ids: [org.id] }
                        : {}),
                person_titles: titles,
                page: 1,
                per_page: 2,
            }),
            signal: AbortSignal.timeout(8_000),
        });

        if (!res.ok) {
            await apolloPeopleVault.reportFailure(key, res.status).catch(() => null);
            return [];
        }
        const data = (await res.json()) as { people?: ApolloLookalikePerson[] };
        return Array.isArray(data.people)
            ? data.people.filter((p) => Boolean(p.first_name || p.last_name))
            : [];
    } catch {
        return [];
    }
}

async function persistEnrichmentData(
    campaignId: string,
    icpProfile: ICPProfile,
    icpVec: number[],
    updatedSignalCache: Record<string, CompanySignals>,
    icpSignalsHash: string
): Promise<void> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { enrichmentData: true },
    });
    const existing = (campaign?.enrichmentData as Record<string, unknown>) ?? {};

    await prisma.campaign.update({
        where: { id: campaignId },
        data: {
            enrichmentData: {
                ...existing,
                lookalikeICP: icpProfile as any,
                lookalikeIcpVec: icpVec,
                lookalikeIcpVecHash: icpSignalsHash,
                clientSignals: updatedSignalCache as any,
                lookalikeRunAt: new Date().toISOString(),
            } as any,
        },
    });
}

async function loadCachedIcpVec(campaignId: string, expectedHash: string): Promise<number[] | undefined> {
    const campaign = await prisma.campaign.findUnique({
        where: { id: campaignId },
        select: { enrichmentData: true },
    });
    const ed = campaign?.enrichmentData as Record<string, unknown> | null;
    if (!ed || ed.lookalikeIcpVecHash !== expectedHash) {
        return undefined;
    }
    const vec = ed.lookalikeIcpVec;
    return Array.isArray(vec) ? (vec as number[]) : undefined;
}

type CompetitorMap = Map<string, string[]>;

export async function runLookalikeAgent(input: LookalikeInput): Promise<LookalikeResult> {
    const { clientUrls, campaignId, userId, competitorTechUids } = input;

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "lookalike",
        label: "Lookalike Search",
        progress: 5,
        detail: "Analysing client websites…",
    });

    const cachedSignals = await loadCachedSignals(campaignId);
    const updatedSignalCache: Record<string, CompanySignals> = { ...cachedSignals };

    const scrapeLimit = pLimit(SCRAPE_CONCURRENCY);
    const signalResults = await Promise.allSettled(
        clientUrls.map((url) =>
            scrapeLimit(async () => {
                const hash = urlHash(url);
                if (cachedSignals[hash]) {
                    logger.info({ url }, "[lookalike] Using cached signals for URL");
                    return cachedSignals[hash];
                }

                const text = await scrapeCompanyText(url);
                if (text.trim().length >= 100) {
                    const signals = await extractSignals(url, text);
                    updatedSignalCache[hash] = signals;
                    logger.info({ url }, "[lookalike] Signals extracted via scrape");
                    return signals;
                }

                logger.warn(
                    { url, textLength: text.trim().length },
                    "[lookalike] Scrape returned insufficient text — falling back to Apollo enrichment"
                );

                let domain: string | null = null;
                try {
                    const u = new URL(url.startsWith("http") ? url : `https://${url}`);
                    domain = u.hostname.replace(/^www\./, "").toLowerCase();
                } catch {
                    domain = url.replace(/^www\./, "").toLowerCase();
                }

                if (domain) {
                    const apolloSignals = await enrichCompanyViaApollo(domain, {
                        campaignId,
                        url,
                    });
                    if (apolloSignals) {
                        updatedSignalCache[hash] = apolloSignals;
                        logger.info({ url, domain }, "[lookalike] Signals extracted via Apollo enrichment");
                        return apolloSignals;
                    }
                }

                logger.warn(
                    { url, domain },
                    "[lookalike] Apollo enrichment failed — falling back to parametric knowledge"
                );

                const parametricSignals = await extractSignalsViaParametricKnowledge(url, {
                    campaignId,
                });
                if (parametricSignals) {
                    updatedSignalCache[hash] = parametricSignals;
                    logger.info({ url }, "[lookalike] Signals extracted via parametric knowledge");
                    return parametricSignals;
                }

                throw new Error(
                    `[lookalike] All signal-extraction tiers failed for ${url}. Scrape blocked, no Apollo record, and Gemini does not recognise the company.`
                );
            })
        )
    );

    const clientSignals: CompanySignals[] = signalResults
        .filter((r): r is PromiseFulfilledResult<CompanySignals> => r.status === "fulfilled")
        .map((r) => r.value);

    if (clientSignals.length < 1) {
        throw new Error(
            `Could only extract signals from ${clientSignals.length}/${clientUrls.length} URLs. Ensure the URLs are publicly accessible and try again.`
        );
    }

    logger.info(
        { campaignId, extracted: clientSignals.length },
        "[lookalike] Signals extracted"
    );

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "lookalike",
        label: "Lookalike Search",
        progress: 25,
        detail: "Building ICP profile…",
    });

    const icpProfile = await synthesiseICP(clientSignals);

    logger.info(
        { campaignId, queryVariants: icpProfile.queryVariants },
        "[lookalike] ICP profile synthesised"
    );

    const clientSignalsHash = hashClientSignals(clientSignals);
    const cachedIcpVec = await loadCachedIcpVec(campaignId, clientSignalsHash);

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "lookalike",
        label: "Lookalike Search",
        progress: 40,
        detail: "Querying Apollo for lookalike companies…",
    });

    const [apolloCandidates, competitorCandidates] = await Promise.all([
        queryApolloOrgs({
            keywords: icpProfile.keywords,
            industries: icpProfile.apolloIndustries,
            employeeRanges: icpProfile.employeeRanges,
            queryVariants: icpProfile.queryVariants.slice(0, 3),
            excludeKeywords: icpProfile.excludeKeywords,
            perVariant: 20,
        }),
        competitorTechUids && competitorTechUids.length > 0
            ? queryApolloOrgs({
                keywords: icpProfile.keywords,
                industries: icpProfile.apolloIndustries,
                employeeRanges: icpProfile.employeeRanges,
                queryVariants: icpProfile.queryVariants.slice(0, 2),
                excludeKeywords: icpProfile.excludeKeywords,
                perVariant: 25,
                technologyUids: competitorTechUids,
            }).catch((err) => {
                logger.warn({ err }, "[lookalike] Competitor-tech lane failed — continuing without it");
                return [] as ApolloOrg[];
            })
            : Promise.resolve([] as ApolloOrg[]),
    ]);

    const competitorOrgIds: CompetitorMap = new Map();
    for (const org of competitorCandidates) {
        if (!competitorOrgIds.has(org.id)) {
            competitorOrgIds.set(org.id, competitorTechUids ?? []);
        }
    }

    const seen = new Set<string>(apolloCandidates.map((o) => o.id));
    const mergedCandidates: ApolloOrg[] = [...apolloCandidates];
    for (const org of competitorCandidates) {
        if (!seen.has(org.id)) {
            seen.add(org.id);
            mergedCandidates.push(org);
        }
    }

    logger.info(
        {
            campaignId,
            icpCandidates: apolloCandidates.length,
            competitorCandidates: competitorCandidates.length,
            merged: mergedCandidates.length,
        },
        "[lookalike] Apollo candidates retrieved (both lanes)"
    );

    const apolloCandidatesAll = mergedCandidates;

    if (apolloCandidatesAll.length === 0) {
        throw new Error(
            "Apollo returned no companies for the synthesised ICP. Try adding more client URLs or broadening the target industry."
        );
    }

    const dedupSets = await loadEnrichedDeduplicationSets(campaignId);

    let skippedAlreadyEnriched = 0;
    const candidatesToRank: ApolloOrg[] = [];

    for (const org of apolloCandidatesAll) {
        const { skip, reason } = isAlreadyEnriched(org, dedupSets);
        if (skip) {
            skippedAlreadyEnriched++;
            logger.debug(
                { orgId: org.id, name: org.name, reason },
                "[lookalike] Candidate skipped — already in campaign"
            );
            continue;
        }
        candidatesToRank.push(org);
    }

    logger.info(
        {
            campaignId,
            total: apolloCandidates.length,
            toRank: candidatesToRank.length,
            skipped: skippedAlreadyEnriched,
        },
        "[lookalike] Dedup against existing leads complete"
    );

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "lookalike",
        label: "Lookalike Search",
        progress: 60,
        detail: `Ranking ${candidatesToRank.length} new candidates…`,
    });

    const { ranked, icpVec } = await rerankBySimilarity(
        clientSignals,
        candidatesToRank,
        cachedIcpVec
    );

    await persistEnrichmentData(campaignId, icpProfile, icpVec, updatedSignalCache, clientSignalsHash);

    emitCampaignEvent({
        campaignId,
        type: "progress",
        jobName: "lookalike",
        label: "Lookalike Search",
        progress: 85,
        detail: "Persisting leads…",
    });

    const top = ranked.slice(0, TOP_N);
    const persistedLeadIds: string[] = [];

    const persistLimit = pLimit(PERSIST_CONCURRENCY);
    await Promise.allSettled(
        top.map((org) =>
            persistLimit(async () => {
                const isCompetitorLead = competitorOrgIds.has(org.id);
                const competitorTechArr = isCompetitorLead
                    ? (competitorOrgIds.get(org.id) ?? [])
                    : [];
                const resolvedDomain = org.primary_domain || normaliseDomain(org.website_url) || null;
                const companyId = await upsertCompany({
                    name: org.name,
                    website: org.website_url,
                }).catch(() => null);

                const baseEnrichmentData = {
                    apolloId: org.id,
                    domain: resolvedDomain,
                    similarityScore: org.similarityScore,
                    source: "lookalike",
                    industry: org.industry,
                    description: org.short_description,
                };
                const baseSignal = {
                    signalType: (isCompetitorLead ? "TECH_SIGNAL" : "INTENT_SIGNAL") as "TECH_SIGNAL" | "INTENT_SIGNAL",
                    value: isCompetitorLead
                        ? `Uses competitor stack: ${competitorTechArr.join(", ")}`
                        : `Lookalike ICP match (${(org.similarityScore * 100).toFixed(0)}% similarity)`,
                    confidence: Math.min(0.95, Math.max(0.65, org.similarityScore || 0.8)),
                    source: "lookalike",
                    explanation: org.short_description
                        ? org.short_description.slice(0, 300)
                        : `High-similarity lookalike match for ${org.name}`,
                };

                const decisionMakers = await fetchDecisionMakersForOrg(
                    org,
                    resolvedDomain,
                    icpProfile.apolloTitles,
                );

                if (decisionMakers.length > 0) {
                    for (let idx = 0; idx < decisionMakers.length; idx++) {
                        const person = decisionMakers[idx];
                        const rawEmail = person.email?.trim().toLowerCase();
                        const usableEmail =
                            rawEmail && !rawEmail.startsWith("email_not_unlocked@") ? rawEmail : null;
                        const personExternalId =
                            person.id || `${org.id}:person:${person.first_name ?? ""}:${person.last_name ?? idx}`;
                        const department = person.department || person.departments?.[0] || null;

                        const leadRecord = await prisma.lead.upsert({
                            where: {
                                campaignId_externalId: { campaignId, externalId: personExternalId },
                            },
                            update: {
                                domain: resolvedDomain,
                                ...(companyId ? { companyId } : {}),
                                ...(person.first_name ? { firstName: person.first_name } : {}),
                                ...(person.last_name ? { lastName: person.last_name } : {}),
                                ...(person.title ? { title: person.title } : {}),
                                ...(person.linkedin_url ? { linkedinUrl: person.linkedin_url } : {}),
                                ...(person.seniority ? { seniority: person.seniority } : {}),
                                ...(department ? { department } : {}),
                                ...(isCompetitorLead && {
                                    competitorSignal: true,
                                    competitorTech: competitorTechArr,
                                }),
                                enrichmentData: baseEnrichmentData,
                            },
                            create: {
                                campaignId,
                                companyName: org.name,
                                companyId,
                                website: org.website_url,
                                domain: resolvedDomain,
                                firstName: person.first_name ?? null,
                                lastName: person.last_name ?? null,
                                title: person.title ?? null,
                                email: usableEmail,
                                emailStatus: usableEmail ? "FOUND" : "NOT_ATTEMPTED",
                                linkedinUrl: person.linkedin_url ?? null,
                                seniority: person.seniority ?? null,
                                department,
                                source: "lookalike",
                                externalId: personExternalId,
                                competitorSignal: isCompetitorLead,
                                competitorTech: competitorTechArr,
                                enrichmentData: baseEnrichmentData,
                                signals: { create: [baseSignal] },
                            },
                            select: { id: true },
                        });

                        persistedLeadIds.push(leadRecord.id);
                    }
                    return;
                }

                const leadRecord = await prisma.lead.upsert({
                    where: {
                        campaignId_externalId: { campaignId, externalId: org.id },
                    },
                    update: {
                        domain: resolvedDomain,
                        ...(companyId ? { companyId } : {}),
                        ...(isCompetitorLead && {
                            competitorSignal: true,
                            competitorTech: competitorTechArr,
                        }),
                        enrichmentData: baseEnrichmentData,
                    },
                    create: {
                        campaignId,
                        companyName: org.name,
                        companyId,
                        website: org.website_url,
                        domain: resolvedDomain,
                        source: "lookalike",
                        externalId: org.id,
                        competitorSignal: isCompetitorLead,
                        competitorTech: competitorTechArr,
                        enrichmentData: baseEnrichmentData,
                        signals: { create: [baseSignal] },
                    },
                    select: { id: true },
                });

                persistedLeadIds.push(leadRecord.id);
            })
        )
    );

    if (persistedLeadIds.length > 0) {
        try {
            const campaignRecord = await prisma.campaign.findUnique({
                where: { id: campaignId },
                select: { icpDescription: true },
            });
            const icpDescription = campaignRecord?.icpDescription ?? icpProfile.keywords.join(", ") ?? "";
            const SCORE_CHUNK = 50;
            for (let i = 0; i < persistedLeadIds.length; i += SCORE_CHUNK) {
                const chunk = persistedLeadIds.slice(i, i + SCORE_CHUNK);
                const chunkHash = createHash("sha256").update(chunk.slice().sort().join(",")).digest("hex").slice(0, 16);
                await leadScoringQueue.add(
                    "score-lead-batch",
                    { leadIds: chunk, campaignId, icpDescription },
                    {
                        jobId: `lookalike-score-${campaignId}-${chunkHash}`,
                        attempts: 2,
                        backoff: { type: "exponential", delay: 5_000 },
                        removeOnComplete: { age: 300 },
                        removeOnFail: { age: 3600 },
                    }
                );
            }
        } catch (err) {
            logger.warn({ err, campaignId }, "[lookalike] Failed to enqueue lead scoring for lookalike leads");
        }
    }

    const competitorLeadsFound = top.filter((org) => competitorOrgIds.has(org.id)).length;

    emitCampaignEvent({
        campaignId,
        type: "completed",
        jobName: "lookalike",
        label: "Lookalike Search",
        detail: `${top.length} companies found (${competitorLeadsFound} competitor users), ${skippedAlreadyEnriched} already in campaign`,
    });

    if (competitorLeadsFound > 0) {
        emitCampaignEvent({
            campaignId,
            type: "active",
            jobName: "competitor-intelligence",
            label: "Competitor Intelligence",
            detail: `${competitorLeadsFound} lead${competitorLeadsFound !== 1 ? "s" : ""} use competitor tools — confirm your differentiators to personalise displacement emails.`,
        });
    }

    logger.info(
        { campaignId, leads: top.length, competitorLeads: competitorLeadsFound, skipped: skippedAlreadyEnriched, userId },
        "[lookalike] Agent complete"
    );

    return {
        icpKeywords: icpProfile.keywords,
        totalCandidates: apolloCandidatesAll.length,
        skippedAlreadyEnriched,
        competitorLeadsFound,
        leads: top.map((org) => ({
            apolloId: org.id,
            name: org.name,
            website: org.website_url,
            industry: org.industry,
            employees: org.estimated_num_employees,
            description: org.short_description,
            similarityScore: org.similarityScore,
            competitorSignal: competitorOrgIds.has(org.id),
            competitorTech: competitorOrgIds.get(org.id),
        })),
    };
}