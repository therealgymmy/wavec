# Assistant API

An assistant (e.g. the owner's AI agent) pairs as its own principal
with scopes `assistant:command`, `assistant:state`, `library:write`,
`media:read` and a 90-day token. It cannot pair/revoke devices.

Pairing: the owner creates an assistant pairing payload in the app's
Backend sheet (tap the Local/connected pill -> Pair another device ->
Assistant -> Create Assistant pairing code). The backend `/setup`
page cannot mint assistant payloads: it claims the admin phone only
(there is no kind chooser), before or after first claim. This
pairing is a required setup step when a library is uploaded
(AGENTS.md Step 4): `library:write` is how tracks/artwork/manifest
reach the backend. All script paths below run from the repo root.
Devices that cannot type (WaveC Watch) use reverse pairing instead:
the device creates a request and shows a 6-digit code, the owner
compares it in the phone app (Backend sheet → Pair another device) and
taps Approve, and the device polls with its poll secret to claim its
token exactly once. Knowing the 6-digit code alone yields nothing,
and only watch/web/tv kinds can reverse-pair — an approval can never
mint a phone/assistant/admin token.
Redeem once, store the token in your secret store (never in a repo,
chat log, or memory file):

```sh
node apps/phone/scripts/assistant.mjs pair '<payload-json>'   # stores ~/.config/wavec/assistant.json (0600)
node apps/phone/scripts/assistant.mjs state                    # player state + socket/push presence
node apps/phone/scripts/assistant.mjs command pause
node apps/phone/scripts/assistant.mjs command seek '{"seconds": 42}'
node apps/phone/scripts/assistant.mjs command set_queue '{"tracks":[...],"startIndex":0,"autoplay":true}'
node apps/phone/scripts/assistant.mjs command podcast_play --wait 15   # resume most recent podcast
node apps/phone/scripts/assistant.mjs command podcast_play '{"showTitle":"Hard Fork"}' --wait 15
node apps/phone/scripts/assistant.mjs push-wake visible        # tap-to-resume fallback
node apps/phone/scripts/assistant.mjs telemetry summary        # app-health event summary
node apps/phone/scripts/assistant.mjs telemetry events --since 2026-12-21T00:00:00Z --limit 200
node apps/phone/scripts/sync-library.mjs ~/Music/inbox         # upload tracks/artwork + manifest
```

Environment overrides: `WAVEC_BACKEND`, `WAVEC_ASSISTANT_TOKEN`.

## Endpoints (Bearer token auth)

| Route | Scope | Notes |
| --- | --- | --- |
| `GET /v2/health` | — | version, claimed, configured flags |
| `POST /v2/pair/redeem` | — | `{code, name}` → token once |
| `POST /v2/pair/request` | — | reverse pairing: device asks `{deviceName, deviceType}` (watch/web/tv only) → `{requestId, userCode, pollSecret, expiresAt}`; userCode is a comparison check, not a credential |
| `POST /v2/pair/poll` | — | `{requestId, pollSecret}` → pending/denied/expired, or approved + token exactly once |
| `POST /v2/pair/cancel` | — | `{requestId, pollSecret}` → cancel own pending request |
| `GET /v2/pair/requests` | admin:pair | pending reverse-pairing requests (phone approval card; assistant token cannot call this) |
| `POST /v2/pair/approve` / `deny` | admin:pair | `{requestId}` or `{userCode}` → decide once; phone only |
| `POST /v2/commands` | assistant:command | `{command, targetPrincipalId?, idempotencyKey?}`; allowlisted types; start commands also fire a silent push (below) |
| `GET /v2/commands/:seq/status` | assistant:state | full delivery/push/receipt/ack diagnostics for one command |
| `GET /v2/player-state` | assistant:state | latest phone state + per-device diagnostics (`devices[]`, below) |
| `POST /v2/push-wake` | assistant:command | `{mode: silent\|visible, commandType?: resume\|play, targetPrincipalId?, idempotencyKey?}`; creates a real resume/play command |
| `GET/PUT /v2/sync/podcasts` | assistant:state | versioned doc; server merges, returns merged |
| `GET /v2/library` | media:read | manifest (tracks + playlists) with signed stream/artwork URLs |
| `PUT /v2/media/tracks/<name>.mp3` | library:write | ≤100 MB; artwork ≤10 MB under `artwork/` |
| `PUT /v2/library/manifest` | library:write | `{tracks:[{id,title,artist,key,artworkKey?,durationSec?,sourceId?,sourceUrl?,publishedAt?}], playlists?}` |
| `DELETE /v2/media/<key>` | library:write | |
| `GET /v2/telemetry/events?since=&limit=` | assistant:state | schema-v1 app-health events, oldest first; `since` ISO/epoch-ms, `limit` ≤1000, optional `type`/`severity`; returns `nextSince` cursor |
| `GET /v2/telemetry/summary` | assistant:state | totals, sessions, by-type (7d), by-severity (24h), recent warnings/errors |

Phone-scoped routes the app uses (not callable with an assistant
token): `GET /v2/commands?since=` (polling), `GET
/v2/commands/pending?seq=&source=silent|response` (push-wake fetch),
`POST /v2/commands/:seq/ack`, `POST /v2/player-state`, `POST
/v2/push-token`, `GET /v2/ws`, `POST /v2/telemetry/batch`
(`telemetry:write`; derived from `device:write` for phone/watch
principals paired before telemetry existed, so no re-pairing).

## Telemetry (Phase 1)

Telemetry is on by default (phone/watch and backend ingestion)
because events go only to the household's own backend, never a
third party; an explicit in-app toggle-off persists, and
`TELEMETRY_ENABLED="false"` on the Worker refuses ingestion.
The app queues structured, allowlisted health events on device
(bounded: 500 events / 256 KB, oldest debug dropped first) and
batch-uploads them opportunistically (launch, foreground, interval,
error, 20 queued) with backoff — never blocking playback. WaveC Web
forwards its batches server-side through the same endpoint with
`app: "wavec-web"` and its paired phone-kind token; WaveC TV posts
`app: "wavec-tv"` and the standalone WaveC Watch app posts
`app: "wavec-watch"` (platform `watchos`, deviceClass `watch`) with
their paired device tokens. The backend stores the validated app per
event and the assistant export carries it, so surfaces are
distinguishable in one stream. Schema v1:
`{schemaVersion: 1, app: "wavec-ios" | "wavec-web" | "wavec-tv" |
"wavec-watch", sentAt, events: [{eventId,
sessionId, seq, ts, type, severity, screen?, action?, outcome?,
durationMs?, props?}]}`. Props are flat scalars from an allowlist
(ids and coarse playback state; version identity on `session.start`);
the backend re-validates and re-sanitizes every event, dedupes by
`eventId`, rate-limits per principal, and retains 30 days / 20,000
rows max. No search text, titles, tokens, signed URLs, or precise
location ever leave the phone. Simulator events carry
`environment: "simulator"` under the simulator's own principal.
Event types cover session/foreground/background, screen views,
transport intent vs actual playback state, track change/ended/
buffering/stall, 30s playback + podcast heartbeats, queue/playlist/
search actions (counts only), remote command receipt/execution/ack,
push wake, downloads, podcast sync/progress/speed/played, API
failures/latency, slow press/long task, and JS errors. Watch download
sync reports `music.download` started/observed/succeeded/failed with
counts/bytes only (`downloadedCount`, `totalCount`, `bytesDownloaded`,
`totalBytes`, `percent`, `activeCount`, `queuedCount`, `errorCode`) —
never titles or URLs.

Command types: `play`, `pause`, `resume`, `next`, `previous`, `seek`
(`seconds`), `set_queue` (`tracks`, `startIndex`, `autoplay`),
`download_all`, `download_track` (`trackId`), `shuffle` (`enabled`),
`show_podcasts` (`screen`), `podcast_download` (`showTitle`),
`podcast_play` (optional `showTitle` / `episodeId`).

`podcast_play` starts a podcast hands-free, symmetric with music
`play`: no fields resumes the most recent episode (current, else
last-played, at its saved position; near-finished episodes restart),
`showTitle` plays that show's latest episode (exact title match wins,
unique substring match accepted, ambiguous/unknown acks `error` with
`ambiguous-show` / `show-not-found` — never a guess), and `episodeId`
plays that episode if known on-device. Music pauses when the podcast
starts and vice versa. The ack's `trackId` carries the episode id.

Targeting: without `targetPrincipalId`, commands go to every paired
phone. **Always target explicitly when a simulator is paired** — get
principal IDs from the owner (Backend sheet paired-principals list) — so test commands
never reach the owner's phone.

## Remote start (Phase 1)

**Start commands** are `play`, `resume`, `podcast_play`, and
`set_queue` with `autoplay: true`. A `set_queue` without autoplay only queues; it never
wakes the phone or produces a notification. Non-start commands expire
after 10 minutes and are delivered by websocket/polling only.

A start command is delivered three ways, deduped by `commandId` on the
phone:

1. **Websocket frame** `{kind: "command", seq, commandId, issuedAt,
   expiresAt, fallbackExpiresAt, escalationAt, command}` if a socket
   is connected. A hibernating socket alone does not prove the app's
   JS is running, so this is never the only path.
2. **Silent push wake** (content-available, normal priority, 120s TTL,
   collapse ID = `commandId`) carrying `seq`/`commandId`/`issuedAt`/
   `expiresAt`/`targetPrincipalId`/`commandType` in its data. The app
   wakes, fetches `GET /v2/commands/pending?seq=…&source=silent`, and
   executes. The silent window is **120 seconds from issue**: after
   that the command is stale and will not autoplay on a later launch.
3. **Visible Play fallback**: if no `playing`/`paused` ack arrives
   within **12 seconds** (or the app acks `error`), the backend sends
   one visible "Tap Play to start music" notification (high priority,
   Play category, 10-minute TTL, same collapse ID). Tapping Play
   fetches `pending?source=response`, valid until the **10-minute
   fallback expiry**. The fallback is sent at most once per command
   (bounded retries only if the send itself fails).

Silent pushes are budgeted to protect the APNs background allowance:
they coalesce within 15 seconds, cap at 3 per hour per phone, and are
skipped when a delivered socket plus a state report fresher than 20s
proves the app is alive. A throttled/coalesced start command still
escalates to the visible fallback on schedule. A newer start command —
or a `pause`, or a non-autoplay `set_queue` — **supersedes** older
unacked start commands for that phone, so their escalation can never
fire over the newer intent.

### Idempotency

Pass `idempotencyKey` in the body (or `id` inside the command):
1–64 chars of letters/digits/`. _ : -`. It becomes the `commandId`.
Repeating the same key for the same target returns the existing
command (`duplicate: true`, same `seq`/`commandId`) with **no** new
socket frame or push. Always send a fresh key per user intent; reuse
the same key when retrying a request whose outcome you didn't see.

### Command response and status

`POST /v2/commands` and `POST /v2/push-wake` return
`{ok, seq, seqs, deliveredToSockets, duplicate, commands[], pushWake[]}`.
Each `commands[]` entry is per-target: `seq`, `commandId`,
`targetPrincipalId`, `type`, `status`, `deliveryStatus`
(`queued` | `socket-delivered` | `push-sent` | `throttled` | …),
`issuedAt`/`expiresAt`/`fallbackExpiresAt`/`escalationAt` (epoch ms),
socket/fetch timestamps, and nested `push` / `visiblePush` / `ack`
objects (status, ticket ID, receipt status/error, ack
result/detail/track/currentTime). `pushWake[]` keeps the older shape
(`attempted`, `ok`, `mode`, `wakeId`, `error`) plus `status`/`reason`/
`throttled`/`ticketId`. For push-wake, `ok: true` means the command
was accepted/queued — check `pushWake` for the push outcome itself.

Command `status` lifecycle: `queued` → `socket-delivered` →
`push-sent` → `fetched` → `acked-playing` | `acked-paused` |
`acked-executed` | `acked-error`; `fallback-sent` when the visible
notification goes out; terminal `superseded` / `expired`. An `error`
ack may be upgraded by a later successful retry; a `playing` ack is
never downgraded. A bare ack with no body means `executed`, never
`playing`.

**Wait semantics for assistants:** after issuing a start command, poll
`GET /v2/commands/:seq/status` (or `GET /v2/player-state` and read
`devices[].lastCommand`) until `status` is `acked-playing` (music is
audible — the only success proof), `acked-paused`/`superseded` (a
newer intent won), or `fallback-sent` (the user has a Play
notification to tap; report that honestly instead of claiming music
started). Give the silent path ~15s before concluding; the fallback
window lasts 10 minutes. Expo push tickets and receipts are recorded
on the command (`pushTicketId`, `pushReceiptStatus`, visible
equivalents) and a `DeviceNotRegistered` result prunes the stored
push token.

`GET /v2/player-state` keeps its top-level `state`/`deviceName`/
`connectedSockets`/`pushTokenRegistered` fields and adds `devices[]`:
one entry per paired phone with `principalId`, `name`, `state`,
`stateUpdatedAt`, `stateAgeMs`, `connectedSockets`,
`pushTokenRegistered`, `pushTokenUpdatedAt`, last push/receipt
outcome, `lastCommand`, and `recentCommands[]` (same per-command
diagnostics as the status endpoint). Push tokens and secrets are
never included.

**Voice-call interruption grace (Dec 23, 2026):** a start requested
through a glasses voice call can be interrupted by that very call
holding the audio session — playback flips on, then stops ~50 ms
later. For both music (`play`/`resume`/`set_queue` autoplay) and
podcast (`podcast_play`) starts, the app keeps intent for a
3-minute grace and retries (3/8/15/30/50/75/105/140 s), acking
`executed` + `start-pending-remote-grace` instead of `error`; the
backend holds the visible Play fallback until grace end, and a
late start upgrades the ack to `playing`. Any deliberate pause
(in-app, remote `pause`, or starting the other world) cancels the
grace, so real pauses still stick. A system-remote pause
(glasses/headset tap, lock screen) bypasses JS handlers, so it
also sticks once the start is confirmed sustained (10 s continuous
playing + 4 s position advance disarms the grace, Dec 24 2026);
a system pause inside the first seconds of a remote start is
indistinguishable from the call interruption and may still be
retried over. Expected flow: ask via glasses
while the other world plays → it pauses, the new start is
interrupted by the call, retries land once the call ends, audio
starts with no phone tap and no notification.

Headless limit: if React is not alive (silent wake into a killed
process), the imperative headless player can start music but not
podcasts; a `podcast_play` then acks `error`
(`headless-unsupported:podcast_play`) and escalates to the visible
Play fallback, whose tap opens the app and starts the podcast.
While the app process is alive — including backgrounded with music
playing, the switch-to-podcast case — `podcast_play` executes
directly with the grace above.

Honest iOS constraint: silent push can wake a suspended app but is
throttled by iOS and never guaranteed, and **nothing can start audio
in an app the user has force-quit** — no push, silent or visible,
relaunches it into playback; the visible Play notification is the
fallback, and even that needs the user's tap. One tap on Play starts
a session; after that, websocket commands work while playing/locked.

## Library playlists

The manifest may carry music playlists (never podcast episodes):

```json
{
  "tracks": [{ "id": "a", "title": "…", "artist": "…", "key": "tracks/a.mp3",
               "publishedAt": "2025-03-04", "sourceUrl": "https://…" }],
  "playlists": [{
    "id": "my-playlist", "title": "My Playlist", "description": "…",
    "trackIds": ["a", "b"],
    "sourceUrl": "https://…", "updatedAt": "2026-01-03"
  }]
}
```

`trackIds` order is authoritative for display and playback — list ids
chronologically (oldest first, by `publishedAt`) when that is the
intent; the app never re-sorts. Duplicate and unknown track ids are
dropped on PUT; structurally invalid playlists fail with 400.
Omitting `playlists` from a PUT preserves the stored playlists
(re-sanitized against the new track list), so a tracks-only sync
cannot wipe them; send `playlists: []` to delete them all.
`apps/phone/scripts/sync-library.mjs` (from the repo root) publishes playlists from a folder
`manifest.json` in `{tracks, playlists}` form.
