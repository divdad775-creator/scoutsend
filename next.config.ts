import type { NextConfig } from "next";
import path from "path";

const nextConfig: NextConfig = {
    serverExternalPackages: [
        "ioredis",
        "bullmq",
        "@bull-board/api",
        "bcrypt",
        "nodemailer",
    ],
    turbopack: {
        root: path.resolve(__dirname),
    },
    // Unsubscribe links, one-click POSTs and tracking URLs are emitted as <APP_URL>/webhooks/...
    // If APP_URL is the Next.js origin and no reverse proxy routes /webhooks to the API, they 404.
    // (/unsubscribe is a real Next page, so it is NOT proxied.) Harmless if a proxy already handles it.
    async rewrites() {
        const api = (process.env.INTERNAL_API_URL ?? process.env.API_URL ?? "http://127.0.0.1:8080").replace(/\/+$/, "");
        return [
            { source: "/webhooks/:path*", destination: `${api}/webhooks/:path*` },
            { source: "/billing/webhook", destination: `${api}/billing/webhook` },
            { source: "/health", destination: `${api}/health` },
        ];
    },

    async headers() {
        return [
            {
                // Apply to all routes
                source: "/(.*)",
                headers: [
                    { key: "X-Frame-Options",        value: "DENY" },
                    { key: "X-Content-Type-Options", value: "nosniff" },
                    { key: "Referrer-Policy",         value: "strict-origin-when-cross-origin" },
                    {
                        key: "Permissions-Policy",
                        value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
                    },
                    // HSTS — only effective over HTTPS; safe to include, ignored over HTTP
                    {
                        key: "Strict-Transport-Security",
                        value: "max-age=63072000; includeSubDomains; preload",
                    },
                ],
            },
            {
                // Dashboard routes — additionally block embedding by other origins
                source: "/dashboard(.*)",
                headers: [
                    { key: "X-Frame-Options", value: "DENY" },
                ],
            },
        ];
    },
};

export default nextConfig;
