import { CreateMailboxPayload, MailboxesResponse, SenderMailboxDetail, UpdateMailboxPayload } from "./Mailbox.Types";
import { toUserErrorFromResponse } from "@/lib/user-error";


async function apiFetch<T>(url: string, options?: RequestInit): Promise<T> {
    const res = await fetch(url, options);
    if (!res.ok) {
        const friendly = await toUserErrorFromResponse(res);
        throw Object.assign(new Error(friendly), { status: res.status });
    }
    return (await res.json()) as T;
}

export async function fetchMailboxes(
    page = 1,
    limit = 20,
    filters?: { providerType?: string; health?: string }
): Promise<MailboxesResponse> {
    const params = new URLSearchParams({ page: String(page), limit: String(limit) });
    if (filters?.providerType) params.set("providerType", filters.providerType);
    if (filters?.health) params.set("health", filters.health);
    return apiFetch<MailboxesResponse>(`/api/sender-mailboxes?${params}`);
}

export async function fetchMailboxById(id: string): Promise<SenderMailboxDetail> {
    return apiFetch<SenderMailboxDetail>(`/api/sender-mailboxes/${id}`);
}

const CSRF_JSON_HEADERS = {
    "Content-Type": "application/json",
    "X-CSRF-Protection": "1",
};

export async function createMailbox(
    payload: CreateMailboxPayload
): Promise<SenderMailboxDetail> {
    return apiFetch<SenderMailboxDetail>("/api/sender-mailboxes", {
        method: "POST",
        headers: CSRF_JSON_HEADERS,
        body: JSON.stringify(payload),
    });
}

export async function updateMailbox(
    id: string,
    payload: UpdateMailboxPayload
): Promise<SenderMailboxDetail> {
    return apiFetch<SenderMailboxDetail>(`/api/sender-mailboxes/${id}`, {
        method: "PATCH",
        headers: CSRF_JSON_HEADERS,
        body: JSON.stringify(payload),
    });
}

export async function deleteMailbox(id: string): Promise<void> {
    const res = await fetch(`/api/sender-mailboxes/${id}`, {
        method: "DELETE",
        headers: { "X-CSRF-Protection": "1" },
    });
    if (!res.ok) {
        throw new Error(await toUserErrorFromResponse(res, "Couldn't remove this mailbox right now."));
    }
}

export async function verifyMailbox(id: string): Promise<{ connected: boolean }> {
    return apiFetch<{ connected: boolean }>(`/api/sender-mailboxes/${id}/verify`, {
        method: "POST",
        headers: CSRF_JSON_HEADERS,
    });
}

export async function resetMailboxDailyCount(id: string): Promise<SenderMailboxDetail> {
    return apiFetch<SenderMailboxDetail>(`/api/sender-mailboxes/${id}/reset-daily-count`, {
        method: "POST",
        headers: CSRF_JSON_HEADERS,
    });
}