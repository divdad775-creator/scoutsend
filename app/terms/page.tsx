import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Terms of Service",
  description: "Terms and Conditions governing the use of the ScoutSend sales intelligence and outbound automation software.",
};

export default function TermsOfServicePage() {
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

      <main className="max-w-4xl mx-auto px-6 py-16 space-y-8">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-[var(--red)] mb-2 font-display">
            Legal Agreement
          </p>
          <h1 className="text-3xl sm:text-4xl font-extrabold font-display tracking-tight">
            Terms of Service
          </h1>
          <p className="text-xs text-[var(--text-muted)] mt-2">
            Last Updated: October 27, 2026 • Effective Date: January 1, 2026
          </p>
        </div>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">1. Agreement to Terms</h2>
          <p>
            By creating an account, accessing, or using the ScoutSend platform (&ldquo;Service&rdquo;), you agree to be bound by these Terms of Service (&ldquo;Terms&rdquo;) entered into with ScoutSend Inc. If you are entering into these Terms on behalf of an entity, you represent and warrant that you have full legal authority to bind that entity.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">2. Acceptable Use Policy & Anti-Spam Compliance</h2>
          <p>
            ScoutSend is engineered strictly for targeted, professional B2B outreach and outbound sales intelligence. You expressly agree not to:
          </p>
          <ul className="list-disc pl-6 space-y-2">
            <li>Send unsolicited commercial bulk email in violation of the US CAN-SPAM Act, Canadian CASL, European GDPR, or UK PECR.</li>
            <li>Send communications to consumers, minors, or personal-use addresses without express prior opt-in consent.</li>
            <li>Use deceptive subject lines, forged email headers, or misleading sender identities.</li>
            <li>Remove, tamper with, or conceal mandatory unsubscribe links or physical postal addresses in outgoing messages.</li>
            <li>Harass, threaten, or distribute defamatory, discriminatory, or unlawful materials.</li>
          </ul>
          <p>
            Violation of our Acceptable Use Policy triggers immediate mailbox quarantine, rate throttling, and potential account suspension without refund.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">3. Subscriptions, Payments & Cancellations</h2>
          <p>
            Paid subscriptions (Starter, Growth, Enterprise) are billed on a recurring monthly or annual basis via Stripe. Subscriptions renew automatically unless cancelled prior to the end of the current billing cycle through the ScoutSend Billing Settings portal. All fees are non-refundable except where required by applicable consumer law.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">4. AI Features & Generation Disclaimers</h2>
          <p>
            ScoutSend employs advanced large language models to assist with research summarization, prospect scoring, and message drafting. You retain ultimate editorial responsibility over all communications dispatched through your connected mailboxes. You must ensure all AI-generated representations concerning your products or services are accurate, truthful, and lawful.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">5. Limitation of Liability</h2>
          <p>
            To the maximum extent permitted by law, ScoutSend Inc. shall not be liable for any indirect, incidental, special, consequential, or punitive damages, or any loss of profits, revenue, data, or business opportunities arising from your use or inability to use the Service.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">6. Contact Information</h2>
          <p>
            Questions regarding these Terms of Service should be directed to:<br />
            ScoutSend Legal Team<br />
            Email: legal@scoutsend.io
          </p>
        </section>
      </main>
    </div>
  );
}
