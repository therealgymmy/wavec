#!/usr/bin/env python3
"""VM-runnable mirror tests for WaveC Watch pure logic.

No Swift toolchain on the VM, so this mirrors the algorithms in
WatchApp/PureLogic.swift and WatchApp/SyncMerge.swift line-for-line
enough to catch logic errors in the *design*; the Swift XCTest suites
in Tests/ are the source of truth and must pass in the Mac phase.
Fixtures mirror Tests/*.swift and wavec-app
tests/podcast-sync.test.ts.

Run: python3 Tools/test_pure_logic.py
"""
import re
import sys
from urllib.parse import urlparse, parse_qs

FAILURES = []

def check(name, got, want):
    if got != want:
        FAILURES.append(f"{name}: got {got!r}, want {want!r}")
        print(f"FAIL {name}: got {got!r}, want {want!r}")
    else:
        print(f"ok   {name}")

# ---- PairingCode.normalize mirror ----
ALPHABET = set("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

def normalize_code(raw):
    chars = []
    for ch in raw.upper():
        if ch in "- \t\n":
            continue
        chars.append({"O": "0", "I": "1", "L": "1"}.get(ch, ch))
    if len(chars) != 10 or any(c not in ALPHABET for c in chars):
        return None
    return "".join(chars[:5]) + "-" + "".join(chars[5:])

check("code plain", normalize_code("ABCDE-FGHJK"), "ABCDE-FGHJK")
check("code lower+space", normalize_code("abcde fghjk"), "ABCDE-FGHJK")
check("code lookalikes", normalize_code("OIL01-23456"), "01101-23456")
check("code 9 chars", normalize_code("ABCDE-FGHJ"), None)
check("code 11 chars", normalize_code("ABCDE-FGHJKM"), None)
check("code U excluded", normalize_code("ABCDE-FGHJU"), None)

# ---- BackendURL.validate mirror ----
def validate_backend_url(raw):
    raw = raw.strip()
    if "://" not in raw and re.fullmatch(
            r"[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?)+(:[0-9]{1,5})?", raw):
        raw = "https://" + raw.lower()
    p = urlparse(raw)
    if not p.hostname or p.username or p.password or p.query or p.fragment:
        return None
    local = p.hostname in ("localhost", "127.0.0.1")
    if p.scheme != "https" and not (local and p.scheme == "http"):
        return None
    port = f":{p.port}" if p.port else ""
    return f"{p.scheme}://{p.hostname}{port}{p.path.rstrip('/')}"

check("url ok", validate_backend_url("https://music.example.com/"),
      "https://music.example.com")
check("url http rejected", validate_backend_url("http://music.example.com"), None)
check("url creds rejected",
      validate_backend_url("https://user:pass@music.example.com"), None)
check("url query rejected",
      validate_backend_url("https://music.example.com/?d=watch"), None)
check("url bare handle", validate_backend_url("music.example.com"),
      "https://music.example.com")
check("url localhost", validate_backend_url("http://localhost:8787/"),
      "http://localhost:8787")

# ---- SignedURL.needsResign mirror ----
def needs_resign(url, now_s, margin=600):
    if not url:
        return True
    exp = parse_qs(urlparse(url).query).get("exp", [None])[0]
    if exp is None:
        return True
    return float(exp) / 1000 - now_s < margin

NOW = 1_700_000_000
check("sign fresh", needs_resign(
    "https://x/v2/media/t.mp3?pid=p&exp=1700043200000&sig=s", NOW), False)
check("sign stale", needs_resign(
    "https://x/v2/media/t.mp3?pid=p&exp=1700000300000&sig=s", NOW), True)
check("sign none", needs_resign(None, NOW), True)
check("sign no exp", needs_resign("https://x/t.mp3", NOW), True)

# ---- CachePolicy mirrors ----
def evictions(files, budget):
    total = sum(f["bytes"] for f in files)
    if total <= budget:
        return []
    cands = sorted(
        (f for f in files if not f["protected"]),
        key=lambda f: (not f["played"], f["last"] or 0))
    out = []
    for f in cands:
        if total <= budget:
            break
        out.append(f["id"])
        total -= f["bytes"]
    return out

FILES = [
    {"id": "played-old", "bytes": 100, "last": 1000, "played": True, "protected": False},
    {"id": "played-new", "bytes": 100, "last": 2000, "played": True, "protected": False},
    {"id": "unplayed", "bytes": 100, "last": 1000, "played": False, "protected": False},
    {"id": "protected", "bytes": 100, "last": 1000, "played": True, "protected": True},
]
check("evict none", evictions(FILES, 400), [])
check("evict played first", evictions(FILES, 250), ["played-old", "played-new"])
check("evict protected survives", evictions(FILES, 50),
      ["played-old", "played-new", "unplayed"])

def download_plan(order, sizes, downloaded, current, budget, assumed=7_000_000):
    seen, projected, todo, skipped = set(), current, [], []
    for tid in order:
        if tid in seen or tid in downloaded:
            seen.add(tid)
            continue
        seen.add(tid)
        size = sizes.get(tid, assumed)
        if projected + size <= budget:
            todo.append(tid)
            projected += size
        else:
            skipped.append(tid)
    return todo, skipped

check("plan budget+dedupe",
      download_plan(["a", "b", "a", "c", "d"],
                    {"a": 100, "b": 100, "c": 100, "d": 100},
                    {"b"}, 100, 350),
      (["a", "c"], ["d"]))

# ---- SyncMerge mirror (core semantics) ----
def newer(a, b):
    if a is None:
        return b
    if b is None:
        return a
    if a["at"] != b["at"]:
        return a if a["at"] > b["at"] else b
    return a if a["deviceId"] >= b["deviceId"] else b

def merge(a, b):
    shows = {}
    for sid in set(a["shows"]) | set(b["shows"]):
        x, y = a["shows"].get(sid), b["shows"].get(sid)
        winner = dict(newer(x, y))
        winner["seenEpisodeIds"] = sorted(
            set((x or {}).get("seenEpisodeIds", []))
            | set((y or {}).get("seenEpisodeIds", [])))[-150:]
        checked = max((x or {}).get("lastCheckedAt") or 0,
                      (y or {}).get("lastCheckedAt") or 0)
        winner["lastCheckedAt"] = checked or None
        shows[sid] = winner
    episodes = {}
    for eid in set(a["episodes"]) | set(b["episodes"]):
        x, y = a["episodes"].get(eid), b["episodes"].get(eid)

        def field_newer(xs, ys):
            if x is None:
                return y
            if y is None:
                return x
            xa = xs if xs is not None else x["at"]
            ya = ys if ys is not None else y["at"]
            if xa != ya:
                return x if xa > ya else y
            return x if x["deviceId"] >= y["deviceId"] else y

        pw = y if (x or {}).get("played") is None else \
            x if (y or {}).get("played") is None else \
            field_newer(x.get("playedAt"), y.get("playedAt"))
        gw = y if (x or {}).get("progressSec") is None else \
            x if (y or {}).get("progressSec") is None else \
            field_newer(x.get("progressAt"), y.get("progressAt"))
        stamp = newer(x, y)
        episodes[eid] = {
            "at": stamp["at"], "deviceId": stamp["deviceId"],
            "played": (pw or {}).get("played"),
            "progressSec": (gw or {}).get("progressSec"),
            "playedAt": (pw.get("playedAt") or pw["at"]) if pw else None,
            "progressAt": (gw.get("progressAt") or gw["at"]) if gw else None,
        }
    return {
        "version": 2, "shows": shows, "episodes": episodes,
        "mergedSeedIds": sorted(set(a["mergedSeedIds"]) | set(b["mergedSeedIds"])),
        "lastPlayed": newer(a["lastPlayed"], b["lastPlayed"]),
        "speed": newer(a["speed"], b["speed"]),
    }

def migrate(local, device, now):
    shows = {s["id"]: {"at": now, "deviceId": device, "subscribed": True,
                       "feedUrl": s["feedUrl"], "title": s["title"],
                       "author": s["author"], "seenEpisodeIds": [],
                       "lastCheckedAt": None}
             for s in local["shows"]}
    episodes = {eid: {"at": now, "deviceId": device, "played": True}
                for eid in local["playedIds"]}
    for eid, sec in local["progress"].items():
        episodes.setdefault(eid, {"at": now, "deviceId": device})
        episodes[eid]["progressSec"] = sec
    return {"version": 2, "shows": shows, "episodes": episodes,
            "mergedSeedIds": [], "lastPlayed": None,
            "speed": {"at": now, "deviceId": device, "value": local["speed"]}}

def show(sid):
    return {"id": sid, "title": f"Show {sid}", "author": "A",
            "feedUrl": f"https://x/{sid}"}

T = 1_797_714_000_000
server = migrate({"shows": [show("s1"), show("s2")], "playedIds": ["e1"],
                  "progress": {}, "speed": 1}, "phone-a", T)
fresh = migrate({"shows": [], "playedIds": [], "progress": {}, "speed": 1},
                "watch-b", T + 1000)
candidate = merge(server, fresh)
check("first-sync union s1", candidate["shows"]["s1"]["subscribed"], True)
check("first-sync union s2", candidate["shows"]["s2"]["subscribed"], True)
check("first-sync union played", candidate["episodes"]["e1"]["played"], True)

# Field-level LWW: newer progress must not erase older played flag.
a = migrate({"shows": [], "playedIds": ["e1"], "progress": {}, "speed": 1},
            "a", T)
b = migrate({"shows": [], "playedIds": [], "progress": {"e1": 44},
             "speed": 2}, "b", T + 2000)
m = merge(a, b)
check("field LWW played kept", m["episodes"]["e1"]["played"], True)
check("field LWW progress kept", m["episodes"]["e1"]["progressSec"], 44)
check("merge commutative", merge(a, b), merge(b, a))

# Tombstone wins when newer.
tomb = migrate({"shows": [show("s1")], "playedIds": [], "progress": {},
                "speed": 1}, "a", T)
tomb["shows"]["s1"].update(subscribed=False, at=T + 5000)
check("tombstone wins",
      merge(server, tomb)["shows"]["s1"]["subscribed"], False)


# ---- DownloadSyncLogic mirror (build 3) ----
def is_urgent_sync(downloaded, total, missing, explicit):
    if explicit:
        return missing > 0
    if missing <= 0:
        return False
    if downloaded == 0:
        return True
    if total > 0 and missing * 2 > total:
        return True
    return missing > 3

check("urgent first sync", is_urgent_sync(0, 58, 58, False), True)
check("urgent most missing", is_urgent_sync(23, 58, 35, False), True)
check("urgent >3 missing", is_urgent_sync(54, 58, 4, False), True)
check("topup 3", is_urgent_sync(55, 58, 3, False), False)
check("topup 1", is_urgent_sync(57, 58, 1, False), False)
check("explicit topup urgent", is_urgent_sync(57, 58, 1, True), True)
check("explicit none missing", is_urgent_sync(58, 58, 0, True), False)

def snapshot(downloaded, total, disk, total_bytes, inflight, active, queued):
    total = max(0, total)
    downloaded = min(max(0, downloaded), total) if total > 0 else max(0, downloaded)
    progress = max(0, disk) + max(0, inflight)
    if total_bytes > 0:
        progress = min(progress, total_bytes)
    if total_bytes > 0:
        fraction = min(1, max(0, progress / total_bytes))
    elif total > 0:
        fraction = min(1, downloaded / total)
    else:
        fraction = 0
    return {"downloaded": downloaded, "missing": max(0, total - downloaded),
            "progressBytes": progress, "percent": round(fraction * 100)}

snap = snapshot(23, 58, 151_000_000, 386_000_000, 0, 2, 33)
check("snap missing", snap["missing"], 35)
check("snap percent 39", snap["percent"], 39)
check("snap inflight cap",
      snapshot(57, 58, 380_000_000, 386_000_000, 20_000_000, 1, 0)["percent"], 100)
check("snap counts fallback", snapshot(29, 58, 0, 0, 0, 0, 29)["percent"], 50)
check("snap stale clamp", snapshot(60, 58, 400_000_000, 386_000_000, 0, 0, 0),
      {"downloaded": 58, "missing": 0, "progressBytes": 386_000_000, "percent": 100})

def sync_state(total, downloaded, active, queued, has_error):
    if total > 0 and downloaded >= total:
        return "complete"
    if active > 0:
        return "downloading"
    if queued > 0:
        return "waiting"
    if has_error:
        return "error"
    return "idle"

check("state complete", sync_state(58, 58, 0, 0, True), "complete")
check("state downloading", sync_state(58, 23, 2, 33, False), "downloading")
check("state waiting", sync_state(58, 23, 0, 35, True), "waiting")
check("state error", sync_state(58, 23, 0, 0, True), "error")
check("state idle", sync_state(58, 23, 0, 0, False), "idle")
check("state no library", sync_state(0, 0, 0, 0, False), "idle")

def retry_delay(failure):
    return {1: 5, 2: 30, 3: 120}.get(failure)

check("retry delays", [retry_delay(i) for i in (1, 2, 3, 4, 0)],
      [5, 30, 120, None, None])

def parse_descriptor(raw):
    if raw is None:
        return None
    parts = raw.split("|", 3)
    if len(parts) not in (3, 4):
        return None
    kind, jid, fname = parts[0], parts[1], parts[2]
    if kind not in ("music", "episode") or not jid or not fname or "/" in fname:
        return None
    expected = 0
    if len(parts) == 4:
        try:
            expected = int(parts[3])
        except ValueError:
            return None
        if expected < 0:
            return None
    return (kind, jid, fname, expected)

check("desc roundtrip", parse_descriptor("music|t1|t1.mp3|6655172"),
      ("music", "t1", "t1.mp3", 6655172))
check("desc legacy b2", parse_descriptor("music|t9|t9.mp3"),
      ("music", "t9", "t9.mp3", 0))
check("desc episode", parse_descriptor("episode|ep-s1-abc|ep-s1-abc.mp3|0"),
      ("episode", "ep-s1-abc", "ep-s1-abc.mp3", 0))
for bad in (None, "", "music|t1", "video|t1|t1.mp4|10", "music||t1.mp3|10",
            "music|t1|../t1.mp3|10", "music|t1|t1.mp3|-5",
            "music|t1|t1.mp3|abc"):
    check(f"desc reject {bad!r}", parse_descriptor(bad), None)

def should_emit(last_percent, last_at, now, percent, force=False):
    if force:
        return True
    if last_percent is None or last_at is None:
        return True
    if abs(percent - last_percent) >= 10:
        return True
    return percent != last_percent and now - last_at >= 60

check("emit first", should_emit(None, None, 0, 0), True)
check("emit forced", should_emit(39, 0, 0, 39, True), True)
check("emit +10", should_emit(39, 0, 5, 49), True)
check("emit throttled", should_emit(39, 0, 30, 42), False)
check("emit after 60s", should_emit(39, 0, 61, 42), True)
check("emit no move", should_emit(39, 0, 3600, 39), False)
check("telemetry kind", ["music" if k == "music" else "podcast"
                         for k in ("music", "episode")],
      ["music", "podcast"])

# QueueLogic mirror (shuffle/repeat/cover/play-state, build 4)
def next_repeat_raw(raw): return (raw + 1) % 3
def next_index(current, count, repeat_raw):
    if count <= 0 or current < 0 or current >= count: return None
    if repeat_raw == 2: return None
    if current + 1 < count: return current + 1
    if repeat_raw == 1: return 0
    return None
def unshuffle_upcoming(queue, current, original):
    if current < 0 or current >= len(queue): return list(queue)
    prefix, upcoming = queue[:current+1], queue[current+1:]
    rank = {}
    for i, x in enumerate(original): rank.setdefault(x, i)
    known = sorted([x for x in upcoming if x in rank], key=lambda x: rank[x])
    extras = [x for x in upcoming if x not in rank]
    return prefix + known + extras
def cover_index(keys):
    for i, k in enumerate(keys):
        if k: return i
    return None
def derive_is_playing(intent, raw, since_resume=None):
    if raw == 2: return True
    if raw == 0:
        return bool(intent and since_resume is not None and since_resume < 0.75)
    return intent
def corner_label(title, max_chars=10):
    t = title.strip()
    if len(t) <= max_chars:
        return t
    base = t
    words = t.split(" ")
    if len(words) > 1 and len(words[0]) <= 3:
        rest = " ".join(words[1:])
        if len(rest) >= 6:
            base = rest
    if len(base) <= max_chars:
        return base
    prefix = base[:max_chars-1]
    space = prefix.rfind(" ")
    if space >= 6 and space + 1 < len(base) and base[space+1] != " ":
        return prefix[:space] + "\u2026"
    return prefix.strip() + "\u2026"

check("repeat cycle", [next_repeat_raw(i) for i in (0,1,2)], [1,2,0])
check("next mid", [next_index(0,3,r) for r in (0,1,2)], [1,1,None])
check("next end", [next_index(2,3,r) for r in (0,1,2)], [None,0,None])
check("next empty", next_index(0,0,1), None)
check("unshuffle", unshuffle_upcoming(["a","c","e","b","d"],1,["a","b","c","d","e"]),
      ["a","c","b","d","e"])
check("unshuffle extras", unshuffle_upcoming(["a","x","c","b"],0,["a","b","c"]),
      ["a","b","c","x"])
check("cover skip", cover_index([None,"","art/b.jpg"]), 2)
check("cover none", cover_index([None,""]), None)
check("icon external pause", derive_is_playing(True,0), False)
check("icon external pause late", derive_is_playing(True,0,10), False)
check("icon stale paused after resume", derive_is_playing(True,0,0.2), True)
check("icon external pause after grace", derive_is_playing(True,0,2.0), False)
check("icon playing wins", derive_is_playing(False,2), True)
check("icon waiting intent", [derive_is_playing(True,1),derive_is_playing(False,1)],
      [True,False])
check("corner label short", corner_label("WaveC"), "WaveC")
check("corner label trunc", corner_label("Let Christmas Find You (Special)"),
      "Christmas\u2026")
check("corner label the", corner_label("The Agents Are Coming"), "Agents\u2026")
check("corner label len", len(corner_label("x"*80)) <= 10, True)


# ---- Build 7 artwork cache / volume / navigation mirrors ----
def artwork_evictions(files, cap, protected=None):
    total = sum(max(0, f[1]) for f in files)
    if total <= cap:
        return []
    cands = sorted((f for f in files if f[0] != protected),
                   key=lambda f: (f[2], f[0]))
    out = []
    for name, size, _ in cands:
        if total <= cap:
            break
        out.append(name)
        total -= max(0, size)
    return out

ART = [("new.jpg", 100, 300), ("old.jpg", 100, 100), ("mid.jpg", 100, 200)]
check("art evict none", artwork_evictions(ART, 300), [])
check("art evict lru", artwork_evictions(ART, 250), ["old.jpg"])
check("art evict cap", artwork_evictions(ART, 100), ["old.jpg", "mid.jpg"])
check("art evict protected",
      artwork_evictions(ART, 100, protected="old.jpg"),
      ["mid.jpg", "new.jpg"])

def should_prefetch(missing, active, force=False):
    if force:
        return True
    if missing <= 3:
        return True
    return active <= 0

check("prefetch complete", should_prefetch(0, 0), True)
check("prefetch topup", should_prefetch(3, 2), True)
check("prefetch queued sync", should_prefetch(40, 0), True)
check("prefetch defer active sync", should_prefetch(40, 2), False)
check("prefetch force", should_prefetch(40, 2, force=True), True)

import math
def vol_clamp(v):
    return 1 if not math.isfinite(v) else min(max(v, 0), 1)
def vol_percent(v):
    return round(vol_clamp(v) * 100)
def vol_effective(gain, system):
    return vol_clamp(gain) * vol_clamp(system)
def vol_stepped(v, step):
    return vol_clamp(round(vol_clamp(v) + step, 2))
def vol_symbol(gain):
    g = vol_clamp(gain)
    return ("speaker.slash.fill" if g <= 0.001 else
            "speaker.wave.1.fill" if g < 0.5 else "speaker.wave.2.fill")

check("vol clamp", [vol_clamp(-1), vol_clamp(2), vol_clamp(float("nan"))],
      [0, 1, 1])
check("vol percent", [vol_percent(0), vol_percent(0.654), vol_percent(1)],
      [0, 65, 100])
check("vol effective", round(vol_effective(0.65, 0.8), 4), 0.52)
check("vol step", [vol_stepped(0.95, 0.1), vol_stepped(0.05, -0.1),
                   vol_stepped(0.65, 0.1)], [1, 0, 0.75])
check("vol symbol", [vol_symbol(0), vol_symbol(0.3), vol_symbol(0.8)],
      ["speaker.slash.fill", "speaker.wave.1.fill",
       "speaker.wave.2.fill"])

def page_after_swipe(current, root, x, y=0, edge=True):
    # Build 17 zone-locked: home pages only from edge origin;
    # content drags belong to the list (row swipe actions).
    if current == "home" and not edge:
        return current
    if abs(x) < 44 or abs(x) < abs(y) * 1.35:
        return current
    if current == "home":
        if not root:
            return "home"
        return "nowPlaying" if x > 0 else "settings"
    if current == "nowPlaying":
        return "home" if x < 0 else "nowPlaying"
    return "home" if x > 0 else "settings"

check("nav swipe right np", page_after_swipe("home", True, 80), "nowPlaying")
check("nav swipe left settings", page_after_swipe("home", True, -80), "settings")
check("nav np back", page_after_swipe("nowPlaying", True, -80), "home")
check("nav np no beyond", page_after_swipe("nowPlaying", True, 80), "nowPlaying")
check("nav settings back", page_after_swipe("settings", True, 80), "home")
check("nav settings no beyond", page_after_swipe("settings", True, -80), "settings")
check("nav detail back native", page_after_swipe("home", False, 80), "home")
check("nav detail actions native", page_after_swipe("home", False, -80), "home")
check("nav short drag", page_after_swipe("home", True, 20), "home")
check("nav vertical scroll", page_after_swipe("home", True, 60, 80), "home")
check("nav content drag no page", page_after_swipe("home", True, -200, edge=False), "home")
check("nav content drag right no page", page_after_swipe("home", True, 200, edge=False), "home")
check("nav np back anywhere", page_after_swipe("nowPlaying", True, -80, edge=False), "home")

def landing(has_queue, from_complication):
    return "nowPlaying" if has_queue else "home"
check("landing queue", landing(True, True), "nowPlaying")
check("landing idle complication", landing(False, True), "home")
check("landing idle launch", landing(False, False), "home")

def same_item(cur_id, cur_mode, tap_id, tap_mode):
    return cur_id is not None and cur_id == tap_id and cur_mode == tap_mode
check("same track", same_item("t3", "music", "t3", "music"), True)
check("diff track", same_item("t3", "music", "t4", "music"), False)
check("same id diff mode", same_item("x", "music", "x", "podcast"), False)
check("no current", same_item(None, "idle", "t3", "music"), False)

# Build 17: row-claim gesture deleted; explicit Play resumes
# a paused loaded episode.
def should_resume_loaded(force, playing):
    return force and not playing
check("resume force paused", should_resume_loaded(True, False), True)
check("resume force playing", should_resume_loaded(True, True), False)
check("resume tap paused", should_resume_loaded(False, False), False)

print()
if FAILURES:
    print(f"{len(FAILURES)} FAILURES")
    sys.exit(1)
print("ALL MIRROR TESTS PASSED")
