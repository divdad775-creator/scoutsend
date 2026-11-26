import { NextRequest, NextResponse } from "next/server";
import { API_BASE, getToken, proxyRequest } from "../../../_proxy";

export async function POST(
    _req: NextRequest,
    { params }: { params: Promise<{ id: string }> }
) {
    const { id } = await params;
    const token = await getToken();
    if (!token) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

    return proxyRequest(`${API_BASE}/replies/${encodeURIComponent(id)}/send-draft`, {
        method: "POST",
    });
}
