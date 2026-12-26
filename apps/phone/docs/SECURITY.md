# Security model

WaveC is designed to be open-sourced: anyone can download the
app and read this repo, and neither yields a credential. Each owner
runs a single-tenant backend in their own Cloudflare account.

## What protects what

- **No embedded secret.** The app bundle contains no backend URL secret
  and no shared app secret. It learns a backend URL and receives a
  per-device token only during pairing.
- **Bootstrap secret** (`OWNER_BOOTSTRAP_SECRET`): set by the owner in
  Cloudflare + their password manager. It claims an unclaimed backend
  (mints the first pairing code) and is then inert unless the owner
  temporarily enables `ALLOW_BOOTSTRAP_RECLAIM` for recovery. It is
  compared via digests, rate-limited, and never enters the app or repo.
- **Pairing codes**: 50-bit, 10-minute expiry, one-time, attempt-counted
  and IP-rate-limited, stored as peppered hashes. The app shows the
  backend origin for confirmation before redeeming. Codes travel in
  POST bodies, never URLs.
- **Per-principal tokens** (`snd1.<id>.<256-bit secret>`): phone, watch,
  and assistant each get their own scoped, revocable token. The server
  stores SHA-256 hashes only; plaintext is shown exactly once at
  redeem. Phone tokens live in the iOS Keychain
  (`AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` — background wake can read
  after first unlock, backups don't migrate it). Assistant tokens
  expire after 90 days. Revocation is immediate and closes live
  websockets. Identity always comes from the token record — there is
  no client-selected `?device=` routing to spoof.
- **Scopes**: phone = device/media/commands-receive + admin pair/revoke
  (it is the owner's admin surface). Assistant = command/state/
  library-write; it cannot pair or revoke devices or read token
  records. Watch = device/media only.
- **Private media**: R2 has no public access. The app receives
  HMAC-signed URLs bound to principal + path + expiry (12h) for
  streaming/artwork; uploads require the assistant's `library:write`
  scope with type/size caps. Signed URLs are bearer secrets until
  expiry — the app never persists them (restored queues re-sign).
- **Commands**: allowlisted types, size caps, 10-minute expiry,
  at-least-once delivery with client dedupe + ack. A compromised or
  prompt-injected assistant can play/pause/queue music and sync library
  files — annoying, bounded, auditable, revocable. It cannot pair new
  devices or exfiltrate tokens.
- **Hardening**: auth on every non-health route, no wildcard CORS,
  strict JSON/size limits, constant-time secret/digest comparison,
  persisted rate limits on claim/redeem/auth-failure paths, audit log
  (pair/revoke/command/claim, capped), export + delete-all endpoints,
  CSP on the setup page, no secrets in logs (push tokens and signed
  URLs are never echoed).

## Threat table

| Attacker | Result |
| --- | --- |
| Finds the Worker URL | Health/version only; 401 elsewhere; claim/redeem rate-limited |
| Downloads the public app/repo | No credential to extract |
| Steals one phone token | That device only; revoke it; cannot command other devices |
| Compromised assistant | Scoped, expiring token; command allowlist; no device management |
| Malicious pairing payload | Origin confirmation, short-lived one-use code, strict parsing |
| GitHub or Cloudflare account compromise | **Root**: deploy code / read state+media. 2FA + scoped API tokens are the mitigation |
| Cloudflare itself | **Sees plaintext state/media/metadata.** No E2E encryption in v1 |

## Honest limits

- **No end-to-end encryption.** Listening state and library media are
  readable by the owner's Cloudflare account (and Cloudflare). That is
  the same trust class as CloudKit without Advanced Data Protection,
  except the account is the owner's own. Don't store finance/health
  data here. Client-side encryption would break assistant access and
  merge/key-recovery UX; deferred deliberately.
- **Push is the open-source exception.** APNs needs a private key tied
  to the app team/bundle ID, held by Expo. Self-hosters using the
  official app depend on the official Expo project for push wake;
  forks use their own bundle/team/key. Playback, sync, and commands
  over websocket/polling never depend on push. iOS also throttles
  silent push (~2–3/hour, never to a force-quit app) — wake is a
  best-effort optimization, one tap always works.
- **App Attest / Sign in with Apple** are not used: pairing is the
  authorization step, and attestation would break forks/simulator.
  Optional hardening later; see the design report.
- **Telemetry**: app-health events are allowlisted ids/coarse state
  only (no search text, titles, tokens, signed URLs, precise
  location), re-sanitized server-side, retained 30 days / 20,000 rows
  in the account Durable Object, and readable only with
  `assistant:state`. They are plaintext to Cloudflare like all state
  here, and reveal listening patterns (track/episode ids + times) to
  anyone holding the assistant token or the Cloudflare account.
- **Tombstone retention**: unsubscribe/un-play tombstones are kept
  indefinitely in v1 (small). A future sync-epoch bump can prune them
  after all devices ack past them.

## Reporting

Until a public repo exists, report issues to the owner directly. Never
include tokens, pairing codes, bootstrap secrets, or signed URLs in a
report — rotate/revoke first, then describe.
