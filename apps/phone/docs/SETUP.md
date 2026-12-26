# WaveC setup — moved

Setup has **one source of truth**: [`../../../AGENTS.md`](../../../AGENTS.md)
at the repo root (human summary: [`../../../SETUP.md`](../../../SETUP.md)).
This file is kept only so old links land somewhere honest; it
intentionally contains no procedure of its own, because a second
copy is how setup instructions drift apart.

The short version of the order (details and gates in AGENTS.md §5):

1. `scripts/configure.sh --apply` — parameterize every component.
2. `scripts/deploy-backend.sh --apply --i-own-this-backend` —
   deploy to your own Cloudflare account (media-signing secret is
   set for you after deploy; bootstrap secret is yours to set in
   the dashboard).
3. Build/install the phone app with your Apple team — **before**
   claim, because the claim is redeemed in the app.
4. Claim at `https://<your-backend>/setup` (admin phone only; no
   kind chooser), pair via the app's **Local** pill → Backend sheet.
5. Upload your library via the assistant principal
   (`node apps/phone/scripts/sync-library.mjs <folder>` from the
   repo root) — a required setup step, not an afterthought.
6. Provision family devices/watch last; verify with
   `scripts/verify.sh --expect-unclaimed` before claim and
   `--expect-claimed` after.

Recovery (lost every admin phone), export/delete, and the
free-tier budget are covered in AGENTS.md §7–§10 and
[`../../../SECURITY.md`](../../../SECURITY.md). There is no
`setup-backend.mjs` anymore: the root `scripts/` are the only
supported deploy path, and the bootstrap secret must never pass
through a script or environment variable.
