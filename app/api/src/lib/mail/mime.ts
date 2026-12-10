import MailComposer from "nodemailer/lib/mail-composer";
import type { SendEmailParams } from "./types";

/**
 * Builds a standards-compliant RFC 5322 message (RFC 2047 header encoding,
 * quoted-printable bodies, CR/LF stripped from every header value) so that
 * scraped/AI-generated strings (company names, subjects) can never inject headers.
 */

const RESERVED_HEADERS = new Set([
  "from", "to", "cc", "bcc", "subject", "date", "mime-version",
  "content-type", "content-transfer-encoding", "message-id",
  "in-reply-to", "references",
]);

function oneLine(value: string): string {
  return value.replace(/[\r\n]+/g, " ").trim();
}

export function buildRawMime(params: SendEmailParams): Promise<Buffer> {
  const custom: Record<string, string> = {};
  let explicitMessageId: string | undefined;

  for (const [name, value] of Object.entries(params.headers ?? {})) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) continue;
    const lower = name.toLowerCase();
    if (lower === "message-id") {
      explicitMessageId = oneLine(value);
      continue;
    }
    if (RESERVED_HEADERS.has(lower)) continue;
    custom[name] = oneLine(value);
  }

  const mail = new MailComposer({
    from: oneLine(params.from),
    to: oneLine(params.to),
    subject: oneLine(params.subject),
    text: params.text,
    html: params.html,
    messageId: explicitMessageId ?? params.messageId ?? undefined,
    inReplyTo: params.inReplyTo ? oneLine(params.inReplyTo) : undefined,
    references: params.references ? oneLine(params.references) : undefined,
    headers: custom,
    textEncoding: "quoted-printable",
  });

  return new Promise<Buffer>((resolve, reject) => {
    mail.compile().build((err, message) => (err ? reject(err) : resolve(message)));
  });
}

