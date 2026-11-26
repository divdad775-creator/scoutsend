import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "About Us",
  description: "Learn about ScoutSend and our mission to make B2B sales outreach authentic, signal-driven, and hyper-relevant.",
};

export default function AboutPage() {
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
        <div className="space-y-4">
          <p className="text-xs font-bold uppercase tracking-wider text-[var(--red)] font-display">
            Our Mission
          </p>
          <h1 className="text-3xl sm:text-5xl font-extrabold font-display tracking-tight">
            Replacing spam with real-time buying signals
          </h1>
          <p className="text-base text-[var(--text-secondary)] leading-relaxed">
            The era of bulk cold emailing and generic mail-merge templates is over. Inboxes are crowded, spam filters are ruthless, and buyers only respond when outreach is genuinely timely and relevant to their immediate problems.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-6">
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 space-y-3">
            <h2 className="text-base font-bold font-display">Autonomous Signal Detection</h2>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              We monitor millions of web changes, funding rounds, hiring surges, and technology adoptions in real time so your sales team reaches decision makers at the exact moment intent peaks.
            </p>
          </div>
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-6 space-y-3">
            <h2 className="text-base font-bold font-display">Protecting Deliverability First</h2>
            <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
              We treat domain reputation as sacred. Every email revealed passes DNS, MX, and SMTP ping checks, and every mailbox runs on automated ramp policies to guarantee inbox placement.
            </p>
          </div>
        </div>

        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl p-8 space-y-4">
          <h2 className="text-xl font-bold font-display">Headquarters</h2>
          <p className="text-xs text-[var(--text-secondary)] leading-relaxed">
            ScoutSend Inc.<br />
            548 Market St, Suite 34102<br />
            San Francisco, CA 94104<br />
            Contact: team@scoutsend.io
          </p>
        </div>
      </main>
    </div>
  );
}
