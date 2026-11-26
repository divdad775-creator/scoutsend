import { NextRequest } from "next/server";
import { API_BASE, forwardCsrfHeader, proxyRequest } from "../../_proxy";

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return proxyRequest(`${API_BASE}/sender-mailboxes/${encodeURIComponent(id)}`);
}

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    const body = await req.json();
    return proxyRequest(`${API_BASE}/sender-mailboxes/${encodeURIComponent(id)}`, {
        method: "PATCH",
        headers: forwardCsrfHeader(req),
        body: JSON.stringify(body),
    });
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return proxyRequest(`${API_BASE}/sender-mailboxes/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: forwardCsrfHeader(req),
    });
}
