import { NextRequest, NextResponse } from "next/server";
import { API_BASE, forwardSetCookies } from "../../_proxy";

export async function POST(req: NextRequest) {
    try {
        const body = await req.json();
        const res = await fetch(`${API_BASE}/auth/verify-email`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "X-Requested-With": "XMLHttpRequest",
            },
            body: JSON.stringify(body),
        });

        const data = await res.json();
        const response = NextResponse.json(data, { status: res.status });

        forwardSetCookies(res, response);

        return response;
    } catch {
        return NextResponse.json({ error: "Failed to reach API server" }, { status: 502 });
    }
}
