import { NextRequest } from "next/server";
import { API_BASE, forwardCsrfHeader, proxyRequest } from "@/app/api/_proxy";

export async function POST(
    req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params;
    return proxyRequest(`${API_BASE}/sender-mailboxes/${encodeURIComponent(id)}/verify-dns`, {
        method: "POST",
        headers: forwardCsrfHeader(req),
    });
}
