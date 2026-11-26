import Link from "next/link";
import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Privacy Policy",
  description: "ScoutSend Privacy Policy, GDPR compliance, data processing terms, and data protection practices.",
};

export default function PrivacyPolicyPage() {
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
            Legal & Compliance
          </p>
          <h1 className="text-3xl sm:text-4xl font-extrabold font-display tracking-tight">
            Privacy Policy
          </h1>
          <p className="text-xs text-[var(--text-muted)] mt-2">
            Last Updated: October 27, 2026 • Effective Date: January 1, 2026
          </p>
        </div>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">1. Introduction</h2>
          <p>
            ScoutSend Inc. (&ldquo;ScoutSend,&rdquo; &ldquo;we,&rdquo; &ldquo;our,&rdquo; or &ldquo;us&rdquo;) provides an AI-powered sales intelligence, lead qualification, and outbound communication platform. This Privacy Policy describes how we collect, process, store, and protect personal data when you visit our website, use our software-as-a-service application, or interact with our sales automation features.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">2. Roles under GDPR & CCPA</h2>
          <p>
            When customer organizations use ScoutSend to upload, discover, enrich, and contact prospective business leads, the customer acts as the <strong>Data Controller</strong>. ScoutSend processes prospective lead data strictly on the customer&rsquo;s behalf and instructions as a <strong>Data Processor</strong> under Article 28 of the General Data Protection Regulation (GDPR).
          </p>
          <p>
            For account holder information (such as your login credentials, team billing details, and platform telemetry), ScoutSend acts as a <strong>Data Controller</strong>.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">3. Information We Collect</h2>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong>Customer Account Data:</strong> Name, work email address, hashed passwords, billing address, organization name, and seat configurations.</li>
            <li><strong>Prospective B2B Contact Data:</strong> Publicly available business contact records (name, professional job title, employer, company domain, verified business email, and professional social profiles).</li>
            <li><strong>System & Telemetry Data:</strong> IP addresses, browser user-agents, authentication session tokens, mailbox deliverability statistics, open and reply events, and platform audit logs.</li>
            <li><strong>Connected Integrations:</strong> IMAP/SMTP credentials (stored exclusively in AES-256 encrypted vaults with hardware-isolated keys) and third-party CRM access tokens.</li>
          </ul>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">4. Legal Basis for Processing</h2>
          <p>We process personal data only when lawful under Article 6 of the GDPR:</p>
          <ul className="list-disc pl-6 space-y-2">
            <li><strong>Contractual Necessity:</strong> To provide the ScoutSend service, maintain campaigns, and authenticate users.</li>
            <li><strong>Legitimate Interests:</strong> To detect intent signals, protect mailbox deliverability reputations, prevent spam, and improve AI model personalization.</li>
            <li><strong>Consent & Opt-Out Compliance:</strong> Processing suppression lists and honoring RFC 8058 one-click and web-based unsubscriptions immediately.</li>
          </ul>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">5. Sub-Processors & Data Transfer</h2>
          <p>ScoutSend utilizes reputable third-party infrastructure and service providers:</p>
          <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 overflow-x-auto text-xs">
            <table className="w-full text-left">
              <thead>
                <tr className="border-b border-[var(--border)] text-[var(--text-muted)]">
                  <th className="pb-2">Sub-Processor</th>
                  <th className="pb-2">Purpose</th>
                  <th className="pb-2">Data Location</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--border)]">
                <tr>
                  <td className="py-2.5 font-semibold text-[var(--text-primary)]">Stripe, Inc.</td>
                  <td className="py-2.5">Billing & Payment Processing</td>
                  <td className="py-2.5">United States / Global</td>
                </tr>
                <tr>
                  <td className="py-2.5 font-semibold text-[var(--text-primary)]">Google Cloud Platform</td>
                  <td className="py-2.5">AI Inference & Database Infrastructure</td>
                  <td className="py-2.5">United States / EU</td>
                </tr>
                <tr>
                  <td className="py-2.5 font-semibold text-[var(--text-primary)]">Resend, Inc.</td>
                  <td className="py-2.5">Transactional Notification Delivery</td>
                  <td className="py-2.5">United States</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">6. Data Subject Rights & Opt-Out</h2>
          <p>
            Any individual whose business contact details are processed through ScoutSend has the right to access, rectify, restrict, or erase their information. Recipients may opt out at any time by clicking the unsubscribe link in any message or contacting our Data Protection Officer at <strong>privacy@scoutsend.io</strong>.
          </p>
        </section>

        <section className="space-y-4 text-sm text-[var(--text-secondary)] leading-relaxed">
          <h2 className="text-lg font-bold text-[var(--text-primary)] font-display">7. Contact & Corporate Identity</h2>
          <p>
            ScoutSend Inc.<br />
            548 Market St, Suite 34102<br />
            San Francisco, CA 94104<br />
            Email: privacy@scoutsend.io
          </p>
        </section>
      </main>
    </div>
  );
}
