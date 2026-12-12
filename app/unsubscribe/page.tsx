"use client";

import { useState, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import { toUserErrorFromResponse } from "@/lib/user-error";

function UnsubscribeContent() {
  const searchParams = useSearchParams();
  const mid = searchParams.get("mid") || searchParams.get("messageId");
  const token = searchParams.get("token");
  const emailParam = searchParams.get("email");

  const [status, setStatus] = useState<"idle" | "ready" | "loading" | "success" | "error">(
    mid && token ? "ready" : emailParam ? "success" : "idle"
  );
  const [email] = useState<string>(emailParam || "");
  const [errorMsg, setErrorMsg] = useState<string>("");

  const confirmUnsubscribe = () => {
    if (!mid || !token) return;
    setStatus("loading");
    fetch(`/webhooks/unsubscribe/${encodeURIComponent(token)}/confirm?mid=${encodeURIComponent(mid)}`, {
      method: "POST",
    })
      .then(async (res) => {
        if (res.ok) {
          setStatus("success");
        } else {
          const friendly = await toUserErrorFromResponse(
            res,
            "We couldn't verify this unsubscribe link. It may have expired — reply \"unsubscribe\" to the email and you'll be removed immediately."
          );
          setErrorMsg(friendly);
          setStatus("error");
        }
      })
      .catch(() => {
        setErrorMsg("Couldn't connect right now. Please check your internet connection and try again.");
        setStatus("error");
      });
  };

  return (
    <div className="min-h-screen bg-[var(--background)] flex flex-col items-center justify-center p-6 text-[var(--text-primary)]">
      <div className="w-full max-w-md bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-8 text-center shadow-2xl relative overflow-hidden">
        <div className="flex items-center justify-center gap-2 mb-6">
          <div className="w-8 h-8 rounded-lg bg-[var(--red)] flex items-center justify-center">
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="10" stroke="#fff" strokeWidth="1.5" />
              <circle cx="12" cy="12" r="5" stroke="#fff" strokeWidth="1.5" />
              <circle cx="12" cy="12" r="1.5" fill="#fff" />
            </svg>
          </div>
          <span className="font-display font-bold text-lg text-[var(--text-primary)]">
            Scout<span className="text-[var(--red)]">Send</span>
          </span>
        </div>

        {status === "ready" && (
          <div className="py-4 space-y-4">
            <h1 className="text-xl font-bold font-display">Confirm Unsubscribe</h1>
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
              Are you sure you want to stop receiving emails from this sender?
            </p>
            <button
              type="button"
              onClick={confirmUnsubscribe}
              className="inline-block mt-2 text-sm font-semibold px-5 py-2.5 rounded-lg bg-[var(--red)] text-white hover:bg-[var(--red-dim)] transition-colors"
            >
              Yes, unsubscribe me
            </button>
          </div>
        )}

        {status === "loading" && (
          <div className="py-8 space-y-4">
            <div className="w-10 h-10 border-2 border-[var(--red)] border-t-transparent rounded-full animate-spin mx-auto" />
            <p className="text-sm text-[var(--text-secondary)]">Processing your unsubscribe request...</p>
          </div>
        )}

        {status === "success" && (
          <div className="py-4 space-y-4">
            <div className="w-12 h-12 bg-emerald-500/10 text-emerald-500 rounded-full flex items-center justify-center mx-auto text-xl font-bold">
              ✓
            </div>
            <h1 className="text-xl font-bold font-display">Unsubscribed Successfully</h1>
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
              {email ? (
                <><strong>{email}</strong> has been removed from our outreach lists.</>
              ) : (
                <>Your email address has been removed from our outreach lists.</>
              )}
              <br />You will no longer receive sales or marketing campaigns from this sender.
            </p>
            <div className="pt-4 border-t border-[var(--border)] text-xs text-[var(--text-muted)]">
              Changed your mind or unsubscribed by mistake? Contact the sender directly.
            </div>
          </div>
        )}

        {status === "error" && (
          <div className="py-4 space-y-4">
            <div className="w-12 h-12 bg-rose-500/10 text-rose-500 rounded-full flex items-center justify-center mx-auto text-xl font-bold">
              !
            </div>
            <h1 className="text-xl font-bold font-display">Unable to Process Request</h1>
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
              {errorMsg || "The unsubscribe link is invalid or has expired."}
            </p>
            <Link
              href="/"
              className="inline-block mt-4 text-xs font-semibold px-4 py-2 rounded-lg bg-[var(--surface-2)] hover:bg-[var(--surface-3)] transition-colors"
            >
              Return to Homepage
            </Link>
          </div>
        )}

        {status === "idle" && (
          <div className="py-4 space-y-4">
            <h1 className="text-xl font-bold font-display">Email Preferences</h1>
            <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
              To unsubscribe from email communications, please use the direct unsubscribe link provided at the footer of the email you received.
            </p>
            <Link
              href="/"
              className="inline-block mt-4 text-xs font-semibold px-4 py-2 rounded-lg bg-[var(--red)] text-white hover:bg-[var(--red-dim)] transition-colors"
            >
              Go to ScoutSend Home
            </Link>
          </div>
        )}
      </div>
    </div>
  );
}

export default function UnsubscribePage() {
  return (
    <Suspense fallback={<div className="min-h-screen bg-[var(--background)] flex items-center justify-center text-sm text-[var(--text-muted)]">Loading...</div>}>
      <UnsubscribeContent />
    </Suspense>
  );
}
