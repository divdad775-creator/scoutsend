import { API_BASE, forwardCsrfHeader, proxyRequest } from "@/app/api/_proxy";
import { NextRequest } from "next/server";


export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
    const { id } = await params;
    return proxyRequest(`${API_BASE}/sender-mailboxes/${encodeURIComponent(id)}/reset-daily-count`, {
        method: "POST",
        headers: forwardCsrfHeader(req),
    });
}
