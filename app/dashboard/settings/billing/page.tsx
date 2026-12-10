"use client";

import { useState, useEffect, useCallback, Suspense } from "react";
import { useSearchParams } from "next/navigation";
import { TopBar } from "@/app/components/dashboard/TopBar";
import { Check, Zap, CreditCard, Sparkles, ExternalLink, AlertCircle } from "lucide-react";
import { toUserErrorFromResponse, toUserMessage } from "@/lib/user-error";

interface Subscription {
  id: string;
  orgId: string;
  planTier: "FREE" | "STARTER" | "GROWTH" | "ENTERPRISE";
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELED" | "UNPAID";
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  seatLimit: number;
  campaignLimit: number;
  currentPeriodEnd: string | null;
  trialEndsAt: string | null;
}

function BillingContent() {
  const searchParams = useSearchParams();
  const checkoutStatus = searchParams.get("checkout");

  const [sub, setSub] = useState<Subscription | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadSubscription = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/billing/subscription", { credentials: "include" });
      if (!res.ok) throw new Error(await toUserErrorFromResponse(res, "Couldn't load your subscription details right now."));
      const data = await res.json();
      setSub(data.subscription);
    } catch (err) {
      setError(toUserMessage(err, "Couldn't load your subscription details right now. Please try again."));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadSubscription();
  }, [loadSubscription]);

  async function handleUpgrade(tier: "STARTER" | "GROWTH") {
    setActionLoading(tier);
    setError(null);
    try {
      const res = await fetch("/api/billing/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ tier }),
      });
      if (!res.ok) {
        throw new Error(await toUserErrorFromResponse(res, "Billing checkout is temporarily unavailable. Please try again shortly."));
      }
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      }
    } catch (err) {
      setError(toUserMessage(err, "Billing checkout is temporarily unavailable. Please try again shortly."));
      setActionLoading(null);
    }
  }

  async function handleOpenPortal() {
    setActionLoading("portal");
    setError(null);
    try {
      const res = await fetch("/api/billing/portal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(await toUserErrorFromResponse(res, "Couldn't open your billing portal right now. Please try again shortly."));
      }
      const data = await res.json();
      if (data.url) {
        window.location.href = data.url;
      }
    } catch (err) {
      setError(toUserMessage(err, "Couldn't open your billing portal right now. Please try again shortly."));
      setActionLoading(null);
    }
  }

  const currentTier = sub?.planTier ?? "FREE";

  const tiers = [
    {
      id: "FREE",
      name: "Free",
      price: "$0",
      period: "forever",
      desc: "For exploring lead discovery and email drafting",
      seats: 3,
      campaigns: 5,
      features: [
        "100 lead reveals / mo",
        "3 team seats",
        "5 campaigns limit",
        "1 sender mailbox",
        "Community support",
      ],
    },
    {
      id: "STARTER",
      name: "Starter",
      price: "$49",
      period: "/ month",
      desc: "For early SDRs accelerating outbound sales",
      seats: 10,
      campaigns: 20,
      features: [
        "1,000 lead reveals / mo",
        "10 team seats",
        "20 active campaigns",
        "5 sender mailboxes",
        "Standard support",
      ],
    },
    {
      id: "GROWTH",
      name: "Growth",
      price: "$149",
      period: "/ month",
      desc: "For scaling revenue teams closing deals",
      seats: 30,
      campaigns: 100,
      features: [
        "5,000 lead reveals / mo",
        "30 team seats",
        "100 active campaigns",
        "20 sender mailboxes",
        "CRM synchronization",
        "Priority 24/7 support",
      ],
      highlight: true,
    },
    {
      id: "ENTERPRISE",
      name: "Enterprise",
      price: "Custom",
      period: "",
      desc: "For high-volume enterprise organizations",
      seats: -1,
      campaigns: -1,
      features: [
        "Unlimited reveal volume",
        "Unlimited team seats",
        "Unlimited campaigns",
        "Dedicated IP warmups",
        "Custom SLA & SSO",
      ],
    },
  ];

  return (
    <div className="flex flex-col h-full bg-[var(--background)]">
      <TopBar title="Billing & Plans" subtitle="Manage your organization subscription and usage limits" />

      <div className="flex-1 overflow-y-auto p-6 space-y-8 max-w-6xl">
        {checkoutStatus === "success" && (
          <div className="flex items-center gap-3 p-4 bg-emerald-500/10 border border-emerald-500/30 rounded-xl text-emerald-400 text-sm">
            <Check className="w-5 h-5 shrink-0" />
            <span>Thank you! Your subscription was successfully updated. Changes may take up to a minute to reflect.</span>
          </div>
        )}

        {checkoutStatus === "cancelled" && (
          <div className="flex items-center gap-3 p-4 bg-amber-500/10 border border-amber-500/30 rounded-xl text-amber-400 text-sm">
            <AlertCircle className="w-5 h-5 shrink-0" />
            <span>Checkout was cancelled. No charges were made.</span>
          </div>
        )}

        {error && (
          <div className="flex items-center gap-3 p-4 bg-rose-500/10 border border-rose-500/30 rounded-xl text-rose-400 text-sm">
            <AlertCircle className="w-5 h-5 shrink-0" />
            <span>{error}</span>
          </div>
        )}

        {/* Current Plan Overview Card */}
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 shadow-sm">
          <div>
            <div className="flex items-center gap-3 mb-1">
              <span className="text-xs uppercase tracking-wider font-bold text-[var(--red)] font-display">Current Plan</span>
              <span className="px-2.5 py-0.5 rounded-full text-xs font-bold bg-[var(--red-glow)] text-[var(--red-text)] border border-[var(--border-red)]">
                {currentTier}
              </span>
              <span className="text-xs text-[var(--text-muted)]">
                • Status: {sub?.status ?? "ACTIVE"}
              </span>
            </div>
            <h2 className="text-2xl font-bold font-display text-[var(--text-primary)]">
              {currentTier === "FREE" ? "Free Tier" : `${currentTier} Subscription`}
            </h2>
            <p className="text-xs text-[var(--text-secondary)] mt-1">
              Quota: {sub?.seatLimit === -1 ? "Unlimited" : sub?.seatLimit ?? 3} seats • {sub?.campaignLimit === -1 ? "Unlimited" : sub?.campaignLimit ?? 5} campaigns
              {sub?.currentPeriodEnd && ` • Renews ${new Date(sub.currentPeriodEnd).toLocaleDateString()}`}
            </p>
          </div>

          <div className="flex items-center gap-3">
            {sub?.stripeCustomerId && (
              <button
                onClick={handleOpenPortal}
                disabled={actionLoading === "portal"}
                className="inline-flex items-center gap-2 text-xs font-semibold px-4 py-2.5 rounded-xl bg-[var(--surface-2)] text-[var(--text-primary)] hover:bg-[var(--surface-3)] transition-colors border border-[var(--border)]"
              >
                <CreditCard className="w-4 h-4" />
                <span>{actionLoading === "portal" ? "Opening..." : "Manage Billing Portal"}</span>
                <ExternalLink className="w-3.5 h-3.5 text-[var(--text-muted)]" />
              </button>
            )}
          </div>
        </div>

        {/* Plans Grid */}
        <div>
          <h3 className="text-base font-bold font-display text-[var(--text-primary)] mb-4">Available Tiers</h3>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
            {tiers.map((t) => {
              const isCurrent = currentTier === t.id;
              const isUpgradeTarget = t.id === "STARTER" || t.id === "GROWTH";

              return (
                <div
                  key={t.id}
                  className={`rounded-2xl border p-5 flex flex-col justify-between transition-all ${
                    isCurrent
                      ? "bg-[var(--surface-2)] border-[var(--red)]/60 shadow-md ring-1 ring-[var(--red)]/20"
                      : "bg-[var(--surface)] border-[var(--border)]"
                  }`}
                >
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-bold text-base font-display text-[var(--text-primary)]">{t.name}</span>
                      {isCurrent && (
                        <span className="text-[10px] font-bold uppercase tracking-wider text-[var(--red)] bg-[var(--red-glow)] px-2 py-0.5 rounded-full border border-[var(--border-red)]">
                          Active
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)] min-h-[30px] leading-relaxed">{t.desc}</p>

                    <div className="my-5">
                      <span className="text-2xl sm:text-3xl font-extrabold font-display text-[var(--text-primary)]">{t.price}</span>
                      <span className="text-xs text-[var(--text-muted)] ml-1">{t.period}</span>
                    </div>

                    <ul className="space-y-2.5 text-xs text-[var(--text-secondary)] mb-6">
                      {t.features.map((f, i) => (
                        <li key={i} className="flex items-start gap-2">
                          <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                          <span>{f}</span>
                        </li>
                      ))}
                    </ul>
                  </div>

                  <div>
                    {isCurrent ? (
                      <div className="w-full py-2.5 text-xs font-semibold text-center text-[var(--text-muted)] bg-[var(--surface)] rounded-xl border border-[var(--border)]">
                        Current Plan
                      </div>
                    ) : isUpgradeTarget ? (
                      <button
                        onClick={() => handleUpgrade(t.id as "STARTER" | "GROWTH")}
                        disabled={actionLoading !== null}
                        className="w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-center transition-all bg-[var(--red)] text-white hover:bg-[var(--red-dim)] shadow-sm disabled:opacity-50"
                      >
                        {actionLoading === t.id ? "Redirecting..." : `Upgrade to ${t.name}`}
                      </button>
                    ) : t.id === "ENTERPRISE" ? (
                      <a
                        href="mailto:sales@scoutsend.io?subject=Enterprise%20Tier"
                        className="block w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-center bg-[var(--surface-2)] hover:bg-[var(--surface-3)] text-[var(--text-primary)] transition-colors"
                      >
                        Contact Sales
                      </a>
                    ) : (
                      <div className="w-full py-2.5 text-xs font-semibold text-center text-[var(--text-muted)] bg-[var(--surface)] rounded-xl border border-[var(--border)]">
                        Default
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function BillingPage() {
  return (
    <Suspense fallback={<div className="p-6 text-sm text-[var(--text-muted)]">Loading billing details...</div>}>
      <BillingContent />
    </Suspense>
  );
}
