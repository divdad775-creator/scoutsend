# Email probe fleet (self-hosted verification at ~100k/day)

The app never opens SMTP connections in queue mode. It enqueues a probe job; a small fleet of
hosts with clean, dedicated IPs does the SMTP and hands the answer back through the existing
`verify-retry` job.

```
app / workers ──enqueue──▶ email-probe-<egress>-<provider>  (BullMQ, one queue per egress IP x provider)
                                   │  limiter = per-IP rate limit for that provider
                                   ▼
                         probe-fleet (one process per egress host, no Prisma)
                           ├─ result cache  native-verify:v2:<email>   (Redis)
                           ├─ domain facts  probe:mx / probe:dom        (MX, catch-all, rejects-unknown)
                           ├─ circuit breaker per (egress, provider)    (pauses a provider when the IP is refused)
                           └─ on finish: add "verify-retry" to email-enrichment -> existing handler reads the cache
```

Why it holds up:
- A domain always maps to the same egress IP (rendezvous hashing), so greylisting retries come from the same IP.
- Each provider has its own queue and rate limit per IP, so a Microsoft block never slows Google or small domains.
- After one random-address control rejection, later addresses at that domain cost one probe, not two. Catch-all domains cost zero after the first.
- Greylisting / throttling re-queue with delay (max 40 re-queues). After the retries are used the answer is a final UNKNOWN, never a lead stuck in PENDING_VERIFICATION.

## 1. Prepare each fleet host (VPS with outbound port 25 open)

```
pnpm probe:check      # needs EMAIL_PROBE_EHLO_DOMAIN set; checks port 25, A/PTR match, Spamhaus
```
All PASS lines are required. The Spamhaus line is only meaningful if the host uses its own resolver.
Use a dedicated probe domain and IPs, never the domain you send campaigns from.

## 2. Fleet host environment

```
# Redis: the same variables the app already uses (the fleet imports the app's ../ioredis), pointing at the same Redis
EMAIL_PROBE_EGRESS_ID=probe-a       # unique per host: lowercase, digits, hyphens
EMAIL_PROBE_EHLO_DOMAIN=probe-a.example.net   # A record = this host's IP, PTR points back to it
EMAIL_PROBE_MAIL_FROM=check@example.net
# optional per-provider limits (jobs per minute per IP, parallel jobs); defaults are conservative starting points
# EMAIL_PROBE_LIMITS='{"google":{"max":20},"microsoft":{"max":12}}'
```
Run: `pnpm start:probe` (under pm2 / systemd, one process per host).

## 3. App environment (API + workers)

```
EMAIL_PROBE_ENABLED=true
EMAIL_PROBE_MODE=queue
EMAIL_PROBE_EGRESS_IDS=probe-a,probe-b       # every fleet host's EMAIL_PROBE_EGRESS_ID
```
The app hosts need no EHLO domain and no port 25.

## 4. Clear the backlog

```
pnpm probe:backfill --dry-run     # count leads in PENDING_VERIFICATION
pnpm probe:backfill               # queue them at low priority
```
Leads left "exhausted" by the old verifier are included. Only PENDING_VERIFICATION leads are covered;
leads previously saved as UNKNOWN by the MX-only fallback are not re-verified.

## Sizing

100k verifications/day is about 1.2/s on average. A job is 1 probe (known domain) or 2 probes (new domain).
Default limits per egress IP per minute: google 30, microsoft 20, yahoo 10, gateway 20, other 120.
Two to three egress IPs cover 100k/day with headroom, but the limits are starting values, not measurements:
watch for `rejected_by_policy` and `circuit_open` in the logs and lower a provider's `max` before the IP is listed.

## Operating notes

- Circuit breaker: 15+ probes in 5 minutes with 60%+ refused/failed opens the (egress, provider) pair for 30 minutes.
  Keys: `probe:cb:open:<egress>:<provider>` (delete the key to close it early).
- A fleet host that stops sending heartbeats is skipped for new jobs; its already-queued jobs wait for it.
- Rollback: unset `EMAIL_PROBE_MODE` (back to inline probing, needs port 25 on the app host) or `EMAIL_PROBE_ENABLED`.
- Accept-all gateways (Proofpoint, Mimecast) and catch-all domains never produce VALID; this is intentional.
