import { CreateDomainPayload, DnsVerifyResult, DomainsResponse, SenderDomainDetail, UpdateDomainPayload } from "./domain.type";
import { toUserErrorFromResponse } from "@/lib/user-error";

export async function fetchDomains(
    page = 1,
    limit = 20,
    health?: string
): Promise<DomainsResponse> {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (health) params.set("health", health);
    const res = await fetch(`/api/sender-domains?${params}`);
    if (!res.ok) {
        throw Object.assign(new Error(await toUserErrorFromResponse(res, "Couldn't load sending domains right now.")), { status: res.status });
    }
    return res.json();
}

export async function fetchDomainById(id: string): Promise<SenderDomainDetail> {
    const res = await fetch(`/api/sender-domains/${id}`);
    if (!res.ok) {
        throw Object.assign(new Error(await toUserErrorFromResponse(res, "Couldn't load domain details right now.")), { status: res.status });
    }
    return res.json();
}

export async function createDomain(payload: CreateDomainPayload): Promise<SenderDomainDetail> {
    const res = await fetch(`/api/sender-domains`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(await toUserErrorFromResponse(res, "Couldn't add this domain right now."));
    return res.json();
}

export async function updateDomain(
    id: string,
    payload: UpdateDomainPayload
): Promise<SenderDomainDetail> {
    const res = await fetch(`/api/sender-domains/${id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
    });
    if (!res.ok) throw new Error(await toUserErrorFromResponse(res, "Couldn't save domain settings right now."));
    return res.json();
}

export async function deleteDomain(id: string): Promise<void> {
    const res = await fetch(`/api/sender-domains/${id}`, { method: "DELETE" });
    if (!res.ok) {
        throw new Error(await toUserErrorFromResponse(res, "Couldn't remove this domain right now."));
    }
}

export async function resetDailyCount(id: string): Promise<SenderDomainDetail> {
    const res = await fetch(`/api/sender-domains/${id}/reset-daily-count`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(await toUserErrorFromResponse(res, "Couldn't reset today's send count right now."));
    return res.json();
}

export async function verifyDomainDns(id: string): Promise<DnsVerifyResult> {
    const res = await fetch(`/api/sender-domains/${id}/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(await toUserErrorFromResponse(res, "Couldn't check DNS records right now."));
    return res.json();
}