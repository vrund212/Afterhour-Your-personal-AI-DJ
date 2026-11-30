"""Afterhours AI DJ - local server (Python standard library; faster-whisper is optional).

Serves an allow-list of app files and provides:
  POST /api/plan                    brief -> DJ plan (Claude if credentials are available, else rule planner)
  GET  /api/config                  which optional sources / features are available
  GET  /api/audius/...              proxy to the free Audius catalog API
  GET  /api/jamendo/search?query=   Jamendo (Creative Commons) search; needs JAMENDO_CLIENT_ID
  GET  /api/stream/<id>             full audio for an Audius id or J<jamendo id> (cached in .cache/)
  GET  /api/lyrics?title=&artist=   LRCLIB lookup (cached)
  GET  /api/local                   your songs in music/ (language folders, hits, ID3 tags)
  GET  /api/localfile/<id>          one of those songs;  /api/localart/<id>  its embedded cover
  GET/POST /api/analysis/<key>      analysis cache (.cache/<key>.json)
  GET/POST /api/transcribe/<id>     word timestamps with faster-whisper (optional), cached as .cache/<key>.words.json

Run:  python server.py 8081   then open http://localhost:8081
"""
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, urlunsplit, parse_qs, urlencode
from urllib.request import Request, urlopen
from pathlib import Path
import hashlib
import json
import os
import queue
import re
import sys
import threading

ROOT = Path(__file__).resolve().parent
CACHE = ROOT / ".cache"
CACHE.mkdir(exist_ok=True)
MUSIC = ROOT / "music"
MUSIC.mkdir(exist_ok=True)
AUDIO_EXT = {".mp3", ".m4a", ".aac", ".wav", ".ogg", ".oga", ".flac", ".opus", ".webm"}
AUDIO_MIME = {".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".aac": "audio/aac", ".wav": "audio/wav", ".ogg": "audio/ogg",
              ".oga": "audio/ogg", ".flac": "audio/flac", ".opus": "audio/ogg", ".webm": "audio/webm"}
APP = "AfterhoursDJ"
UA = {"User-Agent": "AfterhoursDJ/3.0"}
MAX_TRACK_BYTES = 40 * 1024 * 1024
JAMENDO_ID = os.environ.get("JAMENDO_CLIENT_ID", "").strip()
CACHE_LIMIT_MB = int(os.environ.get("DJ_CACHE_MB", "2048"))
STATIC = {"/index.html", "/lab.html", "/styles.css", "/live.css", "/languages.json"}
STATIC_RE = re.compile(r"^/js/[A-Za-z0-9_-]+\.js$")
KEY_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def fetch(url, timeout=20):
    with urlopen(Request(url, headers=UA), timeout=timeout) as r:
        return r.read(), r.status, r.headers.get("Content-Type", "application/json")


def load_languages():
    try:
        data = json.loads((ROOT / "languages.json").read_text(encoding="utf-8"))
        return {k: v for k, v in data.items() if not k.startswith("_")}
    except (OSError, ValueError):
        return {}


LANGS = load_languages()
LANG_ALIASES = {}
for _name, _l in LANGS.items():
    for _a in [_name, *_l.get("aliases", []), *_l.get("codes", [])]:
        LANG_ALIASES[_a.lower()] = _name


def lang_name(word):
    return LANG_ALIASES.get((word or "").strip().lower(), "")


# --------------------------------------------------------------------------- planner
GENRES = {
    # keyword: (search terms, bpm low, bpm high)
    "deep house": (["deep house"], 118, 124), "tech house": (["tech house"], 124, 128), "afro house": (["afro house"], 118, 124),
    "house": (["house"], 120, 126), "techno": (["techno"], 126, 136), "amapiano": (["amapiano"], 110, 115),
    "afrobeats": (["afrobeats"], 98, 112), "afrobeat": (["afrobeats"], 98, 112), "hip hop": (["hip hop"], 85, 100),
    "hip-hop": (["hip hop"], 85, 100), "rap": (["rap"], 85, 100), "trap": (["trap"], 130, 150), "r&b": (["r&b", "rnb"], 70, 100),
    "rnb": (["rnb"], 70, 100), "soul": (["soul"], 80, 110), "pop": (["pop"], 100, 124), "dance": (["dance", "edm"], 120, 128),
    "edm": (["edm"], 124, 130), "disco": (["disco", "nu disco"], 115, 124), "funk": (["funk"], 100, 118),
    "bollywood": (["bollywood", "hindi"], 95, 125), "bhangra": (["bhangra", "punjabi"], 95, 110), "reggaeton": (["reggaeton"], 88, 100),
    "latin": (["latin", "reggaeton"], 90, 110), "dancehall": (["dancehall"], 90, 105), "drum and bass": (["drum and bass", "dnb"], 168, 176),
    "dnb": (["dnb"], 168, 176), "dubstep": (["dubstep"], 138, 142), "lofi": (["lofi"], 70, 90), "lo-fi": (["lofi"], 70, 90),
    "chill": (["chill", "chillout"], 85, 110), "ambient": (["ambient"], 70, 100), "jazz": (["jazz"], 80, 120), "rock": (["rock"], 100, 140),
    "trance": (["trance"], 132, 140), "garage": (["uk garage"], 128, 134), "synthwave": (["synthwave"], 90, 118),
}
MOODS = {
    "warm": "warm", "sunset": "sunset", "golden": "sunset", "chill": "chill", "mellow": "chill",
    "dark": "dark", "hypnotic": "hypnotic", "joyful": "happy", "happy": "happy", "party": "party",
    "romantic": "romantic", "love": "romantic", "sad": "melancholy", "energetic": "energetic",
    "hype": "energetic", "groovy": "groovy", "soulful": "soulful", "late-night": "night", "night": "night",
}
STOP = set("""a an the and or but with into from for of to in on at by is are be it this that
then than very more most some any all over under start build keep mix make set play songs song music
track tracks vibe vibes feel feeling like want need night please just only also clean lyrics
explicit energy energetic high slowly steady build building mixed mostly""".split())
CROWD = re.compile(r"\b(hits?|famous|popular|crowd[- ]?pleasers?|sing[- ]?alongs?|anthems?|bangers?|classics?|wedding|sangeet|top ?40)\b")


def lang_terms(language):
    terms = []
    for lang in re.split(r"[,/&]|\band\b", language.lower()):
        lang = lang.strip()
        name = lang_name(lang) or lang
        if lang and name != "english":
            terms += LANGS.get(name, {}).get("terms") or [lang]
    return list(dict.fromkeys(terms))


ENERGY_RANGE = {"easy": (0.25, 0.6), "balanced": (0.35, 0.95), "high": (0.75, 1.0)}


def energy_curve(kind, slots):
    lo, hi = ENERGY_RANGE.get(kind, ENERGY_RANGE["balanced"])
    out = []
    for i in range(slots):
        x = i / max(1, slots - 1)
        if kind == "easy":
            e = lo + (hi - lo) * x
        elif kind == "high":
            e = hi - (hi - lo) * 0.5 * abs(x - 0.6)
        else:  # build to a peak ~75% through, then ease off slightly
            e = lo + (hi - lo) * (x / 0.75 if x <= 0.75 else 1 - (x - 0.75) * 0.8)
        out.append(round(max(0, min(1, e)), 2))
    return out


def rule_plan(brief, language, energy, minutes):
    text = f" {brief.lower()} "
    genres, queries, lo, hi = [], [], [], []
    for key, (terms, a, b) in GENRES.items():
        if re.search(r"(?<![a-z])" + re.escape(key) + r"(?![a-z])", text) and not any(key in g for g in genres):
            genres.append(key)
            queries.extend(terms)
            lo.append(a)
            hi.append(b)
    moods = sorted({v for k, v in MOODS.items() if k in text})
    words = [w for w in re.findall(r"[a-zÀ-￿']+", text) if len(w) > 3 and w not in STOP]
    genre_words = {w for g in GENRES for w in g.split()}
    themes = [w for w in dict.fromkeys(words) if w not in genre_words][:10]
    if not queries:
        queries = [" ".join(themes[:3]) or "dance"] + themes[:3]
    lang = language.strip()
    terms = lang_terms(lang)
    if terms:  # language first: its own words, then language x genre, then the plain genres
        queries = terms[:5] + [f"{terms[0]} {q}" for q in queries[:2] if q not in terms[0] and terms[0] not in q] + queries[:2]
    if moods:
        queries += [f"{moods[0]} {g}" for g in (genres[:2] or [""])]
    bpm = [min(lo) if lo else 95, max(hi) if hi else 128]
    slots = max(6, int(minutes) // 4)
    return {
        "source": "rules",
        "summary": f"{', '.join(genres) or 'open-format'} set, {energy} energy, {bpm[0]}-{bpm[1]} BPM" + (f", {lang}" if lang else ""),
        "queries": list(dict.fromkeys(q.strip() for q in queries if q.strip()))[:10],
        "langTerms": terms, "genres": genres, "moods": moods, "bpm": bpm,
        "energyCurve": energy_curve(energy, slots), "language": lang,
        "avoidExplicit": bool(re.search(r"clean|no explicit|family|kids|wedding|office|school", text)),
        "crowdPleasers": bool(CROWD.search(text)), "themes": themes,
    }


PLAN_SCHEMA = {
    "type": "object", "additionalProperties": False,
    "required": ["summary", "queries", "genres", "moods", "bpm_low", "bpm_high", "avoidExplicit", "crowdPleasers", "themes"],
    "properties": {
        "summary": {"type": "string"}, "queries": {"type": "array", "items": {"type": "string"}},
        "genres": {"type": "array", "items": {"type": "string"}}, "moods": {"type": "array", "items": {"type": "string"}},
        "bpm_low": {"type": "integer"}, "bpm_high": {"type": "integer"}, "avoidExplicit": {"type": "boolean"},
        "crowdPleasers": {"type": "boolean"}, "themes": {"type": "array", "items": {"type": "string"}},
    },
}


def claude_plan(brief, language, energy, minutes):
    """Ask Claude to interpret the brief. Returns None if Claude isn't configured/available."""
    if os.environ.get("DJ_NO_CLAUDE"):
        return None
    try:
        import anthropic
    except ImportError:
        return None
    try:
        client = anthropic.Anthropic(timeout=30.0, max_retries=1)
        response = client.messages.create(
            model="claude-opus-5-5",
            max_tokens=4000,
            output_config={"effort": "low", "format": {"type": "json_schema", "schema": PLAN_SCHEMA}},
            system=(
                "You are the music director for an AI DJ that searches the Audius and Jamendo catalogs "
                "(independent artists, not major-label hits) plus the user's own music folder. Turn the user's set brief into "
                "search queries and constraints. Queries should be short (1-3 words) genre/mood/style terms "
                "that work as text searches; include the requested language as a word in some queries "
                "when a non-English language is requested (for Hindi, bollywood / desi / hindi remix work better "
                "than the language name alone). Give 5-8 queries. bpm_low/bpm_high is the overall "
                "tempo range the set should move through. themes are 3-10 single lowercase words the lyrics "
                "should ideally touch on. avoidExplicit is true when the event calls for clean lyrics. "
                "crowdPleasers is true when the brief asks for famous songs, hits, sing-alongs or anthems."
            ),
            messages=[{"role": "user", "content": json.dumps({"brief": brief, "languages": language, "energy": energy, "minutes": minutes})}],
        )
        if response.stop_reason != "end_turn":
            return None
        text = next((b.text for b in response.content if b.type == "text"), "")
        data = json.loads(text)
    except Exception as error:  # no credentials, network, refusal, etc. -> rule planner
        print(f"[plan] Claude unavailable, using rule planner: {type(error).__name__}: {error}", flush=True)
        return None
    lo, hi = sorted((int(data["bpm_low"]), int(data["bpm_high"])))
    terms = lang_terms(language)
    return {
        "source": "claude", "summary": data["summary"],
        "queries": list(dict.fromkeys(terms[:4] + [q for q in data["queries"] if q.strip()]))[:10],
        "langTerms": terms, "genres": data["genres"], "moods": data["moods"], "bpm": [max(60, lo), min(200, hi)],
        "energyCurve": energy_curve(energy, max(6, int(minutes) // 4)), "language": language,
        "avoidExplicit": bool(data["avoidExplicit"]), "crowdPleasers": bool(data.get("crowdPleasers")),
        "themes": [t.lower() for t in data["themes"]][:10],
    }


# --------------------------------------------------------------------------- your music library
def _synchsafe(b):
    return (b[0] << 21) | (b[1] << 14) | (b[2] << 7) | b[3]


def _text(body):
    enc, raw = body[0], body[1:]
    codec = {0: "latin-1", 1: "utf-16", 2: "utf-16-be", 3: "utf-8"}.get(enc, "latin-1")
    try:
        return raw.decode(codec, "replace").split("\x00")[0].strip()
    except Exception:
        return ""


def _picture(body, fid):
    enc = body[0]
    if fid == "PIC":
        mime, j = "image/" + body[1:4].decode("latin-1").lower().replace("jpg", "jpeg"), 5
    else:
        end = body.index(b"\0", 1)
        mime, j = body[1:end].decode("latin-1") or "image/jpeg", end + 2
    if enc in (1, 2):  # UTF-16 description ends with a double zero byte
        while j + 1 < len(body) and body[j:j + 2] != b"\0\0":
            j += 2
        j += 2
    else:
        j = body.index(b"\0", j) + 1
    return mime, body[j:]


def read_id3(path, want_pic=False):
    """Minimal ID3v2.2/2.3/2.4 reader: title, artist, album, genre, bpm, key, language, cover."""
    out = {}
    try:
        with open(path, "rb") as f:
            head = f.read(10)
            if len(head) < 10 or head[:3] != b"ID3":
                return out
            ver, data = head[3], f.read(_synchsafe(head[6:10]))
        if head[5] & 0x40 and ver >= 3:
            data = data[(_synchsafe(data[:4]) if ver == 4 else int.from_bytes(data[:4], "big") + 4):]
        idlen, hlen, i = (3, 6, 0) if ver == 2 else (4, 10, 0)
        names = {"TIT2": "title", "TT2": "title", "TPE1": "artist", "TP1": "artist", "TALB": "album", "TAL": "album",
                 "TCON": "genre", "TCO": "genre", "TBPM": "bpm", "TBP": "bpm", "TKEY": "key", "TKE": "key",
                 "TLAN": "lang", "TLA": "lang"}
        while i + hlen <= len(data):
            fid = data[i:i + idlen]
            if not fid.strip(b"\0"):
                break
            raw = data[i + idlen:i + idlen + (3 if ver == 2 else 4)]
            size = int.from_bytes(raw, "big") if ver in (2, 3) else _synchsafe(raw)
            body, i = data[i + hlen:i + hlen + size], i + hlen + size
            fid = fid.decode("latin-1", "replace")
            if fid in names and body:
                out[names[fid]] = _text(body)
            elif fid in ("APIC", "PIC") and body:
                out["has_pic"] = True
                if want_pic and "pic" not in out:
                    out["pic"] = _picture(body, fid)
    except (OSError, ValueError, IndexError):
        pass
    return out


def file_hash(p, size):
    """Content fingerprint: size + first and last 64 KB. Fast even for big libraries."""
    h = hashlib.sha1(str(size).encode())
    with open(p, "rb") as f:
        h.update(f.read(65536))
        if size > 131072:
            f.seek(-65536, 2)
            h.update(f.read(65536))
    return h.hexdigest()[:20]


_library: dict[str, dict] = {}


def scan_library():
    tracks = []
    for p in sorted(MUSIC.rglob("*")):
        if p.suffix.lower() not in AUDIO_EXT or not p.is_file():
            continue
        rel = p.relative_to(MUSIC).as_posix()
        st = p.stat()
        lid = "L" + hashlib.sha1(rel.encode()).hexdigest()[:12]
        item = _library.get(lid)
        if not item or item["_mtime"] != st.st_mtime:
            tags = read_id3(p) if p.suffix.lower() == ".mp3" else {}
            stem = re.sub(r"^\d{1,3}[\s._-]+", "", p.stem).replace("_", " ")
            artist, _, title = stem.partition(" - ") if " - " in stem else ("", "", stem)
            try:
                bpm = float(re.sub(r"[^\d.]", "", tags.get("bpm", "")) or 0) or None
            except ValueError:
                bpm = None
            folders = [x for x in p.parent.relative_to(MUSIC).parts]
            folder_lang = next((lang_name(x) for x in folders if lang_name(x)), "")
            genre = re.sub(r"^\(\d+\)", "", tags.get("genre", ""))
            item = {
                "id": lid, "title": tags.get("title") or title.strip(), "artist": tags.get("artist") or artist.strip(),
                "album": tags.get("album", ""), "genre": genre, "bpm": bpm, "key": tags.get("key", ""),
                "lang": lang_name(tags.get("lang", "")[:3]) or folder_lang,          # ID3 TLAN wins over the folder
                "folder": " ".join(folders), "famous": any(x.lower() in ("hits", "famous") for x in folders) or bool(re.search(r"\b(famous|hits?)\b", genre, re.I)),
                "hasArt": bool(tags.get("has_pic")), "hash": file_hash(p, st.st_size), "_path": p, "_mtime": st.st_mtime,
            }
            _library[lid] = item
        out = {k: v for k, v in item.items() if not k.startswith("_")}
        out["analyzed"] = (CACHE / f"lo-{item['hash']}.json").exists()
        tracks.append(out)
    return tracks


def cache_key(sid):
    """Analysis / transcription cache key for a song id (Audius id, J<jamendo id>, L<local id>)."""
    if sid.startswith("L"):
        item = _library.get(sid) or (scan_library() and _library.get(sid))
        return f"lo-{item['hash']}" if item else None
    if re.fullmatch(r"J\d{1,12}", sid):
        return f"ja-{sid[1:]}"
    if re.fullmatch(r"[A-Za-z0-9]{1,32}", sid):
        return f"au-{sid}"
    return None


def audio_path(sid):
    if sid.startswith("L"):
        item = _library.get(sid) or (scan_library() and _library.get(sid))
        return item["_path"] if item else None
    p = CACHE / f"{sid}.audio"
    return p if p.exists() else None


def trim_cache():
    files = sorted(CACHE.glob("*.audio"), key=lambda f: f.stat().st_mtime)
    total = sum(f.stat().st_size for f in files)
    while files and total > CACHE_LIMIT_MB * 1024 * 1024:
        f = files.pop(0)
        total -= f.stat().st_size
        f.unlink(missing_ok=True)


# --------------------------------------------------------------------------- Jamendo
def jamendo_api(params):
    url = "https://api.jamendo.com/v3.0/tracks/?" + urlencode({"client_id": JAMENDO_ID, "format": "json", **params})
    body, _, _ = fetch(url, timeout=15)
    return json.loads(body).get("results", [])


def jamendo_track(t):
    mi = t.get("musicinfo") or {}
    tags = mi.get("tags") or {}
    return {
        "id": f"J{t['id']}", "title": t.get("name", ""), "artist": t.get("artist_name", ""), "duration": t.get("duration"),
        "genre": " ".join((tags.get("genres") or [])[:2]), "tags": " ".join((tags.get("genres") or []) + (tags.get("vartags") or [])),
        "art": t.get("album_image") or t.get("image") or "", "license": t.get("license_ccurl", ""), "lang": mi.get("lang") or "",
        "vocal": mi.get("vocalinstrumental") or "", "url": t.get("shareurl", ""),
    }


# --------------------------------------------------------------------------- optional Whisper transcription
def whisper_available():
    try:
        import faster_whisper  # noqa: F401
        return True
    except ImportError:
        return False


WHISPER = whisper_available()
_tq: "queue.Queue[tuple]" = queue.Queue()
_tstatus: dict[str, str] = {}
_tthread = None


def _transcriber():
    model = None
    while True:
        key, path, lang = _tq.get()
        _tstatus[key] = "running"
        try:
            if model is None:
                from faster_whisper import WhisperModel
                model = WhisperModel(os.environ.get("DJ_WHISPER_MODEL", "small"), device="cpu", compute_type="int8")
            segments, info = model.transcribe(str(path), word_timestamps=True, language=lang or None, vad_filter=True)
            segs, words = [], []
            for s in segments:
                segs.append({"t": round(s.start, 3), "end": round(s.end, 3), "text": s.text.strip()})
                for w in s.words or []:
                    words.append({"w": w.word.strip(), "t": round(w.start, 3), "end": round(w.end, 3), "p": round(w.probability, 3)})
            (CACHE / f"{key}.words.json").write_text(json.dumps({"language": info.language, "segments": segs, "words": words}), encoding="utf-8")
            _tstatus[key] = "done"
            print(f"[whisper] {key}: {len(words)} words ({info.language})", flush=True)
        except Exception as error:
            _tstatus[key] = f"error: {type(error).__name__}: {error}"
            print(f"[whisper] {key} failed: {error}", flush=True)


# --------------------------------------------------------------------------- handler
class Handler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        line = str(args[0]) if args else ""
        if ("/api/" in line and "/api/transcribe" not in line) or fmt.startswith("code"):
            super().log_message(fmt, *args)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_json(self, obj, status=200):
        body = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def send_bytes(self, data, mime):
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def read_body(self, limit):
        n = int(self.headers.get("Content-Length", 0))
        if n > limit:
            raise ValueError("body too large")
        return self.rfile.read(n)

    def do_POST(self):
        path = urlsplit(self.path).path
        if path == "/api/plan":
            try:
                req = json.loads(self.read_body(100_000) or b"{}")
            except (ValueError, json.JSONDecodeError):
                return self.send_json({"error": "bad json"}, 400)
            args = (str(req.get("brief", ""))[:2000], str(req.get("language", ""))[:200],
                    str(req.get("energy", "balanced")), int(req.get("minutes", 60)))
            return self.send_json(claude_plan(*args) or rule_plan(*args))
        if path.startswith("/api/analysis/"):
            key = path.rsplit("/", 1)[1]
            if not KEY_RE.match(key):
                return self.send_error(400)
            try:
                body = self.read_body(12 * 1024 * 1024)
                json.loads(body)
            except (ValueError, json.JSONDecodeError):
                return self.send_json({"error": "bad analysis"}, 400)
            tmp = CACHE / f"{key}.json.part"
            tmp.write_bytes(body)
            tmp.replace(CACHE / f"{key}.json")
            return self.send_json({"ok": True})
        if path.startswith("/api/transcribe/"):
            return self.transcribe(path.rsplit("/", 1)[1], parse_qs(urlsplit(self.path).query), start=True)
        return self.send_error(404)

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path
        if path.startswith("/api/audius/"):
            q = parts.query + ("&" if parts.query else "") + f"app_name={APP}"
            return self.proxy(urlunsplit(("https", "api.audius.co", "/v1/" + path.removeprefix("/api/audius/"), q, "")))
        if path == "/api/config":
            return self.send_json({"jamendo": bool(JAMENDO_ID), "whisper": WHISPER, "music": str(MUSIC)})
        if path == "/api/jamendo/search":
            return self.jamendo_search(parse_qs(parts.query))
        if path.startswith("/api/stream/"):
            return self.stream(path.removeprefix("/api/stream/"))
        if path == "/api/lyrics":
            return self.lyrics(parse_qs(parts.query))
        if path == "/api/local":
            return self.send_json({"folder": str(MUSIC), "tracks": scan_library()})
        if path.startswith("/api/localfile/") or path.startswith("/api/localart/"):
            return self.local_file(path.split("/")[2], path.rsplit("/", 1)[1])
        if path.startswith("/api/analysis/"):
            key = path.rsplit("/", 1)[1]
            f = CACHE / f"{key}.json"
            if not KEY_RE.match(key) or not f.exists():
                return self.send_json({"found": False}, 404)
            return self.send_bytes(f.read_bytes(), "application/json")
        if path.startswith("/api/transcribe/"):
            return self.transcribe(path.rsplit("/", 1)[1], parse_qs(parts.query), start=False)
        if path == "/":
            path = "/index.html"
        if path in STATIC or STATIC_RE.match(path):  # allow-list: never serve server.py, .cache/ or music/
            self.path = path
            return super().do_GET()
        return self.send_error(404)

    def proxy(self, url):
        try:
            body, status, ctype = fetch(url)
        except HTTPError as error:
            body, status, ctype = error.read(), error.code, "application/json"
        except (URLError, TimeoutError) as error:
            body, status, ctype = json.dumps({"error": str(error)}).encode(), 502, "application/json"
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def jamendo_search(self, qs):
        if not JAMENDO_ID:
            return self.send_json({"configured": False, "data": []})
        try:
            results = jamendo_api({"limit": min(50, int(qs.get("limit", ["40"])[0])), "search": qs.get("query", [""])[0],
                                   "audioformat": "mp32", "include": "musicinfo licenses", "groupby": "artist_id"})
        except Exception as error:
            return self.send_json({"configured": True, "error": str(error), "data": []}, 502)
        return self.send_json({"configured": True, "data": [jamendo_track(t) for t in results]})

    def stream(self, track_id):
        if not re.fullmatch(r"J?[A-Za-z0-9]{1,32}", track_id):
            return self.send_error(400)
        file = CACHE / f"{track_id}.audio"
        with _locks_guard:
            lock = _locks.setdefault(track_id, threading.Lock())
        with lock:  # only download each track once even if requested twice
            if not file.exists():
                try:
                    if track_id.startswith("J") and track_id[1:].isdigit():
                        if not JAMENDO_ID:
                            return self.send_json({"error": "JAMENDO_CLIENT_ID not set"}, 503)
                        res = jamendo_api({"id": track_id[1:], "audioformat": "mp32"})
                        url = res[0]["audio"] if res else None
                        if not url:
                            return self.send_json({"error": "jamendo track not found"}, 404)
                    else:
                        url = f"https://api.audius.co/v1/tracks/{track_id}/stream?app_name={APP}"
                    with urlopen(Request(url, headers=UA), timeout=60) as r:
                        data = r.read(MAX_TRACK_BYTES + 1)
                except (HTTPError, URLError, TimeoutError, ValueError, KeyError) as error:
                    return self.send_json({"error": f"stream failed: {error}"}, 502)
                if len(data) > MAX_TRACK_BYTES or len(data) < 10000:
                    return self.send_json({"error": "track too large or empty"}, 422)
                tmp = file.with_suffix(".part")
                tmp.write_bytes(data)
                tmp.replace(file)
                threading.Thread(target=trim_cache, daemon=True).start()
        self.send_bytes(file.read_bytes(), "audio/mpeg")

    def local_file(self, kind, lid):
        item = _library.get(lid)
        if not item and lid.startswith("L"):
            scan_library()
            item = _library.get(lid)
        if not item or not item["_path"].is_file():
            return self.send_error(404)
        if kind == "localart":
            pic = read_id3(item["_path"], want_pic=True).get("pic")
            if not pic:
                return self.send_error(404)
            mime, data = pic
        else:
            mime, data = AUDIO_MIME.get(item["_path"].suffix.lower(), "application/octet-stream"), item["_path"].read_bytes()
        self.send_bytes(data, mime)

    def transcribe(self, sid, qs, start):
        global _tthread
        key = cache_key(sid) if re.fullmatch(r"[A-Za-z0-9]{1,40}", sid) else None
        if not key:
            return self.send_json({"status": "unknown song"}, 404)
        f = CACHE / f"{key}.words.json"
        if f.exists():
            return self.send_json({"status": "done", "key": key, "result": json.loads(f.read_text(encoding="utf-8"))})
        if not WHISPER:
            return self.send_json({"status": "unavailable", "key": key})
        status = _tstatus.get(key)
        if start and status is None:
            path = audio_path(sid)
            if not path:
                return self.send_json({"status": "no audio yet", "key": key})
            lang = re.sub(r"[^a-z]", "", qs.get("lang", [""])[0])[:3]
            _tstatus[key] = "queued"
            _tq.put((key, path, lang))
            if _tthread is None:
                _tthread = threading.Thread(target=_transcriber, daemon=True)
                _tthread.start()
            status = "queued"
        return self.send_json({"status": status or "not started", "key": key})

    def lyrics(self, qs):
        title = qs.get("title", [""])[0]
        artist = qs.get("artist", [""])[0]
        cf = CACHE / f"ly-{hashlib.sha1(f'{title}|{artist}'.encode()).hexdigest()[:16]}.json"
        if cf.exists():
            return self.send_bytes(cf.read_bytes(), "application/json")
        # Strip remix/feat/bracket noise so the lookup has a chance to match.
        clean = re.sub(r"[\(\[].*?[\)\]]|feat\..*|ft\..*", "", title, flags=re.I).strip() or title
        attempts = [{"track_name": clean, "artist_name": artist}, {"q": f"{clean} {artist}"}]
        ok = True
        for params in attempts:
            try:
                body, _, _ = fetch("https://lrclib.net/api/search?" + urlencode(params), timeout=10)
                results = json.loads(body)
            except Exception:
                ok = False
                continue
            norm = lambda s: re.sub(r"[^\w]", "", (s or "").lower())
            for r in results:
                # Only accept a result whose title really matches, never a random fuzzy hit.
                name = norm(r.get("trackName"))
                if not name or (norm(clean) not in name and name not in norm(clean)):
                    continue
                if r.get("plainLyrics") or r.get("instrumental"):
                    out = {"found": True, "instrumental": bool(r.get("instrumental")), "plain": r.get("plainLyrics") or "",
                           "synced": r.get("syncedLyrics") or "", "match": f"{r.get('trackName')} - {r.get('artistName')}"}
                    cf.write_text(json.dumps(out), encoding="utf-8")
                    return self.send_json(out)
        if ok:
            cf.write_text(json.dumps({"found": False}), encoding="utf-8")
        self.send_json({"found": False})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8081
    os.chdir(ROOT)
    threading.Thread(target=trim_cache, daemon=True).start()
    print(f"Afterhours AI DJ running at http://localhost:{port}"
          f"  (Jamendo: {'on' if JAMENDO_ID else 'off'}, Whisper: {'on' if WHISPER else 'off'})", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
