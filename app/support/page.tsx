import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Support & Help Center",
  description: "Get help with ScoutSend campaigns, mailbox warmup, DNS records, or contact our dedicated support team.",
};

export default function SupportPage() {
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
        <Link href="/" className="text-xs text-[var(--text-secondary)] hover:text-[var(--text-primary)] transition-colors">
          ← Back to Home
        </Link>
      </header>

      <main className="max-w-4xl mx-auto px-6 py-20 space-y-12">
        <div className="space-y-4 text-center max-w-xl mx-auto">
          <p className="text-xs font-bold uppercase tracking-wider text-[var(--red)] font-display">
            Support Center
          </p>
          <h1 className="text-3xl sm:text-5xl font-extrabold font-display tracking-tight">
            How can we help?
          </h1>
          <p className="text-sm text-[var(--text-secondary)] leading-relaxed">
            Have questions about mailbox DNS configuration, billing, or deliverability? We&rsquo;re here to assist.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 space-y-3">
            <h2 className="text-base font-bold font-display">Email Support</h2>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              Our engineering and deliverability specialists respond to all tickets within 24 hours (or under 2 hours for Growth & Enterprise plans).
            </p>
            <a
              href="mailto:support@scoutsend.io"
              className="inline-block mt-2 text-xs font-semibold px-4 py-2 rounded-lg bg-[var(--red)] text-white hover:bg-[var(--red-dim)] transition-colors"
            >
              support@scoutsend.io
            </a>
          </div>

          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 space-y-3">
            <h2 className="text-base font-bold font-display">Sales & Enterprise Solutions</h2>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              Looking for custom volume tiers, dedicated deliverability consulting, or custom integrations?
            </p>
            <a
              href="mailto:sales@scoutsend.io"
              className="inline-block mt-2 text-xs font-semibold px-4 py-2 rounded-lg bg-[var(--surface-2)] hover:bg-[var(--surface-3)] transition-colors"
            >
              sales@scoutsend.io
            </a>
          </div>
        </div>

        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-8 space-y-4">
          <h2 className="text-lg font-bold font-display">Quick Guides</h2>
          <div className="divide-y divide-[var(--border)] text-xs text-[var(--text-secondary)]">
            <div className="py-3 flex items-center justify-between">
              <span>Configuring SPF, DKIM, and DMARC for Sender Domains</span>
              <Link href="/dashboard/domains" className="text-[var(--red-text)] hover:underline">View Domains →</Link>
            </div>
            <div className="py-3 flex items-center justify-between">
              <span>Understanding Automated Warmup Ramp Schedules</span>
              <Link href="/dashboard/mailboxes" className="text-[var(--red-text)] hover:underline">View Mailboxes →</Link>
            </div>
            <div className="py-3 flex items-center justify-between">
              <span>Managing Organization Members & Roles</span>
              <Link href="/dashboard/settings/users" className="text-[var(--red-text)] hover:underline">Manage Team →</Link>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
