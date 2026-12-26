# WaveC TV — example extension (unsupported)

> **Unsupported example.** This is a worked example of extending WaveC
> with a third client, contributed as-is. It is **not** part of core
> WaveC setup, it is not built, tested, or released with the phone /
> watch / backend, and it may break as the backend protocol evolves.
> Expect to read the code and adapt it. Nothing here is deployed for
> you; there is no preset backend and no shared media library.

A Samsung Tizen TV app (single-file HTML/JS, D-pad focus, 1920×1080)
for music, podcasts, and a local video library, plus the small LAN
media server it talks to. It was developed against Tizen 6.0 on a
Samsung TV; other Tizen versions/models are untested.

## Architecture

```
┌─────────────┐   HTTP (LAN, no auth)   ┌──────────────────┐
│  TV app     │ ───────────────────────▶│  LAN media server │
│  app/       │   catalog, media,       │  server/          │
│  (.wgt)     │   feeds, sync, video    │  (Python 3,       │
└─────────────┘                         │   always-on host) │
       │                                └────────┬─────────┘
       │ podcast audio streams                   │ HTTPS + device token
       │ direct from publisher                   ▼
       ▼                                ┌──────────────────┐
  publisher CDN                         │  Your WaveC       │
                                        │  backend          │
                                        │  (pairing, sync)  │
                                        └──────────────────┘
```

Key design choice: **the TV never holds a backend credential.** The
LAN server redeems the one-time pairing code, stores the resulting
device token on the media-server host (`server/token.json`, mode
0600), and proxies podcast sync. The `.wgt` contains only the LAN
server's URL.

Honest scope notes:

- **Music is a local catalog, not the backend library.** Playlists /
  tracks come from `server/catalog.json` + files in `server/media/`
  on the media-server host. They are not synced from your WaveC
  backend media store; keeping the two in step is on you.
- **Podcast shows are also local** (`catalog.json`), but played
  state, progress, speed, and last-played **do** sync through the
  backend once paired.
- **Video is a local folder tree** (`$WAVEC_MEDIA_ROOT/kids/…` and
  `…/movies/…`), streamed over the LAN with HTTP Range.

## What's in here

```
app/
  index.html          the whole TV app (UI, players, sync client, self-tests)
  config.xml          Tizen widget descriptor (example package id)
  config.example.js   copy to config.js, set your media-server URL
  icon.png
server/
  wavec_tv_server.py  LAN media server (stdlib only; Pillow optional for /art)
  catalog.example.json  copy to catalog.json, describe your library
  wavec-tv.env.example  environment configuration template
  wavec-download      optional yt-dlp helper that fills the video folders
  systemd/            example user units (server + download queue)
scripts/
  package.sh          build/sign the .wgt with the Tizen CLI
  install.sh          install on a Developer-Mode TV via sdb
```

Not included, on purpose: media files, a real catalog, signing
certificates/passwords, built `.wgt` packages, and any household's
addresses or backend URL. You supply all of those.

## Protocol

Two protocols: TV ⇄ LAN server (plain HTTP on your LAN), and LAN
server ⇄ WaveC backend (HTTPS, bearer device token). The second is
the same pairing/sync surface other WaveC clients use; the first is
private to this example.

### Pairing (how the LAN server gets a token)

1. In the WaveC phone app, create a pairing code for kind **TV**
   (short-lived, ~10 minutes).
2. From a trusted machine on your LAN, POST it to the media server.
   Treat the code like a password while it lives: don't commit it,
   don't paste it into shared logs, and keep it out of shell history
   (e.g. read it silently):

   ```sh
   read -rs CODE
   curl -s -X POST http://YOUR_MEDIA_SERVER_HOST:8777/pair \
     -H 'Content-Type: application/json' \
     -d "{\"code\":\"$CODE\"}"
   unset CODE
   ```

3. The server redeems it against your backend
   (`POST /v2/pair/redeem` with `{"code": …, "name": "WaveC TV"}`),
   stores `{token, principalId, kind, pairedAt}` from the response
   (`deviceToken` field) in `token.json` (0600), merges any sync
   updates queued while unpaired, and answers
   `{"paired": true, "kind": "tv", "pendingMerged": n}`.
   Failed redemptions are rate-limited (5 failures / 10 min lockout).
4. Check state any time: `GET /health` → `{"ok": true, "paired": …}`.
   The TV app itself only reads the `paired` flag (via `GET /sync`)
   to show a "not synced yet" hint; there is nothing to type on the TV.

Pairing requires `WAVEC_BACKEND_URL` to be set on the server;
without it `/pair` returns 501 and everything else still works
locally. To unpair, revoke the TV principal in the phone app and
delete `server/token.json`.

### TV ⇄ LAN server endpoints

All responses carry `Access-Control-Allow-Origin: *`. There is no
authentication — see Security notes.

| Method & path | Purpose |
| --- | --- |
| `GET /health` | Liveness + `paired`, video count, telemetry counters. The app also pings it with geometry/perf query params for diagnostics; the server logs those. |
| `GET /catalog.json` | The library catalog (schema below), served verbatim. |
| `GET /media/<file>` | Music audio/artwork from `server/media/`, with Range (206) support. Basename only. |
| `GET /feed/<showId>` | Podcast RSS XML proxied (CORS) and cached 30 min. Allowlisted to shows in the catalog; podcast **audio is never proxied** — the TV streams it from the publisher. |
| `GET /recent` | Newest episodes across all shows (≤80), aggregated server-side from the feeds, cached 15 min, stale-while-revalidate. |
| `GET /art?w=&blur=&composite=&u=` | Artwork resize / pre-blur (Pillow), disk-cached. `u` is a public http(s) URL or a `media/<file>` path; private/loopback targets are rejected (SSRF guard). Without Pillow the original bytes are served. The TV uses small thumbs + a pre-blurred backdrop instead of CSS blur, which is too slow on TV GPUs. |
| `GET /sync` | Trimmed podcast-sync state: `{paired, version, episodes: {<episodeId>: {played?, progressSec?}}, speed, lastPlayed}`. Cached 60 s when paired; when unpaired it folds the local pending queue into the same shape. |
| `POST /sync/update` | One update: `{episodeId?, played?, progressSec?, speed?, lastPlayed?}`. Returns the trimmed state. Unpaired/failed updates queue in `pending.json` and merge on pair — updates are never dropped. |
| `POST /pair` | Redeem a pairing code (above). Operator-only; the TV app never calls it. |
| `GET /videos` | Video catalog: `{sections: [{id, title, shows: [{id, title, items}]}], items, count, generatedAt}` scanned from `$WAVEC_MEDIA_ROOT/{kids,movies}/<show>/*`. Item ids are `sha1(relpath)[:16]`; clients never supply filesystem paths. |
| `GET /video/<id>` | Video stream, chunked, Range (206/416) supported. |
| `GET /video-thumb/<id>` | Sidecar thumbnail if present, else an ffmpeg-extracted frame, cached. |
| `POST /telemetry` | Optional schema-v1 event batches from the TV (`{app, batchId, events}`). Sanitized (allowlisted types/props; no titles/URLs/free text), sampled/coalesced, and forwarded **only** if `APP_TELEMETRY_URL` + `telemetry-token.json` are configured; otherwise accepted and dropped. |

### LAN server ⇄ backend endpoints

With `Authorization: Bearer <deviceToken>`:

- `POST /v2/pair/redeem` — `{code, name}` → `{deviceToken, principalId, kind, …}` (no auth header; the code is the credential).
- `GET /v2/sync/podcasts` → `{version, state}` where `state` is the
  shared SyncStateV2 document.
- `PUT /v2/sync/podcasts` — `{state}`; the backend merges
  server-side. The LAN server applies TV updates to the document
  with field-level last-writer-wins stamps (`playedAt` /
  `progressAt` / `at` + `deviceId` = its `principalId`) before
  PUTting, matching the phone's merge so a stale queued update can't
  clobber a newer phone change.

Episode identity must match the phone exactly or played/progress
won't line up: `episodeId = ('ep-' + showId + '-' + guid).slice(0, 200)`,
with the enclosure URL as guid fallback.

### Catalog schema (`server/catalog.json`)

```json
{
  "music": { "playlists": [
    { "id": "…", "name": "…", "tracks": [
      { "id": "…", "title": "…", "artist": "…", "durationSec": 180,
        "audio": "media/track.mp3", "artwork": "media/track.jpg",
        "peaks": [0.2, 0.5, 0.8] } ] } ] },
  "podcasts": { "shows": [
    { "id": "show-…", "title": "…", "author": "…",
      "artworkUrl": "https://…", "feedUrl": "https://…" } ] }
}
```

`peaks` (waveform, 0..1 floats) is optional. See
`catalog.example.json` — the server falls back to it if
`catalog.json` doesn't exist, so it starts out of the box (with
placeholder content that won't play until you replace it).

## Configuration

TV app — `app/config.js` (gitignored; copy from
`app/config.example.js`):

| Setting | Meaning |
| --- | --- |
| `serverUrl` | Base URL of the LAN media server, e.g. `http://<lan-ip>:8777`. Baked into the `.wgt` at packaging time; a `?server=<url>` query param overrides it in a desktop browser. Give the server host a static IP / DHCP reservation, or you'll repackage on every address change. |

LAN server — environment (see `server/wavec-tv.env.example`):

| Variable | Default | Meaning |
| --- | --- | --- |
| `WAVEC_TV_HOST` | `127.0.0.1` | Bind address. Set to the host's LAN IP for real use. |
| `WAVEC_TV_PORT` | `8777` | Listen port. |
| `WAVEC_BACKEND_URL` | unset | Your WaveC backend base URL. Unset = no pairing/sync. |
| `WAVEC_MEDIA_ROOT` | `~/media` | Video root containing `kids/` and `movies/`. |
| `APP_TELEMETRY_URL` | unset | Optional telemetry forwarding endpoint (also needs `server/telemetry-token.json`, `{"token": "…"}`, 0600). |
| `YTDLP` | PATH lookup | yt-dlp binary for `wavec-download`. |

Server dependencies: Python 3 standard library. Optional: Pillow
(`/art` resizing), ffmpeg/ffprobe (video thumbnails/durations),
yt-dlp (`wavec-download` only).

## Run the server

```sh
cd examples/tv/server
cp catalog.example.json catalog.json   # then edit; add files under media/
WAVEC_TV_HOST=<this-host-lan-ip> \
WAVEC_BACKEND_URL=https://<your-backend> \
python3 wavec_tv_server.py
curl http://<this-host-lan-ip>:8777/health
```

For an always-on host, adapt the example systemd user units in
`server/systemd/` (adjust clone paths; enable lingering on headless
hosts). Runtime state (`token.json`, `pending.json`, `access.log`,
`art-cache/`, `media/`, your `catalog.json`) is gitignored — keep it
that way.

Video folders: drop files into `$WAVEC_MEDIA_ROOT/kids/<Show>/…` and
`…/movies/<Show>/…` (`.mp4/.m4v/.webm/.mkv/.mov`; H.264+AAC MP4 is
the safe TV format), optionally with `<stem>.info.json` /
`<stem>.jpg` sidecars. `server/wavec-download` automates fetching
with yt-dlp (720p default, `--max-height` to change; queue file +
timer included) — only download content you have the right to keep.

## Build & deploy the TV app (Tizen Developer Mode)

1. **Enable Developer Mode on the TV** (Samsung: Apps → press
   `1 2 3 4 5` on the remote → Developer Mode on → enter your
   computer's IP → restart the TV). Menu paths vary by model/year;
   Samsung's Tizen TV documentation is the authority.
2. **Install Tizen Studio** (or the Tizen CLI) on your computer and
   create a certificate profile in its Certificate Manager — your
   own author certificate + a distributor certificate for your TV.
   Passwords live in Tizen Studio; never put them in this repo.
3. **Configure**: `cp app/config.example.js app/config.js` and set
   `serverUrl`. Optionally change the package id in `app/config.xml`
   (exactly 10 alphanumeric characters; a new id = a new app).
4. **Package**: `CERT_PROFILE=<your-profile> ./scripts/package.sh`
   → signed `.wgt` in `dist/`.
5. **Install**: `TV_HOST=<tv-lan-ip> ./scripts/install.sh dist/<file>.wgt`
   (sdb connect + install + launch attempt).
6. **Pair** (optional, for podcast sync): create a TV pairing code
   in the phone app and POST it to the server's `/pair` as above.
7. Open **WaveC** on the TV. D-pad navigates, Enter selects, Back
   returns (Back at top level exits); media keys work; in video
   playback tap ◀ ▶ for the menu and hold to scrub.

Desktop preview: serve `app/` over HTTP and open
`index.html?server=http://<lan-ip>:8777`; add `&test=1` to run the
built-in self-tests. A desktop browser is not a TV — layout/perf
proof only counts on the real panel.

## Extending WaveC with your own client

This example is one of two patterns:

**A. Direct backend client** (like phone/watch): your client redeems
a pairing code itself, stores the device token in platform-secure
storage, and calls the backend directly. Right when the device can
hold a credential safely and type/paste a code or show an approval
code.

**B. LAN bridge** (this example): a credential-holding helper on an
always-on host fronts a dumb client that can't protect a token or
accept input. Right for TVs, speakers, e-ink dashboards, and similar.

Whichever you pick, a conforming client:

- pairs as its own principal kind (e.g. `tv`) with a human-readable
  name, so it can be revoked independently;
- never embeds a token, pairing code, or backend URL belonging to
  someone else — backend URL is learned/configured per household;
- treats the sync document as shared state: field-level
  last-writer-wins with millisecond stamps and `deviceId` =
  principal id, never whole-document overwrite;
- uses the shared episode-identity rule above, and queues updates
  offline instead of dropping them;
- keeps credentials out of distributable packages (`.wgt`, firmware
  images, public repos) — pattern B exists precisely for clients
  that can't;
- degrades gracefully unpaired: local playback first, sync as an
  enhancement, with a plain-language hint instead of an error wall.

## Security notes

- The LAN endpoints have **no authentication** and permissive CORS.
  Anyone on your LAN can read the catalog/media/video, post sync
  updates, and — if they obtain a fresh pairing code — pair. Run it
  only on a trusted home LAN, bind the LAN IP (never a public
  interface, never port-forward it), and keep pairing codes private.
- The device token lives only in `server/token.json` (0600). Back it
  up like a credential or not at all; revoke the TV principal in the
  phone app if the host is compromised.
- `/art` refuses private/loopback image URLs; `/media` and video ids
  are traversal-safe by construction. Feed proxying is allowlisted
  to catalog shows.
- Telemetry is off unless you configure an endpoint + token, and the
  sanitizer strips titles/URLs/free text before anything is queued.
