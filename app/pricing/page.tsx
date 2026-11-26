"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Zap, Sparkles, Shield, Building2 } from "lucide-react";

export default function PricingPage() {
  const [annual, setAnnual] = useState(true);

  const plans = [
    {
      id: "free",
      name: "Free",
      tagline: "For founders exploring outbound sales",
      monthlyPrice: 0,
      annualPrice: 0,
      features: [
        "100 verified lead reveals / month",
        "Up to 3 active campaigns",
        "1 sender mailbox connection",
        "Gemini AI draft generation",
        "Automated domain warmup guard",
        "Community support",
      ],
      ctaText: "Start for free",
      ctaHref: "/auth/register",
      highlight: false,
    },
    {
      id: "starter",
      name: "Starter",
      tagline: "For early SDRs & growing agency outreach",
      monthlyPrice: 59,
      annualPrice: 49,
      features: [
        "1,000 verified lead reveals / month",
        "Up to 10 active campaigns",
        "5 sender mailbox connections",
        "Multi-source waterfall verification",
        "Buying signals radar & intent tracking",
        "Automated reply classification",
        "Standard email & chat support",
      ],
      ctaText: "Start Starter trial",
      ctaHref: "/auth/register?plan=starter",
      highlight: false,
    },
    {
      id: "growth",
      name: "Growth",
      tagline: "For scaling B2B teams closing pipeline",
      monthlyPrice: 179,
      annualPrice: 149,
      features: [
        "5,000 verified lead reveals / month",
        "Unlimited campaigns & workflows",
        "20 sender mailbox connections",
        "Full AI Copilot & objection handlers",
        "Autonomous domain health throttling",
        "HubSpot & Salesforce bidirectional sync",
        "Priority 24/7 dedicated support",
      ],
      ctaText: "Get Growth",
      ctaHref: "/auth/register?plan=growth",
      highlight: true,
      badge: "Most Popular",
    },
    {
      id: "enterprise",
      name: "Enterprise",
      tagline: "For high-volume sales organizations",
      monthlyPrice: null,
      annualPrice: null,
      features: [
        "Custom reveal & enrichment quotas",
        "Unlimited sender mailboxes & domains",
        "Dedicated IP address pools & warmup",
        "Custom AI fine-tuning for your ICP",
        "Enterprise SSO (SAML/Okta) & RBAC",
        "Custom SLA & dedicated account manager",
      ],
      ctaText: "Talk to Sales",
      ctaHref: "mailto:sales@scoutsend.io?subject=Enterprise%20Inquiry",
      highlight: false,
    },
  ];

  return (
    <div className="min-h-screen bg-[var(--background)] text-[var(--text-primary)]">
      <header className="border-b border-[var(--border)] py-4 px-6 max-w-7xl mx-auto flex items-center justify-between">
        <Link href="/" className="flex items-center gap-2">
          <div className="w-7 h-7 rounded-lg bg-[var(--red)] flex items-center justify-center">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none">
              <circle cx="12" cy="12" r="10" stroke="#fff" strokeWidth="1.5" />
              <circle cx="12" cy="12" r="5" stroke="#fff" strokeWidth="1.5" />
              <circle cx="12" cy="12" r="1.5" fill="#fff" />
            </svg>
          </div>
          <span className="font-display font-bold text-base">
            Scout<span className="text-[var(--red)]">Send</span>
          </span>
        </Link>
        <div className="flex items-center gap-4">
          <Link href="/auth/login" className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)]">
            Sign In
          </Link>
          <Link
            href="/auth/register"
            className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-[var(--red)] text-white hover:bg-[var(--red-dim)] transition-colors"
          >
            Get Started
          </Link>
        </div>
      </header>

      <main className="max-w-7xl mx-auto px-6 py-20 space-y-16">
        <div className="text-center max-w-2xl mx-auto space-y-4">
          <p className="text-xs font-bold uppercase tracking-widest text-[var(--red)] font-display">
            Transparent Pricing
          </p>
          <h1 className="text-3xl sm:text-5xl font-extrabold font-display tracking-tight">
            Predictable plans for high-converting outreach
          </h1>
          <p className="text-sm sm:text-base text-[var(--text-secondary)] leading-relaxed">
            Every plan includes our waterfall email reveal, signal detection radar, and deliverability protection shield.
          </p>

          <div className="pt-6 flex items-center justify-center gap-3">
            <span className={`text-xs font-semibold ${!annual ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"}`}>
              Monthly
            </span>
            <button
              type="button"
              role="switch"
              aria-checked={annual}
              onClick={() => setAnnual(!annual)}
              aria-label="Annual billing"
              className="w-12 h-6 rounded-full bg-[var(--surface-2)] border border-[var(--border)] p-0.5 relative transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--red)]"
            >
              <div
                className={`w-5 h-5 rounded-full bg-[var(--red)] transition-transform duration-200 ${
                  annual ? "translate-x-6" : "translate-x-0"
                }`}
              />
            </button>
            <span className={`text-xs font-semibold flex items-center gap-1.5 ${annual ? "text-[var(--text-primary)]" : "text-[var(--text-muted)]"}`}>
              Annual <span className="text-[10px] text-emerald-500 bg-emerald-500/10 px-1.5 py-0.5 rounded-full font-bold">Save 20%</span>
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-6">
          {plans.map((p) => {
            const price = p.monthlyPrice === null ? "Custom" : annual ? `$${p.annualPrice}` : `$${p.monthlyPrice}`;
            const sub = p.monthlyPrice === null ? "Tailored to your scale" : annual ? "per month, billed annually" : "per month, billed monthly";

            return (
              <div
                key={p.id}
                className={`rounded-2xl border p-6 flex flex-col justify-between transition-all duration-200 relative ${
                  p.highlight
                    ? "bg-[var(--surface)] border-[var(--border-red)] shadow-xl ring-1 ring-[var(--red)]/30"
                    : "bg-[var(--surface)] border-[var(--border)] hover:border-[var(--border)]/80"
                }`}
              >
                {p.badge && (
                  <div className="absolute -top-3 left-1/2 -translate-x-1/2 bg-[var(--red)] text-white text-[10px] font-bold px-3 py-0.5 rounded-full tracking-wider uppercase">
                    {p.badge}
                  </div>
                )}

                <div>
                  <h2 className="text-lg font-bold font-display">{p.name}</h2>
                  <p className="text-xs text-[var(--text-muted)] mt-1 min-h-[32px]">{p.tagline}</p>

                  <div className="my-6">
                    <span className="text-3xl sm:text-4xl font-extrabold font-display">{price}</span>
                    <p className="text-[11px] text-[var(--text-muted)] mt-1">{sub}</p>
                  </div>

                  <ul className="space-y-3 text-xs text-[var(--text-secondary)] mb-8">
                    {p.features.map((f, i) => (
                      <li key={i} className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-500 shrink-0 mt-0.5" />
                        <span>{f}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Link
                  href={p.ctaHref}
                  className={`w-full py-2.5 px-4 rounded-xl text-xs font-semibold text-center transition-all ${
                    p.highlight
                      ? "bg-[var(--red)] text-white hover:bg-[var(--red-dim)] shadow-md shadow-[var(--red)]/20"
                      : "bg-[var(--surface-2)] text-[var(--text-primary)] hover:bg-[var(--surface-3)]"
                  }`}
                >
                  {p.ctaText}
                </Link>
              </div>
            );
          })}
        </div>

        <div className="max-w-3xl mx-auto pt-12 space-y-8 border-t border-[var(--border)]">
          <h2 className="text-2xl font-bold font-display text-center">Frequently Asked Questions</h2>
          <div className="space-y-4">
            <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
              <h3 className="text-sm font-bold text-[var(--text-primary)]">Can I change or cancel my plan at any time?</h3>
              <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                Yes. You can upgrade, downgrade, or cancel your subscription whenever you like directly from your Billing Settings portal. Changes take effect on the next billing date.
              </p>
            </div>
            <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
              <h3 className="text-sm font-bold text-[var(--text-primary)]">How does the email reveal waterfall work?</h3>
              <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                We cascade across local database caches, verified search indexes, syntax modeling, and live MX/SMTP ping verification to guarantee that revealed emails have &gt;97% deliverability before you ever send a message.
              </p>
            </div>
            <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
              <h3 className="text-sm font-bold text-[var(--text-primary)]">Do you protect our sender reputation?</h3>
              <p className="text-xs text-[var(--text-secondary)] mt-1.5 leading-relaxed">
                Yes. ScoutSend has automated deliverability guards built in: ramp schedules for new domains, automatic pause on high bounce rates, and strict DNS verification (SPF, DKIM, DMARC).
              </p>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
