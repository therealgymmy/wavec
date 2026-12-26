# Publishing WaveC to GitHub — prep checklist

Published Dec 26, 2026: repo
<https://github.com/therealgymmy/wavec> (public), showcase
<https://therealgymmy.github.io/wavec/> (GitHub Pages, `main` /
`/docs`), release v1.0.0. The checklist below is kept as the record
of how it was published.

## 1. Owner decisions (blocking)

- [ ] **Repo name and owner/org** (e.g. `wavec` under a personal
      account or an org). The showcase copy-paste prompt and README
      links are repo-relative, so no text changes are needed once
      chosen — but the Pages URL derives from this choice.
- [ ] **Visibility**: public (the agent-first distribution model
      assumes other people's agents can clone it) or private first.
- [ ] **Commit author identity** for the initial history. Current
      commits use a generic project identity; decide whether to keep
      it, rewrite to a personal identity, or squash to a single
      initial commit before first push. Rewriting after push is
      disruptive — decide before.
- [ ] **GitHub Pages**: enable after push — Settings → Pages →
      Build and deployment → Source: *Deploy from a branch* →
      Branch: `main`, folder: `/docs`. The showcase is a static
      `docs/index.html` with local assets; no build step, no
      trackers, no external fonts.
- [ ] **Screenshot / seed sign-off**: showcase images are simulator
      shots with seed/demo data. The real podcast show + episode
      title visible in `docs/assets/watch-podcasts.png` also live in
      the committed mock seed (`apps/watch/WatchApp/MockSeed.swift`,
      `AppState.swift`, and tests referencing the episode title) —
      swapping the screenshot alone does not remove them from the
      repo. Owner confirmed Dec 26, 2026: keep the seed podcast
      as-is, fine to publish. Showcase revised Dec 26, 2026 per owner
      review: shorter plain copy, phone + watch music/podcasts/now
      playing screenshots (fresh simulator captures, demo data),
      architecture diagram. Owner reviews preview before publish.
- [x] **Showcase render check** (Dec 26, 2026): `docs/index.html`
      rendered headless at desktop (1280px) and mobile (390px),
      full page inspected. Fixed: page now always dark (light-mode
      override washed it out and made links low-contrast), and
      repo-file links (`../AGENTS.md` etc., which 404 on GitHub
      Pages) rewrite to `github.com/<owner>/<repo>/blob/main/...`
      when served from `*.github.io`. No layout overflow found.
- [ ] Branch protection on `main` (require CI, require PR) — owner
      preference; CI already runs a secret/personal-data scan and
      refuses configured (household-identity) copies of
      `backend/wrangler.toml` / `apps/watch/project.yml`.
- [ ] No CI secrets are required: CI builds unsigned and deploys
      nothing. Do not add Cloudflare/Apple credentials to the repo.

## 2. Pre-push verification (agent runs, shows evidence)

- [ ] `git status` clean except intended files; the two
      configure-patched tracked files are in placeholder state
      (`name = "wavec-backend"`, `INSTANCE_NAME = "WaveC"`,
      `com.example.wavecwatch`, `YOUR_TEAM_ID`) — CI enforces this.
- [ ] Personal-identifier scrub over the whole tree (names, team
      IDs, LAN IPs, emails, addresses, personal hosts, pairing
      payloads): zero hits outside obviously-fake examples
      (`*.example.com`, `com.example.*`).
- [ ] Secret-shape scan (same patterns as CI) passes locally.
- [ ] `wavec.manifest.json` is valid JSON and matches `AGENTS.md`
      deploy order, human touchpoints, and script flags
      (`--json`, dry-run default, `--apply --i-own-this-backend`).
- [ ] License: Apache-2.0 `LICENSE` present; no third-party code
      without attribution; no media files in the repo.
- [ ] README has no placeholder badges/links; showcase link points
      at `docs/` until the Pages URL exists, then update to the
      published URL.
- [ ] Cold-agent test: a fresh agent with only the repo URL can
      follow `AGENTS.md` to a claimed local backend. Re-run after
      any runbook change.

## 3. Repo metadata (suggested)

- **Description**: "Self-hosted music and podcasts: iPhone app,
  standalone Apple Watch app, backend on your own Cloudflare
  account. One admin provisions; devices pair to the backend."
- **Topics**: `self-hosted`, `music-server`, `podcasts`, `watchos`,
  `ios`, `cloudflare-workers`, `family`, `ai-agent`, `expo`,
  `swiftui`. (Drop `family` if preferred.)
- **Homepage**: the GitHub Pages showcase URL once enabled.

## 4. Release notes draft — v1.0.0

> **WaveC 1.0.0 — first public release**
>
> A self-hosted music and podcast system for one household,
> designed to be set up by your AI agent: point it at this repo,
> it reads `AGENTS.md`, and you only do the four things an agent
> must not do for you (Cloudflare login, Apple signing
> confirmation, bootstrap secret, pairing approvals).
>
> - **Backend**: single-tenant Cloudflare Worker + Durable Object
>   + R2 in your own account. No preset/shared backend; free tier
>   is enough. Pairing, scoped revocable device tokens, signed
>   media URLs, podcast sync, remote commands.
> - **Phone app** (Expo/React Native): the admin surface — claim,
>   approve/revoke devices, profiles and roles (owner, second
>   admin, member, kid, shared), library, podcasts with offline
>   downloads.
> - **Watch app** (standalone SwiftUI watchOS): streams/downloads
>   with no phone present; reverse-pairs with admin approval;
>   kid allowlists enforced server-side.
> - **Privacy**: telemetry on by default but only to your own
>   backend, bounded allowlisted events, explicit off persists.
>   No end-to-end encryption in v1 — see `SECURITY.md`.
> - **Example**: an unsupported TV client in `examples/tv/`
>   showing how to build another surface.
>
> Prerequisites: Mac + Xcode, Apple developer account (paid
> recommended; free signing expires in 7 days), Cloudflare
> account, Node.js LTS. You supply your own media.
