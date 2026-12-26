#!/usr/bin/env python3
"""WaveC TV LAN server: catalog + music media + podcast RSS proxy +
Recent aggregation + podcast played/progress sync bridge.

Binds LAN IP only. Podcast audio streams direct from publisher (app side);
only feed XML is proxied here (CORS), allowlisted to catalog shows.

Sync bridge: the TV app never holds a backend credential. This server
redeems a one-time pairing code (POST /pair, code minted in the WaveC
phone app and supplied by the operator), stores the resulting token in
token.json (0600, media-server host only, never in the .wgt, never
logged/printed), and proxies the backend
podcast-sync document (GET/PUT /v2/sync/podcasts) with field-level
last-writer-wins stamps, matching the phone's SyncStateV2 merge.
Updates made before pairing are kept in pending.json and merged on pair.
"""
import hashlib, io, ipaddress, json, os, re, socket, subprocess
import threading, time, uuid
import urllib.parse, urllib.request, urllib.error
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.dirname(os.path.abspath(__file__))
MEDIA = os.path.join(ROOT, 'media')
LOG = os.path.join(ROOT, 'access.log')
ART_CACHE = os.path.join(ROOT, 'art-cache')
TOKEN_FILE = os.path.join(ROOT, 'token.json')
PENDING_FILE = os.path.join(ROOT, 'pending.json')
# Optional telemetry (v1.5.1): TV posts schema-v1 events here; this
# server forwards them only if APP_TELEMETRY_URL is set and a write
# token exists on this host (telemetry-token.json, 0600, never in .wgt).
# Unset (the default) = events are accepted, sanitized, and dropped.
TELEMETRY_TOKEN_FILE = os.path.join(ROOT, 'telemetry-token.json')
TELEMETRY_URL = os.environ.get('APP_TELEMETRY_URL', '').rstrip('/')
# Bind loopback by default; set WAVEC_TV_HOST to this host's LAN IP so
# the TV can reach it. There is no auth on the LAN endpoints (see
# ../README.md, Security notes) -- do not bind a public interface.
HOST = os.environ.get('WAVEC_TV_HOST', '127.0.0.1')
PORT = int(os.environ.get('WAVEC_TV_PORT', '8777'))
# Video library: $WAVEC_MEDIA_ROOT/{kids,movies}/<show>/*.mp4
# (default ~/media), populated by wavec-download (yt-dlp) or by hand.
VIDEO_ROOT = os.path.abspath(os.path.expanduser(
    os.environ.get('WAVEC_MEDIA_ROOT', '~/media')))
# Your WaveC backend base URL (pairing + podcast sync). Unset = the
# server still serves catalog/media/video; pairing returns 501 and
# sync stays in local pending mode.
BACKEND = os.environ.get('WAVEC_BACKEND_URL', '').rstrip('/')
_catalog_path = os.path.join(ROOT, 'catalog.json')
if not os.path.isfile(_catalog_path):
    _catalog_path = os.path.join(ROOT, 'catalog.example.json')
CATALOG = json.load(open(_catalog_path))
SHOWS = CATALOG['podcasts']['shows']
FEEDS = {s['id']: s['feedUrl'] for s in SHOWS}
SHOW_BY_ID = {s['id']: s for s in SHOWS}

_feed_cache = {}          # show_id -> (fetched_at, bytes)
_recent_cache = {'at': 0, 'body': None}
_sync_cache = {'at': 0, 'trimmed': None}
_pair_failures = []       # timestamps of failed /pair attempts
_auth_failed = {'flag': False}
_lock = threading.Lock()

FEED_TTL = 1800
RECENT_TTL = 900
SYNC_TTL = 60
PAIR_MAX_FAILURES = 5
PAIR_WINDOW = 600


def log(msg):
    line = '%s %s\n' % (time.strftime('%Y-%m-%dT%H:%M:%S'), msg)
    try:
        with open(LOG, 'a') as f:
            f.write(line)
    except Exception:
        pass


def now_ms():
    return int(time.time() * 1000)


# ---------- token / pending storage (0600, never logged) ----------

def _write_private(path, obj):
    tmp = path + '.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.write(fd, json.dumps(obj).encode())
    finally:
        os.close(fd)
    os.replace(tmp, path)
    try:
        os.chmod(path, 0o600)
    except Exception:
        pass


def load_token():
    try:
        with open(TOKEN_FILE) as f:
            t = json.load(f)
        if isinstance(t, dict) and t.get('token') and t.get('principalId'):
            return t
    except Exception:
        pass
    return None


def load_pending():
    try:
        with open(PENDING_FILE) as f:
            p = json.load(f)
        if isinstance(p, list):
            return p
    except Exception:
        pass
    return []


def save_pending(items):
    _write_private(PENDING_FILE, items[-500:])


# ---------- backend client ----------

class BackendError(Exception):
    def __init__(self, status, body=b''):
        super().__init__('backend %s' % status)
        self.status = status
        self.body = body


def backend_request(method, path, token=None, payload=None, timeout=20):
    if not BACKEND:
        raise BackendError(501, b'backend-not-configured')
    data = json.dumps(payload).encode() if payload is not None else None
    req = urllib.request.Request(BACKEND + path, data=data, method=method)
    req.add_header('Content-Type', 'application/json')
    req.add_header('User-Agent', 'WaveC-TV/1.1 (LAN sync bridge)')
    if token:
        req.add_header('Authorization', 'Bearer ' + token)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read(4 * 1024 * 1024)
    except urllib.error.HTTPError as e:
        raise BackendError(e.code, e.read(4096))
    return json.loads(body.decode() or '{}')


def fetch_sync_doc(token):
    """GET backend doc -> (version, SyncStateV2 dict)."""
    resp = backend_request('GET', '/v2/sync/podcasts', token=token)
    state = resp.get('state') or {}
    if not isinstance(state, dict):
        state = {}
    state.setdefault('version', 2)
    state.setdefault('shows', {})
    state.setdefault('episodes', {})
    state.setdefault('mergedSeedIds', [])
    state.setdefault('lastPlayed', None)
    state.setdefault('speed', None)
    return resp.get('version'), state


def put_sync_doc(token, state):
    """PUT merged doc; backend merges server-side field-level LWW.
    Returns (version, state) from response if present, else re-GETs."""
    resp = backend_request('PUT', '/v2/sync/podcasts', token=token,
                           payload={'state': state})
    if isinstance(resp, dict) and isinstance(resp.get('state'), dict):
        return resp.get('version'), resp['state']
    return fetch_sync_doc(token)


def trim_sync(version, state):
    episodes = {}
    for ep_id, e in (state.get('episodes') or {}).items():
        if not isinstance(e, dict):
            continue
        entry = {}
        if isinstance(e.get('played'), bool):
            entry['played'] = e['played']
        if isinstance(e.get('progressSec'), (int, float)) and e['progressSec'] > 0:
            entry['progressSec'] = e['progressSec']
        if entry:
            episodes[ep_id] = entry
    speed = state.get('speed')
    last = state.get('lastPlayed')
    return {
        'paired': True,
        'version': version,
        'episodes': episodes,
        'speed': speed.get('value') if isinstance(speed, dict) else None,
        'lastPlayed': last.get('value') if isinstance(last, dict) else None,
    }


def pending_trimmed():
    """Unpaired view: fold pending updates into a trimmed shape so the
    TV can still show its own played/progress before pairing."""
    episodes, speed, last = {}, None, None
    for u in load_pending():
        apply_update_to_trimmed(episodes, u)
        if isinstance(u.get('speed'), (int, float)):
            speed = u['speed']
        if isinstance(u.get('lastPlayed'), dict):
            last = u['lastPlayed']
    episodes = {k: v for k, v in episodes.items() if v}
    return {'paired': False, 'version': None, 'episodes': episodes,
            'speed': speed, 'lastPlayed': last}


def apply_update_to_trimmed(episodes, u):
    ep_id = u.get('episodeId')
    if not ep_id:
        return
    entry = episodes.setdefault(ep_id, {})
    if isinstance(u.get('played'), bool):
        entry['played'] = u['played']
    if isinstance(u.get('progressSec'), (int, float)):
        if u['progressSec'] > 0:
            entry['progressSec'] = u['progressSec']
        else:
            entry.pop('progressSec', None)


# ---------- field-level LWW apply (mirrors shared/protocol.ts) ----------

def apply_update(state, u, at, device_id):
    """Apply one TV update to a SyncStateV2 doc in place. A field is
    only overwritten when this stamp is >= the field's existing stamp,
    so a stale pending update cannot clobber a newer phone change."""
    ep_id = u.get('episodeId')
    if ep_id:
        eps = state.setdefault('episodes', {})
        cur = dict(eps.get(ep_id) or {})
        changed = False
        if isinstance(u.get('played'), bool):
            if at >= (cur.get('playedAt') or cur.get('at') or 0):
                cur['played'] = u['played']
                cur['playedAt'] = at
                changed = True
        if isinstance(u.get('progressSec'), (int, float)):
            if at >= (cur.get('progressAt') or cur.get('at') or 0):
                cur['progressSec'] = max(0, min(float(u['progressSec']), 86400))
                cur['progressAt'] = at
                changed = True
        if changed or ep_id not in eps:
            if at >= (cur.get('at') or 0):
                cur['at'] = at
                cur['deviceId'] = device_id
            cur.setdefault('at', at)
            cur.setdefault('deviceId', device_id)
            eps[ep_id] = cur
    if isinstance(u.get('speed'), (int, float)) and 0.25 <= u['speed'] <= 4:
        cur = state.get('speed')
        if not isinstance(cur, dict) or at >= (cur.get('at') or 0):
            state['speed'] = {'at': at, 'deviceId': device_id,
                              'value': float(u['speed'])}
    if isinstance(u.get('lastPlayed'), dict) and u['lastPlayed'].get('episodeId'):
        cur = state.get('lastPlayed')
        if not isinstance(cur, dict) or at >= (cur.get('at') or 0):
            state['lastPlayed'] = {'at': at, 'deviceId': device_id,
                                   'value': u['lastPlayed']}


def sanitize_update(raw):
    """Validate a /sync/update body. Returns dict or None."""
    if not isinstance(raw, dict):
        return None
    u = {}
    ep_id = raw.get('episodeId')
    if ep_id is not None:
        if not isinstance(ep_id, str) or not ep_id or len(ep_id) > 500:
            return None
        u['episodeId'] = ep_id
    if 'played' in raw:
        if not isinstance(raw['played'], bool):
            return None
        u['played'] = raw['played']
    if 'progressSec' in raw:
        v = raw['progressSec']
        if not isinstance(v, (int, float)) or isinstance(v, bool):
            return None
        u['progressSec'] = max(0, min(float(v), 86400))
    if 'speed' in raw:
        v = raw['speed']
        if not isinstance(v, (int, float)) or isinstance(v, bool) \
                or not (0.25 <= v <= 4):
            return None
        u['speed'] = float(v)
    if 'lastPlayed' in raw and raw['lastPlayed'] is not None:
        lp = raw['lastPlayed']
        if not isinstance(lp, dict) \
                or not isinstance(lp.get('showId'), str) \
                or not isinstance(lp.get('episodeId'), str) \
                or len(lp['showId']) > 300 or len(lp['episodeId']) > 500:
            return None
        clean = {'showId': lp['showId'], 'episodeId': lp['episodeId']}
        ep = lp.get('episode')
        if isinstance(ep, dict):
            snap = {}
            for k, cap in (('title', 500), ('audioUrl', 2000),
                           ('publishedAt', 64), ('artworkUrl', 2000)):
                if isinstance(ep.get(k), str) and ep[k]:
                    snap[k] = ep[k][:cap]
            if isinstance(ep.get('durationSec'), (int, float)):
                snap['durationSec'] = ep['durationSec']
            if snap.get('title') and snap.get('audioUrl'):
                snap.setdefault('publishedAt',
                                datetime.now(timezone.utc).isoformat())
                clean['episode'] = snap
        u['lastPlayed'] = clean
    if not u or (set(u) == {'episodeId'}):
        return None
    return u


# ---------- feeds / recent ----------

def fetch_feed_bytes(show_id):
    now = time.time()
    hit = _feed_cache.get(show_id)
    if hit and now - hit[0] < FEED_TTL:
        return hit[1]
    req = urllib.request.Request(FEEDS[show_id],
                                 headers={'User-Agent': 'WaveC-TV/1.1'})
    with urllib.request.urlopen(req, timeout=20) as r:
        body = r.read(8 * 1024 * 1024)
    _feed_cache[show_id] = (now, body)
    log('FEED fetched %s %d bytes' % (show_id, len(body)))
    return body


def _local(tag):
    return tag.rsplit('}', 1)[-1].lower() if isinstance(tag, str) else ''


def _child_text(item, names):
    for child in item:
        if _local(child.tag) in names and child.text and child.text.strip():
            return child.text.strip()
    return ''


def parse_duration(raw):
    if not raw:
        return 0
    raw = raw.strip()
    try:
        if ':' in raw:
            sec = 0
            for part in raw.split(':'):
                sec = sec * 60 + int(float(part))
            return sec
        return int(float(raw))
    except Exception:
        return 0


def parse_feed_episodes(show, body, cap=20):
    """Parse ≤cap newest-listed items. Episode id matches the phone:
    ('ep-'+showId+'-'+guid).slice(0,200), guid falls back to audioUrl."""
    out = []
    try:
        root = ET.fromstring(body)
    except Exception:
        return out
    items = [el for el in root.iter() if _local(el.tag) == 'item']
    for item in items[:cap * 2]:
        if len(out) >= cap:
            break
        audio_url = ''
        artwork = ''
        for child in item:
            name = _local(child.tag)
            if name == 'enclosure' and child.get('url'):
                audio_url = child.get('url')
            elif name == 'image' and child.get('href'):
                artwork = child.get('href')
        if not audio_url:
            continue
        guid = _child_text(item, ('guid',)) or audio_url
        pub_raw = _child_text(item, ('pubdate', 'date', 'published'))
        published = None
        if pub_raw:
            try:
                dt = parsedate_to_datetime(pub_raw)
                if dt is not None:
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    published = dt.astimezone(timezone.utc)
            except Exception:
                try:
                    published = datetime.fromisoformat(
                        pub_raw.replace('Z', '+00:00'))
                except Exception:
                    published = None
        out.append({
            'id': ('ep-' + show['id'] + '-' + guid)[:200],
            'showId': show['id'],
            'showTitle': show['title'],
            'title': _child_text(item, ('title',)) or 'Episode',
            'artworkUrl': artwork or show.get('artworkUrl', ''),
            'publishedAt': published.isoformat() if published else None,
            'durationSec': parse_duration(_child_text(item, ('duration',))),
            'audioUrl': audio_url,
            '_ts': published.timestamp() if published else 0,
        })
    return out


def build_recent():
    def one(show):
        try:
            return parse_feed_episodes(show, fetch_feed_bytes(show['id']))
        except Exception as e:
            log('RECENT feed fail %s %s' % (show['id'], type(e).__name__))
            return []
    episodes = []
    with ThreadPoolExecutor(max_workers=8) as pool:
        for eps in pool.map(one, SHOWS):
            episodes.extend(eps)
    episodes.sort(key=lambda e: e['_ts'], reverse=True)
    episodes = episodes[:80]
    for e in episodes:
        e.pop('_ts', None)
    return {'episodes': episodes,
            'generatedAt': datetime.now(timezone.utc).isoformat()}


# ---------- artwork resize / pre-blur ----------
# TV perf (v1.3.0): publisher artwork is 600x600 (music 1280x720) but
# rows show it at 88px, and CSS filter:blur(64px) on a 2160x1320 layer
# forces the TV to re-blur/recomposite on every focus move. Serve
# small thumbs (w=176) and a pre-blurred backdrop (w=480&blur=1) so the
# TV only ever decodes/composites tiny static images. Cached on disk.

def _public_http_url(url):
    """Only http(s) to public hosts (no LAN/loopback SSRF via /art)."""
    try:
        p = urllib.parse.urlparse(url)
        if p.scheme not in ('http', 'https') or not p.hostname:
            return False
        for info in socket.getaddrinfo(p.hostname, None):
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local \
                    or ip.is_reserved or ip.is_multicast:
                return False
        return True
    except Exception:
        return False


def fetch_art(url, width, blur, composite=0):
    """Return (jpeg_bytes, resized_bool). Raises on fetch failure.
    If PIL is unavailable, returns original bytes unresized."""
    key = hashlib.sha1(('%s|%d|%d|%d|hires4' % (url, width, blur, composite)).encode()).hexdigest()
    cache_fp = os.path.join(ART_CACHE, key + '.jpg')
    try:
        with open(cache_fp, 'rb') as f:
            return f.read(), True
    except Exception:
        pass
    if url.startswith('media/'):  # local music artwork
        name = os.path.basename(url)
        if not re.match(r'^[A-Za-z0-9._-]+$', name):
            raise ValueError('bad media name')
        with open(os.path.join(MEDIA, name), 'rb') as f:
            raw = f.read()
    else:
        if not _public_http_url(url):
            raise ValueError('blocked url')
        req = urllib.request.Request(url, headers={'User-Agent': 'WaveC-TV/1.3'})
        with urllib.request.urlopen(req, timeout=15) as r:
            raw = r.read(6 * 1024 * 1024)
    try:
        from PIL import Image, ImageEnhance, ImageFilter
    except Exception:
        log('ART no PIL, serving original %d bytes' % len(raw))
        return raw, False
    img = Image.open(io.BytesIO(raw)).convert('RGB')
    if img.width != width and (img.width > width or width >= 1024):
        # v1.5.0 hi-res TV art: upscale small sources to 1024/1280 with
        # Lanczos + unsharp so NP art/backdrop aren't soft on a big TV;
        # list thumbs (176) stay small for perf.
        img = img.resize((width, max(1, round(img.height * width / img.width))),
                         Image.LANCZOS)
        if width >= 1024 and not blur:
            img = img.filter(ImageFilter.UnsharpMask(radius=2, percent=85, threshold=2))
            img = ImageEnhance.Color(img).enhance(1.08)
            img = ImageEnhance.Contrast(img).enhance(1.04)
    if blur or composite:
        # v1.8.6: radius width//10 (=192) + saturation 1.65 made a
        # near-flat dark gradient that banded visibly on a 4K panel
        # ("low-res picture stretched to 4K"). Gentler blur +
        # saturation keeps some art structure, breaking up bands.
        img = img.filter(ImageFilter.GaussianBlur(64 if composite else max(10, width // 10)))
        img = ImageEnhance.Color(img).enhance(1.55 if composite else 1.65)
        img = ImageEnhance.Brightness(img).enhance(1.35 if composite else 1.18)
    if composite:
        # v1.5.0 perf: pre-composite bg+blurred art+shade into ONE JPEG
        # (-67% full-screen alpha blend per repaint). v1.8.6: full
        # 1920x1080 (was 1280x720 stretched 3x to the 4K panel) +
        # dither noise + q93 4:4:4 to kill gradient banding.
        W,H=1920,1080
        cover=img.resize((W,max(H,round(img.height*W/img.width))),Image.LANCZOS)
        y=max(0,(cover.height-H)//2); cover=cover.crop((0,y,W,y+H))
        base=Image.new('RGB',(W,H),(13,5,24))
        img=Image.blend(base,cover,0.98)
        shade=Image.new('L',(W,1))
        for x in range(W):
            f=x/W
            a=0.45 if f<0 else 0.45+(0.18-0.45)*min(1,f/0.55) if f<0.55 else 0.18+(0.30-0.18)*min(1,(f-0.55)/0.45)
            shade.putpixel((x,0),int(255*a))
        dark=Image.new('RGB',(W,H),(13,5,24))
        img=Image.composite(dark,img,shade.resize((W,H)))
        img=img.point([min(255,int(255*((i/255)**0.82))) for i in range(256)]*3)  # v1.8.7 gamma lift, bg had disappeared
        # Dither: +-4 random noise breaks 8-bit gradient banding.
        from PIL import ImageChops
        noise=Image.frombytes('L',(W,H),os.urandom(W*H))
        noise=noise.point([i*9//256 for i in range(256)]).convert('RGB')
        img=ImageChops.add(img,noise).point([max(0,i-4) for i in range(256)]*3)
    out = io.BytesIO()
    if composite:
        img.save(out, 'JPEG', quality=93, subsampling=0)
    else:
        img.save(out, 'JPEG', quality=88 if width>=1024 else 72)
    body = out.getvalue()
    try:
        os.makedirs(ART_CACHE, exist_ok=True)
        tmp = cache_fp + '.tmp'
        with open(tmp, 'wb') as f:
            f.write(body)
        os.replace(tmp, cache_fp)
    except Exception:
        pass
    return body, True


# ---------- HTTP handler ----------


# ---------- video library ($WAVEC_MEDIA_ROOT/{kids,movies}/<show>/*) ----------
# Catalog ids are sha1(relpath)[:16]; the id -> path mapping is rebuilt
# by scanning VIDEO_ROOT, so no client-supplied path is ever joined
# onto the filesystem (traversal-safe by construction, plus a realpath
# containment check). Streaming is chunked Range (never whole-file).

VIDEO_EXTS = {'.mp4': 'video/mp4', '.m4v': 'video/mp4',
              '.webm': 'video/webm', '.mkv': 'video/x-matroska',
              '.mov': 'video/quicktime'}
_VIDEO_SKIP_DIRS = {'bin', 'logs', '.thumbs'}
_duration_cache = {}   # (path, mtime, size) -> durationSec


def _video_id(relpath):
    return hashlib.sha1(relpath.encode('utf-8')).hexdigest()[:16]


def _sidecar_meta(video_path):
    """yt-dlp writes <stem>.info.json next to the video."""
    stem = os.path.splitext(video_path)[0]
    for cand in (stem + '.info.json', video_path + '.info.json'):
        try:
            with open(cand, encoding='utf-8') as f:
                meta = json.load(f)
            if isinstance(meta, dict):
                return meta
        except Exception:
            pass
    return {}


def _thumb_path(video_path):
    stem = os.path.splitext(video_path)[0]
    for ext in ('.jpg', '.jpeg', '.png', '.webp'):
        if os.path.isfile(stem + ext):
            return stem + ext
    return None


def _ffprobe_duration(video_path):
    try:
        st = os.stat(video_path)
        key = (video_path, int(st.st_mtime), st.st_size)
    except Exception:
        return 0
    if key in _duration_cache:
        return _duration_cache[key]
    dur = 0
    try:
        out = subprocess.run(
            ['ffprobe', '-v', 'error', '-show_entries', 'format=duration',
             '-of', 'csv=p=0', video_path],
            capture_output=True, text=True, timeout=15)
        dur = int(float(out.stdout.strip()))
    except Exception:
        dur = 0
    _duration_cache[key] = dur
    return dur


def scan_videos():
    """Return (sections, flat_items, index{id: abspath})."""
    sections, flat, index = [], [], {}
    if not os.path.isdir(VIDEO_ROOT):
        return sections, flat, index
    root_real = os.path.realpath(VIDEO_ROOT)
    _pref = {'kids': 0, 'movies': 1}
    for section in sorted(os.listdir(VIDEO_ROOT),
                          key=lambda s: (_pref.get(s, 2), s)):
        sec_dir = os.path.join(VIDEO_ROOT, section)
        if section.startswith('.') or section in _VIDEO_SKIP_DIRS \
                or not os.path.isdir(sec_dir):
            continue
        shows = {}
        for dirpath, dirnames, filenames in os.walk(sec_dir):
            dirnames[:] = sorted(d for d in dirnames
                                 if not d.startswith('.'))
            for name in sorted(filenames):
                ext = os.path.splitext(name)[1].lower()
                if ext not in VIDEO_EXTS or name.startswith('.'):
                    continue
                fp = os.path.join(dirpath, name)
                if not os.path.realpath(fp).startswith(root_real + os.sep):
                    continue
                rel = os.path.relpath(fp, VIDEO_ROOT)
                vid = _video_id(rel)
                index[vid] = fp
                show_rel = os.path.relpath(dirpath, sec_dir)
                show = '' if show_rel == '.' else show_rel.replace(os.sep, ' / ')
                meta = _sidecar_meta(fp)
                try:
                    st = os.stat(fp)
                    size, mtime = st.st_size, st.st_mtime
                except Exception:
                    size, mtime = 0, 0
                dur = meta.get('duration')
                if not isinstance(dur, (int, float)) or dur <= 0:
                    dur = _ffprobe_duration(fp)
                item = {
                    'id': vid,
                    'title': meta.get('title')
                             or os.path.splitext(name)[0],
                    'durationSec': int(dur or 0),
                    'sizeBytes': size,
                    # Always advertised: sidecar if present, else the
                    # endpoint extracts+caches a frame via ffmpeg.
                    'thumbUrl': '/video-thumb/' + vid,
                    'streamUrl': '/video/' + vid,
                    'section': section,
                    'show': show,
                    'ext': ext.lstrip('.'),
                    'width': meta.get('width'),
                    'height': meta.get('height'),
                    'addedAt': datetime.fromtimestamp(
                        mtime, timezone.utc).isoformat() if mtime else None,
                }
                flat.append(item)
                shows.setdefault(show, []).append(item)
        show_list = [{'id': section + ('/' + s if s else ''),
                      'title': s or section.title(),
                      'items': sorted(items,
                                      key=lambda i: i['title'].lower())}
                     for s, items in sorted(shows.items())]
        sections.append({'id': section, 'title': section.title(),
                         'shows': show_list,
                         'count': sum(len(s['items']) for s in show_list)})
    flat.sort(key=lambda i: (i['section'], i['show'], i['title'].lower()))
    return sections, flat, index


def video_count():
    n = 0
    if os.path.isdir(VIDEO_ROOT):
        for dirpath, dirnames, filenames in os.walk(VIDEO_ROOT):
            dirnames[:] = [d for d in dirnames
                           if not d.startswith('.')
                           and d not in _VIDEO_SKIP_DIRS]
            n += sum(1 for f in filenames
                     if os.path.splitext(f)[1].lower() in VIDEO_EXTS)
    return n


def resolve_video(vid):
    """id -> abspath under VIDEO_ROOT, or None. Ids are hashes; any
    other shape (incl. ../ traversal) simply never resolves."""
    if not re.match(r'^[0-9a-f]{16}$', vid or ''):
        return None
    _, _, index = scan_videos()
    fp = index.get(vid)
    if not fp:
        return None
    root_real = os.path.realpath(VIDEO_ROOT)
    if not os.path.realpath(fp).startswith(root_real + os.sep):
        return None
    return fp


# ---------- optional telemetry forwarding ----------
_TEL_TYPES = {
    'session.start', 'session.end', 'heartbeat', 'session.rollup',
    'ui.navigation',
    'ui.action', 'playback.intent', 'playback.state', 'playback.progress',
    'playback.ended', 'playback.error', 'playback.track_change',
    'perf.press', 'perf.startup', 'perf.long_task', 'sync.state',
    'network.request', 'error.unhandled', 'error', 'retry', 'crash',
    'backend.connection', 'library.refresh',
}
_TEL_SEVERITIES = {'debug', 'info', 'warn', 'error'}
_TEL_BLOCKED = re.compile(
    r'(token|secret|password|auth|cookie|pairing|location|latitude|'
    r'longitude|gps|address|email|phone|heart(?!beat)|health|message|text|note|'
    r'query|search|title|artist|album|url|path|keystroke|clipboard)', re.I)
_TEL_LABEL = re.compile(r'^[a-z0-9][a-z0-9_.-]*$')
_TEL_PROP_STR = re.compile(r'^[A-Za-z0-9][A-Za-z0-9 _.:/+()-]*$')
_tel_queue = []  # (app, event, queued_at_epoch)
_tel_stats = {'forwarded': 0, 'rejected': 0, 'lastOk': None, 'lastError': None,
              'sampled': 0, 'droppedPoison': 0}
_tel_lock = threading.Lock()
# Efficiency: TV clients heartbeat every 60s and flush to us every
# 30s, so forwarding immediately would cost ~1 upstream request/min/app
# around the clock (1,440/day/app) for a liveness signal. Sample
# heartbeats here (1 per app+session
# per 5min, warn/error heartbeats exempt), coalesce other events
# for up to 5min (flush early at >=20 queued or on error severity;
# 60s -> 300s 2026-12-22 batch-row: bigger batches = fewer Worker
# requests and fewer batch rows, analyzer runs 4-hourly so <=5min
# telemetry latency changes nothing; errors still flush at once),
# single-flight the flush (concurrent flush threads used to race
# and resend), and back off exponentially on forward failure
# (30s -> 5min cap; a fixed 30s retry of a stuck queue would burn
# ~2,880 upstream requests/day). Poison batches (400/413) are dropped
# instead of retried forever; 401/429/5xx keep the queue + backoff.
# Each forwarded batch carries a batchId idempotency key, reused
# verbatim when the same head-of-queue batch is retried.
_TEL_HEARTBEAT_SAMPLE_SEC = 300
_TEL_COALESCE_SEC = 300
_TEL_FLUSH_AT = 20
_tel_last_heartbeat = {}
_tel_flush_lock = threading.Lock()
_tel_next_attempt = 0.0
_tel_backoff_sec = 30
_tel_pending_batch = {}  # app -> (first_event_id, batch_id) for retries
_tel_seen_client_batches = {}  # (app, client batchId) -> epoch, dedupe TV retries


def _tel_sanitize(raw):
    if not isinstance(raw, dict):
        return None
    if raw.get('type') not in _TEL_TYPES:
        return None
    if raw.get('severity') not in _TEL_SEVERITIES:
        return None
    for k in ('eventId', 'sessionId'):
        v = raw.get(k)
        if not isinstance(v, str) or not re.match(
                r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$', v, re.I):
            return None
    if not isinstance(raw.get('seq'), int) or raw['seq'] < 0:
        return None
    ts = raw.get('ts')
    if not isinstance(ts, str) or len(ts) > 40:
        return None
    props = raw.get('props') or {}
    if not isinstance(props, dict) or len(props) > 20:
        return None
    clean = {}
    for k, v in props.items():
        if not re.match(r'^[a-zA-Z][a-zA-Z0-9_]*$', k) or len(k) > 32:
            return None
        if _TEL_BLOCKED.search(k):
            return None
        if isinstance(v, bool):
            clean[k] = v
        elif isinstance(v, (int, float)) and abs(v) <= 1e9:
            clean[k] = v
        elif isinstance(v, str) and 0 < len(v) <= 64 and _TEL_PROP_STR.match(v):
            clean[k] = v
        else:
            return None
    e = {'eventId': raw['eventId'].lower(),
         'sessionId': raw['sessionId'].lower(), 'seq': raw['seq'],
         'ts': ts, 'type': raw['type'], 'severity': raw['severity'],
         'props': clean}
    for k in ('screen', 'action', 'outcome'):
        v = raw.get(k)
        if isinstance(v, str) and len(v) <= 48 and _TEL_LABEL.match(v.lower()):
            e[k] = v.lower()
    d = raw.get('durationMs')
    if isinstance(d, (int, float)) and 0 <= d <= 3600000:
        e['durationMs'] = int(d)
    return e


def _tel_token():
    try:
        with open(TELEMETRY_TOKEN_FILE) as f:
            t = json.load(f)
        return t.get('token') if isinstance(t, dict) else None
    except Exception:
        return None


def _tel_due(now=None):
    """Coalescing gate: flush when enough queued, an error is
    waiting, or the oldest event has waited _TEL_COALESCE_SEC."""
    now = time.time() if now is None else now
    with _tel_lock:
        if not _tel_queue or now < _tel_next_attempt:
            return False
        if len(_tel_queue) >= _TEL_FLUSH_AT:
            return True
        if any(e.get('severity') == 'error' for _, e, _ in _tel_queue):
            return True
        return now - _tel_queue[0][2] >= _TEL_COALESCE_SEC


def _tel_flush(force=False):
    """Forward queued events (<=50/batch) to the telemetry endpoint."""
    global _tel_next_attempt, _tel_backoff_sec
    if not force and not _tel_due():
        return
    if not _tel_flush_lock.acquire(blocking=False):
        return  # single-flight: another thread is already flushing
    try:
        token = _tel_token()
        if not token or not TELEMETRY_URL:
            return
        while True:
            with _tel_lock:
                if not _tel_queue:
                    return
                app = _tel_queue[0][0]
                batch = [e for a, e, _ in _tel_queue if a == app][:50]
            # batchId idempotency: same head event on retry -> same
            # batchId, so the upstream dedupes the whole batch.
            pending = _tel_pending_batch.get(app)
            if pending and pending[0] == batch[0]['eventId']:
                batch_id = pending[1]
            else:
                batch_id = str(uuid.uuid4())
                _tel_pending_batch[app] = (batch[0]['eventId'], batch_id)
            body = json.dumps({
                'schemaVersion': 1, 'app': app, 'batchId': batch_id,
                'sentAt': datetime.now(timezone.utc).isoformat(),
                'events': batch}).encode()
            req = urllib.request.Request(
                TELEMETRY_URL + '/v1/telemetry/batch', data=body,
                method='POST')
            req.add_header('Content-Type', 'application/json')
            req.add_header('Authorization', 'Bearer ' + token)
            req.add_header('User-Agent', 'app-telemetry-client/1.0')
            req.add_header('Connection', 'close')
            try:
                with urllib.request.urlopen(req, timeout=20) as r:
                    resp = json.loads(r.read().decode() or '{}')
            except Exception as e:
                code = getattr(e, 'code', 0)
                if code in (400, 413):
                    # Poison batch: retrying can never succeed. Drop
                    # just this batch so it can't head-of-line block
                    # the queue (2026-12-22 stuck-queue incident).
                    with _tel_lock:
                        n = 0
                        kept = []
                        for item in _tel_queue:
                            if item[0] == app and n < len(batch):
                                n += 1
                            else:
                                kept.append(item)
                        _tel_queue[:] = kept
                        _tel_pending_batch.pop(app, None)
                        _tel_stats['droppedPoison'] += len(batch)
                        _tel_stats['lastError'] = 'poison%d' % code
                    log('telemetry poison batch dropped app=%s code=%s '
                        'n=%d queued=%d'
                        % (app, code, len(batch), len(_tel_queue)))
                    continue
                with _tel_lock:
                    _tel_stats['lastError'] = '%s%s' % (
                        type(e).__name__, code or '')
                    _tel_next_attempt = time.time() + _tel_backoff_sec
                    _tel_backoff_sec = min(300, _tel_backoff_sec * 2)
                log('telemetry forward failed app=%s %s%s queued=%d '
                    'retry_in=%ds'
                    % (app, type(e).__name__, code or '',
                       len(_tel_queue),
                       int(_tel_next_attempt - time.time())))
                return
            with _tel_lock:
                n = 0
                kept = []
                for item in _tel_queue:
                    if item[0] == app and n < len(batch):
                        n += 1
                    else:
                        kept.append(item)
                _tel_queue[:] = kept
                _tel_pending_batch.pop(app, None)
                _tel_stats['forwarded'] += resp.get('accepted', 0)
                _tel_stats['rejected'] += resp.get('rejected', 0)
                _tel_stats['lastOk'] = int(time.time())
                _tel_stats['lastError'] = None
                _tel_backoff_sec = 30
                _tel_next_attempt = 0.0
            log('telemetry forwarded app=%s accepted=%s rejected=%s queued=%d'
                % (app, resp.get('accepted'), resp.get('rejected'),
                   len(_tel_queue)))
    finally:
        _tel_flush_lock.release()


def _tel_loop():
    while True:
        time.sleep(15)
        try:
            _tel_flush()
        except Exception:
            pass


threading.Thread(target=_tel_loop, daemon=True).start()


class H(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'

    def log_message(self, fmt, *args):
        pass

    def _send(self, code, body, ctype='application/json', extra=None):
        if isinstance(body, (dict, list)):
            body = json.dumps(body).encode()
        elif isinstance(body, str):
            body = body.encode()
        self.send_response(code)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
        self.send_header('Access-Control-Allow-Headers', 'Content-Type')
        headers = {'Cache-Control': 'no-cache'}
        headers.update(extra or {})
        for k, v in headers.items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(204, b'', 'text/plain')

    def do_HEAD(self):
        self.do_GET()

    def _read_json(self, cap):
        length = int(self.headers.get('Content-Length') or 0)
        if length <= 0 or length > cap:
            return None
        try:
            return json.loads(self.rfile.read(length).decode())
        except Exception:
            return None

    def do_GET(self):
        path = self.path.split('?')[0]
        log('%s %s %s' % (self.client_address[0], self.command, self.path if ('geo=' in self.path or 'perf=' in self.path) else path))
        try:
            if path == '/health':
                return self._send(200, {'ok': True, 'app': 'wavec-tv',
                                        'videos': video_count(),
                                        'paired': bool(load_token())
                                        and not _auth_failed['flag'],
                                        'telemetry': {
                                            'queued': len(_tel_queue),
                                            'forwarded': _tel_stats['forwarded'],
                                            'rejected': _tel_stats['rejected'],
                                            'sampled': _tel_stats['sampled'],
                                            'droppedPoison': _tel_stats['droppedPoison'],
                                            'lastOk': _tel_stats['lastOk'],
                                            'lastError': _tel_stats['lastError'],
                                            'configured': bool(_tel_token())}})
            if path == '/catalog.json':
                body = open(_catalog_path, 'rb').read()
                return self._send(200, body)
            if path.startswith('/media/'):
                return self._media(os.path.basename(path))
            if path.startswith('/feed/'):
                return self._feed(path[len('/feed/'):])
            if path == '/art':
                return self._art()
            if path == '/recent':
                return self._recent()
            if path == '/sync':
                return self._sync_get()
            if path == '/videos':
                return self._videos()
            if path.startswith('/video-thumb/'):
                return self._video_thumb(
                    urllib.parse.unquote(path[len('/video-thumb/'):]))
            if path.startswith('/video/'):
                return self._video_stream(
                    urllib.parse.unquote(path[len('/video/'):]))
            return self._send(404, b'not found', 'text/plain')
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            log('ERROR %s %r' % (path, e))
            try:
                self._send(500, {'error': 'server-error'})
            except Exception:
                pass

    def do_POST(self):
        path = self.path.split('?')[0]
        log('%s %s %s' % (self.client_address[0], self.command, self.path if ('geo=' in self.path or 'perf=' in self.path) else path))
        try:
            if path == '/pair':
                return self._pair()
            if path == '/sync/update':
                return self._sync_update()
            if path == '/telemetry':
                return self._telemetry()
            return self._send(404, b'not found', 'text/plain')
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as e:
            log('ERROR %s %r' % (path, e))
            try:
                self._send(500, {'error': 'server-error'})
            except Exception:
                pass

    # ----- existing endpoints -----

    def _telemetry(self):
        data = self._read_json(64 * 1024)
        if not isinstance(data, dict) or not isinstance(
                data.get('events'), list):
            return self._send(400, {'error': 'bad-telemetry'})
        app = data.get('app')
        if app not in ('wavec-tv',):
            app = 'wavec-tv'
        accepted = rejected = 0
        now = time.time()
        # Client batchId idempotency (TV apps, 2026-12-22): a retried
        # batch whose response was lost is acked without requeueing.
        client_batch = data.get('batchId')
        if isinstance(client_batch, str) and re.match(
                r'^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$',
                client_batch, re.I):
            key = (app, client_batch.lower())
            with _tel_lock:
                if key in _tel_seen_client_batches:
                    log('telemetry duplicate batch app=%s n=%d'
                        % (app, len(data['events'][:50])))
                    return self._send(200, {
                        'accepted': len(data['events'][:50]),
                        'rejected': 0, 'queued': len(_tel_queue),
                        'duplicate': True})
                _tel_seen_client_batches[key] = now
                if len(_tel_seen_client_batches) > 2000:
                    for k, ts in list(_tel_seen_client_batches.items()):
                        if now - ts > 86400:
                            del _tel_seen_client_batches[k]
        with _tel_lock:
            for raw in data['events'][:50]:
                e = _tel_sanitize(raw)
                if not e:
                    rejected += 1
                    continue
                # Heartbeat sampling (see _TEL_HEARTBEAT_SAMPLE_SEC):
                # info/debug heartbeats at most 1/5min per session;
                # warn/error heartbeats always pass (they signal a
                # stuck player, not liveness).
                if (e['type'] == 'heartbeat'
                        and e['severity'] in ('info', 'debug')):
                    key = (app, e['sessionId'])
                    if now - _tel_last_heartbeat.get(key, 0) \
                            < _TEL_HEARTBEAT_SAMPLE_SEC:
                        _tel_stats['sampled'] += 1
                        accepted += 1  # sampled, not rejected
                        continue
                    _tel_last_heartbeat[key] = now
                    if len(_tel_last_heartbeat) > 1000:
                        for k, ts in list(_tel_last_heartbeat.items()):
                            if now - ts > 86400:
                                del _tel_last_heartbeat[k]
                _tel_queue.append((app, e, now))
                accepted += 1
            del _tel_queue[:-500]
        log('telemetry received app=%s accepted=%d rejected=%d'
            % (app, accepted, rejected))
        if accepted and _tel_due():
            threading.Thread(target=_tel_flush, daemon=True).start()
        return self._send(200, {'accepted': accepted, 'rejected': rejected,
                                'queued': len(_tel_queue)})

    def _media(self, name):
        if not re.match(r'^[A-Za-z0-9._-]+$', name):
            return self._send(400, b'bad name', 'text/plain')
        fp = os.path.join(MEDIA, name)
        if not os.path.isfile(fp):
            return self._send(404, b'not found', 'text/plain')
        size = os.path.getsize(fp)
        ctype = 'audio/mpeg' if name.endswith('.mp3') else 'image/jpeg'
        rng = self.headers.get('Range', '')
        m = re.match(r'bytes=(\d*)-(\d*)', rng or '')
        if m and (m.group(1) or m.group(2)):
            start = int(m.group(1)) if m.group(1) else max(0, size - int(m.group(2)))
            end = int(m.group(2)) if m.group(2) and m.group(1) else size - 1
            end = min(end, size - 1)
            if start > end:
                return self._send(416, b'', ctype,
                                  {'Content-Range': 'bytes */%d' % size})
            with open(fp, 'rb') as f:
                f.seek(start)
                body = f.read(end - start + 1)
            return self._send(206, body, ctype,
                              {'Content-Range': 'bytes %d-%d/%d' % (start, end, size),
                               'Accept-Ranges': 'bytes'})
        with open(fp, 'rb') as f:
            body = f.read()
        return self._send(200, body, ctype, {'Accept-Ranges': 'bytes'})

    def _feed(self, show_id):
        if show_id not in FEEDS:
            return self._send(404, b'unknown show', 'text/plain')
        try:
            body = fetch_feed_bytes(show_id)
        except Exception as e:
            log('FEED fail %s %s' % (show_id, type(e).__name__))
            return self._send(502, b'feed fetch failed', 'text/plain')
        return self._send(200, body, 'application/rss+xml; charset=utf-8')

    def _art(self):
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        url = (qs.get('u') or [''])[0]
        try:
            width = int((qs.get('w') or ['176'])[0])
        except Exception:
            width = 176
        width = max(48, min(1280, width))
        blur = 1 if (qs.get('blur') or ['0'])[0] == '1' else 0
        composite = 1 if (qs.get('composite') or ['0'])[0] == '1' else 0
        if not url or len(url) > 2000:
            return self._send(400, b'bad art url', 'text/plain')
        try:
            body, resized = fetch_art(url, width, blur, composite)
        except Exception as e:
            log('ART fail %s' % type(e).__name__)
            return self._send(502, b'art fetch failed', 'text/plain')
        return self._send(200, body, 'image/jpeg',
                          {'Cache-Control': 'public, max-age=86400'})

# ----- video library -----

    def _videos(self):
        sections, flat, _ = scan_videos()
        return self._send(200, {
            'sections': sections, 'items': flat, 'count': len(flat),
            'generatedAt': datetime.now(timezone.utc).isoformat()})

    def _video_stream(self, vid):
        fp = resolve_video(vid)
        if not fp or not os.path.isfile(fp):
            return self._send(404, b'not found', 'text/plain')
        size = os.path.getsize(fp)
        ctype = VIDEO_EXTS.get(os.path.splitext(fp)[1].lower(),
                               'application/octet-stream')
        start, end, partial = 0, size - 1, False
        rng = self.headers.get('Range', '') or ''
        m = re.match(r'bytes=(\d*)-(\d*)$', rng.strip())
        if m and (m.group(1) or m.group(2)):
            if m.group(1):
                start = int(m.group(1))
                end = int(m.group(2)) if m.group(2) else size - 1
            else:  # suffix range: last N bytes
                n = int(m.group(2))
                if n <= 0 or size == 0:
                    return self._send(416, b'', ctype, {
                        'Content-Range': 'bytes */%d' % size,
                        'Accept-Ranges': 'bytes'})
                start, end = max(0, size - n), size - 1
            if start >= size or start > end:
                return self._send(416, b'', ctype, {
                    'Content-Range': 'bytes */%d' % size,
                    'Accept-Ranges': 'bytes'})
            end = min(end, size - 1)
            partial = True
        length = end - start + 1 if size else 0
        self.send_response(206 if partial else 200)
        self.send_header('Content-Type', ctype)
        self.send_header('Content-Length', str(length))
        self.send_header('Accept-Ranges', 'bytes')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Cache-Control', 'no-cache')
        if partial:
            self.send_header('Content-Range',
                             'bytes %d-%d/%d' % (start, end, size))
        self.end_headers()
        if self.command == 'HEAD' or length <= 0:
            return
        with open(fp, 'rb') as f:
            f.seek(start)
            remaining = length
            while remaining > 0:
                chunk = f.read(min(256 * 1024, remaining))
                if not chunk:
                    break
                self.wfile.write(chunk)
                remaining -= len(chunk)

    def _video_thumb(self, vid):
        fp = resolve_video(vid)
        if not fp:
            return self._send(404, b'not found', 'text/plain')
        thumb = _thumb_path(fp)
        if not thumb:
            # No sidecar: extract one frame with ffmpeg, cache it.
            cache_dir = os.path.join(VIDEO_ROOT, '.thumbs')
            thumb = os.path.join(cache_dir, vid + '.jpg')
            if not os.path.isfile(thumb):
                try:
                    os.makedirs(cache_dir, exist_ok=True)
                    dur = _ffprobe_duration(fp)
                    at = str(max(1, min(10, dur // 2))) if dur else '1'
                    subprocess.run(
                        ['ffmpeg', '-v', 'error', '-ss', at, '-i', fp,
                         '-frames:v', '1', '-vf', 'scale=640:-2',
                         '-q:v', '4', '-y', thumb],
                        capture_output=True, timeout=30)
                except Exception:
                    pass
            if not os.path.isfile(thumb):
                return self._send(404, b'no thumbnail', 'text/plain')
        ctype = {'.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
                 '.png': 'image/png', '.webp': 'image/webp'}.get(
                     os.path.splitext(thumb)[1].lower(), 'image/jpeg')
        with open(thumb, 'rb') as f:
            body = f.read()
        return self._send(200, body, ctype,
                          {'Cache-Control': 'public, max-age=86400'})

    # ----- recent -----

    def _recent(self):
        # Stale-while-revalidate (v1.3.0): a cache-miss rebuild takes
        # seconds (dozens of feeds, several multi-MB); never make the
        # TV wait for it once any cached copy exists.
        now = time.time()
        with _lock:
            cached = _recent_cache['body']
            fresh = cached is not None and now - _recent_cache['at'] < RECENT_TTL
        if fresh:
            return self._send(200, cached)
        if cached is not None:
            threading.Thread(target=_refresh_recent, daemon=True).start()
            return self._send(200, cached)
        result = build_recent()
        if result['episodes']:
            with _lock:
                _recent_cache['at'] = time.time()
                _recent_cache['body'] = result
            return self._send(200, result)
        return self._send(502, {'error': 'recent-unavailable', 'episodes': []})

    # ----- pairing -----

    def _pair(self):
        now = time.time()
        with _lock:
            _pair_failures[:] = [t for t in _pair_failures
                                 if now - t < PAIR_WINDOW]
            locked = len(_pair_failures) >= PAIR_MAX_FAILURES
        if locked:
            log('PAIR locked out')
            return self._send(429, {'paired': False, 'error': 'locked',
                                    'retryAfterSec': PAIR_WINDOW})
        if not BACKEND:
            return self._send(501, {'paired': False,
                                    'error': 'backend-not-configured'})
        body = self._read_json(4096)
        code = body.get('code') if isinstance(body, dict) else None
        if not isinstance(code, str) or not code.strip() or len(code) > 64:
            return self._send(400, {'paired': False, 'error': 'bad-code-format'})
        try:
            resp = backend_request('POST', '/v2/pair/redeem',
                                   payload={'code': code.strip(),
                                            'name': 'WaveC TV'})
        except BackendError as e:
            with _lock:
                _pair_failures.append(now)
            log('PAIR redeem failed status=%s' % e.status)
            return self._send(401 if e.status in (400, 401, 403, 404) else 502,
                              {'paired': False, 'error': 'redeem-failed',
                               'backendStatus': e.status})
        except Exception as e:
            log('PAIR redeem error %s' % type(e).__name__)
            return self._send(502, {'paired': False, 'error': 'backend-unreachable'})
        # Backend contract: the token field is deviceToken.
        token = resp.get('deviceToken') or resp.get('token')
        principal = resp.get('principalId')
        if not token or not principal:
            log('PAIR redeem malformed response')
            return self._send(502, {'paired': False, 'error': 'bad-backend-response'})
        with _lock:
            _write_private(TOKEN_FILE, {'token': token,
                                        'principalId': principal,
                                        'kind': resp.get('kind'),
                                        'pairedAt': now_ms()})
            _pair_failures.clear()
            _auth_failed['flag'] = False
            _sync_cache['trimmed'] = None
        log('PAIR ok kind=%s' % resp.get('kind'))
        # Initial pull + merge any pending local updates.
        merged = self._push_pending(token, principal)
        return self._send(200, {'paired': True, 'kind': resp.get('kind'),
                                'pendingMerged': merged})

    def _push_pending(self, token, principal):
        pending = load_pending()
        try:
            version, state = fetch_sync_doc(token)
            for u in pending:
                apply_update(state, u, u.get('_at') or now_ms(), principal)
            if pending:
                version, state = put_sync_doc(token, state)
                with _lock:
                    save_pending([])
            trimmed = trim_sync(version, state)
            with _lock:
                _sync_cache['at'] = time.time()
                _sync_cache['trimmed'] = trimmed
            log('SYNC initial pull episodes=%d pending=%d'
                % (len(trimmed['episodes']), len(pending)))
            return len(pending)
        except Exception as e:
            log('SYNC initial pull failed %s' % type(e).__name__)
            return 0

    # ----- sync -----

    def _sync_get(self):
        token_rec = load_token()
        if not token_rec or _auth_failed['flag']:
            return self._send(200, pending_trimmed())
        now = time.time()
        with _lock:
            cached = _sync_cache['trimmed']
            fresh = cached is not None and now - _sync_cache['at'] < SYNC_TTL
        if fresh:
            return self._send(200, cached)
        try:
            version, state = fetch_sync_doc(token_rec['token'])
        except BackendError as e:
            if e.status in (401, 403):
                _auth_failed['flag'] = True
                log('SYNC auth failed status=%s (re-pair needed)' % e.status)
                out = pending_trimmed()
                out['error'] = 'auth-failed'
                return self._send(200, out)
            log('SYNC get failed status=%s' % e.status)
            if cached is not None:
                return self._send(200, cached)
            return self._send(502, {'paired': True, 'error': 'backend-error',
                                    'episodes': {}})
        except Exception as e:
            log('SYNC get error %s' % type(e).__name__)
            if cached is not None:
                return self._send(200, cached)
            return self._send(502, {'paired': True,
                                    'error': 'backend-unreachable',
                                    'episodes': {}})
        trimmed = trim_sync(version, state)
        with _lock:
            _sync_cache['at'] = now
            _sync_cache['trimmed'] = trimmed
        return self._send(200, trimmed)

    def _sync_update(self):
        body = self._read_json(16384)
        update = sanitize_update(body)
        if update is None:
            return self._send(400, {'error': 'bad-update'})
        at = now_ms()
        token_rec = load_token()
        if not token_rec or _auth_failed['flag']:
            with _lock:
                pending = load_pending()
                pending.append(dict(update, _at=at,
                                    _deviceId='wavec-tv-pending'))
                save_pending(pending)
            log('SYNC update queued pending=%d' % len(pending))
            return self._send(200, pending_trimmed())
        try:
            version, state = fetch_sync_doc(token_rec['token'])
            # Flush anything queued while unpaired/auth-failed first.
            pending = load_pending()
            for u in pending:
                apply_update(state, u, u.get('_at') or at,
                             token_rec['principalId'])
            apply_update(state, update, at, token_rec['principalId'])
            version, state = put_sync_doc(token_rec['token'], state)
            if pending:
                with _lock:
                    save_pending([])
        except BackendError as e:
            if e.status in (401, 403):
                _auth_failed['flag'] = True
                log('SYNC update auth failed status=%s' % e.status)
            else:
                log('SYNC update failed status=%s' % e.status)
            with _lock:  # never lose the update
                pending = load_pending()
                pending.append(dict(update, _at=at,
                                    _deviceId='wavec-tv-pending'))
                save_pending(pending)
            return self._send(200, pending_trimmed())
        except Exception as e:
            log('SYNC update error %s (queued)' % type(e).__name__)
            with _lock:
                pending = load_pending()
                pending.append(dict(update, _at=at,
                                    _deviceId='wavec-tv-pending'))
                save_pending(pending)
            return self._send(200, pending_trimmed())
        trimmed = trim_sync(version, state)
        with _lock:
            _sync_cache['at'] = time.time()
            _sync_cache['trimmed'] = trimmed
        log('SYNC update ok episodes=%d' % len(trimmed['episodes']))
        return self._send(200, trimmed)


_recent_refreshing = threading.Lock()


def _refresh_recent():
    if not _recent_refreshing.acquire(blocking=False):
        return
    try:
        result = build_recent()
        if result['episodes']:
            with _lock:
                _recent_cache['at'] = time.time()
                _recent_cache['body'] = result
            log('RECENT refreshed %d episodes' % len(result['episodes']))
    except Exception as e:
        log('RECENT refresh failed %s' % type(e).__name__)
    finally:
        _recent_refreshing.release()


def _recent_loop():
    while True:
        time.sleep(600)
        _refresh_recent()


def _prewarm_recent():
    try:
        result = build_recent()
        if result['episodes']:
            with _lock:
                _recent_cache['at'] = time.time()
                _recent_cache['body'] = result
            log('RECENT prewarmed %d episodes' % len(result['episodes']))
    except Exception as e:
        log('RECENT prewarm failed %s' % type(e).__name__)


if __name__ == '__main__':
    log('START %s:%d paired=%s' % (HOST, PORT, bool(load_token())))
    threading.Thread(target=_prewarm_recent, daemon=True).start()
    threading.Thread(target=_recent_loop, daemon=True).start()
    ThreadingHTTPServer((HOST, PORT), H).serve_forever()
