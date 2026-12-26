# WaveC backend

Single-household Cloudflare Worker: one Durable Object (SQLite) for
identity/pairing/sync/commands, one private R2 bucket for media.
No preset backend and no project server — each household deploys
into its own Cloudflare account (free tier).

## Configure

Setup as a whole is run from the repo root by
[`../AGENTS.md`](../AGENTS.md) — the one source of truth. In short:

- Do not hand-edit identity in `wrangler.toml`.
  `scripts/configure.sh --apply` (repo root) patches `name`,
  `bucket_name`, and `INSTANCE_NAME` (household display name shown
  at pairing) from the household parameters; after that the patched
  `wrangler.toml` is local-only and must not be committed.
  `TELEMETRY_ENABLED` defaults `"true"` (ingestion on the
  household's own backend only; set `"false"` to refuse it);
  `CORS_ALLOWED_ORIGINS` empty = no browser CORS.
- Deploy with `scripts/deploy-backend.sh --apply
  --i-own-this-backend` (repo root). It sets `MEDIA_SIGNING_SECRET`
  by default after the first deploy (generated, piped, never
  printed; `wrangler secret put` needs the Worker to exist first),
  and leaves an existing one alone on redeploy.
- Secrets (Cloudflare dashboard / `wrangler secret`, never in repo):
  `OWNER_BOOTSTRAP_SECRET` (32+ random chars, human-generated, in
  their password manager, pasted into the dashboard by the human —
  never through a script or env var) and `MEDIA_SIGNING_SECRET`
  (above; nobody needs to know it). `.dev.vars.example` is
  local-dev only. Health (`GET /v2/health`) reports
  `bootstrapConfigured` / `mediaSigningConfigured`;
  `scripts/verify.sh --expect-unclaimed|--expect-claimed` gates on
  them. Missing media secret = `media-signing-not-configured` 503s
  (recovery: AGENTS.md §7).
- Claim: open `/setup`, enter the bootstrap secret, pair the admin
  phone (bootstrap mints phone/admin only; no kind chooser). Family
  devices are then provisioned from that phone. Devices type the
  workers.dev host by default; a custom domain is optional
  (AGENTS.md Step 5).

## Household model — v1 vs later

Implemented (v1): profiles with roles
(owner/second-admin/member/kid/shared) and optional allowlist
restrictions (`{playlistIds, trackIds}`); approval binds device →
profile+role and token scopes derive server-side (kid/shared lose
admin/library/assistant/telemetry scopes); library listing and media
signing enforce allowlists; device list/revoke with last-admin
guard; audit log; printed recovery code (hashed, regenerable) plus
bootstrap reclaim; reverse pairing (6-digit comparison code, token
only via poll secret); short-handle discovery at
`/.well-known/wavec`; manual pairing-code fallback.

Later (not in v1, honestly): per-profile playlists/progress/favorites
(sync state is still household-shared), podcast allowlist enforcement,
shared-device profile picker + PIN, download/storage caps per
profile, cellular-download policy, QR-display + rendezvous
zero-typing provisioning, second-admin owner-transfer ceremony,
instance fingerprint pinning. See ../AGENTS.md for the setup
runbook and protocol-versioning rules.

## Security notes

Scoped revocable per-device tokens (hashes only at rest), one-time
10-minute pairing codes (50-bit, attempt-locked, rate-limited),
HMAC signed media URLs (12h, principal-bound, revocation-checked
within ~60s), media signing restricted to manifest-published keys,
exact-length capped uploads, streaming-capped JSON bodies, no CORS
by default, setup page CSP, telemetry ingestion on by default (own backend only,
`TELEMETRY_ENABLED="false"` refuses it).
Contract tests (32 steps, from the repo root):
`node apps/phone/scripts/test-backend.mjs` against a local
`wrangler dev` (telemetry ingestion defaults on).
