import dns from "dns";
import net from "net";

/**
 * Run on the fleet host itself:  <start:probe> -- --check
 * Checks what actually decides whether SMTP probing works from this machine.
 */

const TARGETS = [
  { name: "Google", host: "gmail-smtp-in.l.google.com" },
  { name: "Microsoft", host: "outlook-com.olc.protection.outlook.com" },
  { name: "Yahoo", host: "mta5.am0.yahoodns.net" },
];

function connect25(host: string, timeoutMs = 8000): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port: 25 });
    const done = (ok: boolean, detail: string) => {
      socket.destroy();
      resolve({ ok, detail });
    };
    socket.setTimeout(timeoutMs, () => done(false, "timed out (port 25 is probably blocked outbound)"));
    socket.once("error", (e: NodeJS.ErrnoException) => done(false, e.code ?? e.message));
    socket.once("data", (buf) => done(/^220/.test(buf.toString()), (buf.toString().split("\n")[0] ?? "").trim().slice(0, 80)));
  });
}

async function zenLookup(ip: string): Promise<string> {
  const rev = ip.split(".").reverse().join(".");
  try {
    const answers = await dns.promises.resolve4(`${rev}.zen.spamhaus.org`);
    if (answers.some((a) => a.startsWith("127.255.255."))) {
      return "inconclusive: Spamhaus refused this DNS resolver (public resolvers are blocked). Check the IP at check.spamhaus.org";
    }
    return `LISTED (${answers.join(", ")})`;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOTFOUND" || code === "ENODATA") {
      return "no listing returned (only trustworthy when this host uses its own resolver, not 8.8.8.8 / 1.1.1.1)";
    }
    return `lookup failed (${code ?? "error"})`;
  }
}

export async function runPreflight(ehloDomain: string): Promise<boolean> {
  let ok = true;
  const say = (pass: boolean | null, msg: string) => {
    if (pass === false) ok = false;
    // eslint-disable-next-line no-console
    console.log(`${pass === true ? "PASS" : pass === false ? "FAIL" : "NOTE"}  ${msg}`);
  };

  for (const t of TARGETS) {
    const r = await connect25(t.host);
    say(r.ok, `outbound port 25 to ${t.name} (${t.host}): ${r.detail}`);
  }

  let ips: string[] = [];
  try {
    ips = await dns.promises.resolve4(ehloDomain);
    say(ips.length > 0, `A record for ${ehloDomain}: ${ips.join(", ") || "none"}`);
  } catch {
    say(false, `A record for ${ehloDomain}: lookup failed`);
  }

  for (const ip of ips) {
    try {
      const ptrs = (await dns.promises.reverse(ip)).map((h) => h.replace(/\.$/, "").toLowerCase());
      say(ptrs.includes(ehloDomain.toLowerCase()), `PTR for ${ip}: ${ptrs.join(", ") || "none"} (must equal ${ehloDomain})`);
    } catch {
      say(false, `PTR for ${ip}: none (set reverse DNS at your VPS provider)`);
    }
    say(null, `Spamhaus ZEN for ${ip}: ${await zenLookup(ip)}`);
  }

  say(null, "This does not prove the IP's reputation. Microsoft's reply to a real probe (5.7.x) is the final word.");
  return ok;
}
