# WaveC — a family music server

**Dad sets up once. Kids' watches just work.**

WaveC is a self-hosted music and podcast system for one household.
One adult (the admin) deploys a small backend into their own
Cloudflare account, pairs their phone once, and then provisions
everyone else's devices from that phone: a partner's phone, a tablet,
and — the point of the whole thing — a kid's Apple Watch, with no
phone, no email, no account, and no password for the kid. The watch
streams and downloads over cellular or Wi-Fi, plays to AirPods or its
own speaker, and only ever sees the library the admin allows for that
child's profile. Lost watch? Revoke that one device from the admin
phone. Done.

Showcase page (screenshots, architecture, copy-paste agent prompt):
<https://therealgymmy.github.io/wavec/> (source:
[`docs/index.html`](docs/index.html), published via GitHub Pages
from the `docs/` folder).

## Point your agent here

This repo is written for an AI agent to set up on a human's behalf.
If you are a human: clone this repo (or just give your agent the
GitHub URL) and say **"set up WaveC for our family."** Your agent
should read [`AGENTS.md`](AGENTS.md) — the end-to-end runbook — and
[`wavec.manifest.json`](wavec.manifest.json), the machine-readable
version of the same plan. You will be asked to do only the things an
agent must not do for you:

1. Log in to Cloudflare (and enable 2FA).
2. Confirm your Apple developer team / signing identity in Xcode.
3. Generate the bootstrap secret in your password manager and paste
   it into Cloudflare (never into chat, never into this repo).
4. Tap **Approve** when each family device asks to pair.

Everything else — deploying the backend, configuring bundle IDs,
building the apps, verifying each step — is the agent's job, with
evidence at each gate.

## What's in the box

| Component | Path | What it is |
| --- | --- | --- |
| Backend | `backend/` | Single-tenant Cloudflare Worker + Durable Object + R2 bucket. Pairing, scoped device tokens, library/media serving with signed URLs, podcast sync, remote commands. Runs in **your** Cloudflare account; free tier is enough for a household. |
| Phone app | `apps/phone/` | Expo / React Native iOS app. The admin surface: claim the backend, approve/revoke devices, manage profiles, browse and play the library, podcasts with offline downloads. |
| Watch app | `apps/watch/` | Standalone SwiftUI watchOS app (not a phone companion). Streams/downloads music and podcasts with no phone present; pairs by reverse pairing approved on the admin phone. The Digital Crown controls system volume directly; optional Quiet mode plays at half system volume. |
| Shared protocol | `shared/` | Pairing payload and wire-protocol types shared by clients and backend. |
| TV example | `examples/tv/` | **Example extension, unsupported.** A reference TV client showing how to build another surface on the same backend. Not part of the supported core; no release, compatibility, or support promise. |

Core release = **phone + watch + backend**. There is **no preset
backend**: no shared server, no project account, no telemetry phone-
home. Every household deploys its own instance, and the apps contain
no embedded backend URL or secret — a device learns its backend only
during pairing. If you delete your Cloudflare deployment, WaveC is
gone; nobody else has your library or listening state.

## How it works, briefly

- **Claim once.** The deployed backend starts unclaimed and unusable.
  The admin sets a bootstrap secret (password manager + Cloudflare
  secret store), opens the backend's `/setup` page, and pairs the
  first phone, which becomes the admin device.
- **Provision the family.** Each other device reverse-pairs: it shows
  a short code, the admin phone shows an approval card, the admin
  picks whose device it is (profile + role) and taps Approve. The
  device receives its own scoped, revocable token. Kids need no
  account of any kind — "dad approved this watch" is the credential.
- **Your media, your instance.** Tracks and artwork live in your R2
  bucket; the backend serves them via short-lived signed URLs.
  Podcast progress syncs per profile. An optional assistant principal
  lets the admin's AI agent queue/play music and sync library files
  with a scoped, expiring token that cannot pair devices.
- **Restrictions are server-side.** A kid profile's allowlist is
  enforced by the backend when listing, searching, signing media
  URLs, and enqueueing downloads — not merely hidden in the UI.

## Honest prerequisites

- A **Mac with Xcode** to build/sign the iOS and watchOS apps.
- An **Apple developer account**. Paid ($99/year) is strongly
  recommended: free "personal team" signing expires after **7 days**,
  so apps stop launching weekly until rebuilt and reinstalled, and
  some capabilities (e.g. push, cellular watch features) are limited.
  WaveC does not work around Apple's rules here.
- A **Cloudflare account** (free tier suffices; R2 activation may
  require a payment method on file even at $0 usage — Cloudflare's
  rule). 2FA on Cloudflare and GitHub is part of the design: account
  compromise is root compromise. See [`SECURITY.md`](SECURITY.md).
- **Node.js** (current LTS) for the backend deploy and phone app.
- Media you have the right to use (below).

Full detail, deploy order, verification gates, and recovery:
[`AGENTS.md`](AGENTS.md). Human-readable setup summary:
[`SETUP.md`](SETUP.md).

## Your media, your responsibility

WaveC ships with **no music, no podcasts, and no ingestion service**.
You supply your own files (e.g. music you own or created, podcast
feeds you subscribe to) and upload them to your own backend. You are
responsible for having the rights to copy, store, and stream whatever
you put in your instance, and for complying with the terms of any
source you obtain media from. The project does not provide, endorse,
or facilitate obtaining copyrighted media you don't have rights to,
and a household instance is for your household — don't run a public
streaming service on it.

## Cost

Designed for $0/month beyond the Apple developer fee: single-household
use sits at a few percent of Cloudflare's free limits, media streams
from R2 with free egress, and playback keeps working locally even if
daily free caps pause sync. R2 bills past 10 GB-month — watch library
size. Nothing in this repo will enable a paid plan for you.

## Security posture

No embedded secrets, per-device scoped/revocable tokens hashed at
rest, one-time short-lived pairing codes, private media behind signed
URLs, telemetry on by default but only to your own backend
(toggle off in-app anytime; see `SECURITY.md`). No end-to-end encryption in v1: your
Cloudflare account (and Cloudflare) can read state and media — the
same trust class as any self-hosted service on someone else's cloud.
Read [`SECURITY.md`](SECURITY.md) before deploying; it's short and
honest about limits.

## License

Apache-2.0. See [`LICENSE`](LICENSE). Contributions:
[`CONTRIBUTING.md`](CONTRIBUTING.md).
