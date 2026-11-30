"""Afterhours AI DJ - local server.

Serves the web app and provides:
  /api/audius/...        proxy to the free Audius catalog API
  /api/stream/<id>       full audio file for a track (cached in .cache/) so the browser
                         can decode it with Web Audio for beat / tempo analysis
  /api/lyrics?title=&artist=   lyrics lookup through LRCLIB (free, open lyrics database)
  POST /api/plan         turns the set brief into a DJ plan (Claude if credentials are
                         available, otherwise a built-in rule-based planner)
  /api/local             lists your own songs in the music/ folder (ID3 tags or file names)
  /api/localfile/<id>    serves one of those songs;  /api/localart/<id>  its embedded cover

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
UA = {"User-Agent": "AfterhoursDJ/2.0"}
MAX_TRACK_BYTES = 40 * 1024 * 1024
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def fetch(url, timeout=20):
    with urlopen(Request(url, headers=UA), timeout=timeout) as r:
        return r.read(), r.status, r.headers.get("Content-Type", "application/json")


# --------------------------------------------------------------------------- planner
GENRES = {
    # keyword: (search terms, bpm low, bpm high)
    "deep house": (["deep house"], 118, 124),
    "tech house": (["tech house"], 124, 128),
    "afro house": (["afro house"], 118, 124),
    "house": (["house"], 120, 126),
    "techno": (["techno"], 126, 136),
    "amapiano": (["amapiano"], 110, 115),
    "afrobeats": (["afrobeats"], 98, 112),
    "afrobeat": (["afrobeats"], 98, 112),
    "hip hop": (["hip hop"], 85, 100),
    "hip-hop": (["hip hop"], 85, 100),
    "rap": (["rap"], 85, 100),
    "trap": (["trap"], 130, 150),
    "r&b": (["r&b", "rnb"], 70, 100),
    "rnb": (["rnb"], 70, 100),
    "soul": (["soul"], 80, 110),
    "pop": (["pop"], 100, 124),
    "dance": (["dance", "edm"], 120, 128),
    "edm": (["edm"], 124, 130),
    "disco": (["disco", "nu disco"], 115, 124),
    "funk": (["funk"], 100, 118),
    "bollywood": (["bollywood", "hindi"], 95, 125),
    "bhangra": (["bhangra", "punjabi"], 95, 110),
    "reggaeton": (["reggaeton"], 88, 100),
    "latin": (["latin", "reggaeton"], 90, 110),
    "dancehall": (["dancehall"], 90, 105),
    "drum and bass": (["drum and bass", "dnb"], 168, 176),
    "dnb": (["dnb"], 168, 176),
    "dubstep": (["dubstep"], 138, 142),
    "lofi": (["lofi"], 70, 90),
    "lo-fi": (["lofi"], 70, 90),
    "chill": (["chill", "chillout"], 85, 110),
    "ambient": (["ambient"], 70, 100),
    "jazz": (["jazz"], 80, 120),
    "rock": (["rock"], 100, 140),
    "trance": (["trance"], 132, 140),
    "garage": (["uk garage"], 128, 134),
    "synthwave": (["synthwave"], 90, 118),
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
# Search words that actually find music in each language on Audius (titles/tags rarely say "Hindi").
LANG_TERMS = {
    "hindi": ["bollywood", "hindi", "desi", "hindi song", "bollywood remix", "hindi lofi", "desi hip hop", "hindi rap"],
    "punjabi": ["punjabi", "bhangra", "desi", "punjabi song"],
    "urdu": ["urdu", "qawwali", "pakistani", "coke studio"],
    "tamil": ["tamil", "kollywood", "tamil song"],
    "telugu": ["telugu", "tollywood", "telugu song"],
    "marathi": ["marathi"], "bengali": ["bengali", "bangla"], "gujarati": ["gujarati", "garba"],
    "spanish": ["reggaeton", "latin", "musica latina", "espanol"],
    "portuguese": ["brazilian", "funk brasileiro", "portugues"],
    "french": ["french", "francais"], "korean": ["k-pop", "korean"], "japanese": ["j-pop", "japanese"],
    "arabic": ["arabic", "arab"], "yoruba": ["afrobeats", "naija", "yoruba"], "swahili": ["bongo flava", "swahili"],
}


def lang_terms(language):
    terms = []
    for lang in re.split(r"[,/&]|\band\b", language.lower()):
        lang = lang.strip()
        if lang and lang not in ("english", "en"):
            terms += LANG_TERMS.get(lang, [lang])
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
        queries = terms[:5] + [f"{terms[0]} {q}" for q in queries[:2]] + queries[:2]
    if moods:
        queries += [f"{moods[0]} {g}" for g in (genres[:2] or [""])]
    bpm = [min(lo) if lo else 95, max(hi) if hi else 128]
    slots = max(6, int(minutes) // 4)
    return {
        "source": "rules",
        "summary": f"{', '.join(genres) or 'open-format'} set, {energy} energy, {bpm[0]}-{bpm[1]} BPM"
                   + (f", {lang}" if lang else ""),
        "queries": list(dict.fromkeys(q.strip() for q in queries if q.strip()))[:10],
        "langTerms": terms,
        "genres": genres,
        "moods": moods,
        "bpm": bpm,
        "energyCurve": energy_curve(energy, slots),
        "language": lang,
        "avoidExplicit": bool(re.search(r"clean|no explicit|family|kids|wedding|office|school", text)),
        "themes": themes,
    }


PLAN_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["summary", "queries", "genres", "moods", "bpm_low", "bpm_high", "avoidExplicit", "themes"],
    "properties": {
        "summary": {"type": "string"},
        "queries": {"type": "array", "items": {"type": "string"}},
        "genres": {"type": "array", "items": {"type": "string"}},
        "moods": {"type": "array", "items": {"type": "string"}},
        "bpm_low": {"type": "integer"},
        "bpm_high": {"type": "integer"},
        "avoidExplicit": {"type": "boolean"},
        "themes": {"type": "array", "items": {"type": "string"}},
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
                "You are the music director for an AI DJ that searches the Audius catalog "
                "(independent and electronic artists, not major-label hits). Turn the user's set brief into "
                "search queries and constraints. Queries should be short (1-3 words) genre/mood/style terms "
                "that work as Audius text searches; include the requested language as a word in some queries "
                "when a non-English language is requested (for Hindi, bollywood / desi / hindi remix work better "
                "than the language name alone). Give 5-8 queries. bpm_low/bpm_high is the overall "
                "tempo range the set should move through. themes are 3-10 single lowercase words the lyrics "
                "should ideally touch on. avoidExplicit is true when the event calls for clean lyrics."
            ),
            messages=[{"role": "user", "content": json.dumps(
                {"brief": brief, "languages": language, "energy": energy, "minutes": minutes})}],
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
        "source": "claude",
        "summary": data["summary"],
        "queries": list(dict.fromkeys(terms[:4] + [q for q in data["queries"] if q.strip()]))[:10],
        "langTerms": terms,
        "genres": data["genres"],
        "moods": data["moods"],
        "bpm": [max(60, lo), min(200, hi)],
        "energyCurve": energy_curve(energy, max(6, int(minutes) // 4)),
        "language": language,
        "avoidExplicit": bool(data["avoidExplicit"]),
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


LANG_CODES = {"hin": "hindi", "pan": "punjabi", "urd": "urdu", "tam": "tamil", "tel": "telugu", "mar": "marathi",
              "ben": "bengali", "guj": "gujarati", "spa": "spanish", "por": "portuguese", "fra": "french",
              "fre": "french", "kor": "korean", "jpn": "japanese", "ara": "arabic", "eng": "english"}
_library: dict[str, dict] = {}


def scan_library():
    tracks = []
    for p in sorted(MUSIC.rglob("*")):
        if p.suffix.lower() not in AUDIO_EXT or not p.is_file():
            continue
        rel = p.relative_to(MUSIC).as_posix()
        mtime = p.stat().st_mtime
        lid = "L" + hashlib.sha1(rel.encode()).hexdigest()[:12]
        item = _library.get(lid)
        if not item or item["_mtime"] != mtime:
            tags = read_id3(p) if p.suffix.lower() == ".mp3" else {}
            stem = re.sub(r"^\d{1,3}[\s._-]+", "", p.stem).replace("_", " ")
            artist, _, title = stem.partition(" - ") if " - " in stem else ("", "", stem)
            try:
                bpm = float(re.sub(r"[^\d.]", "", tags.get("bpm", "")) or 0) or None
            except ValueError:
                bpm = None
            item = {
                "id": lid, "title": tags.get("title") or title.strip(), "artist": tags.get("artist") or artist.strip(),
                "album": tags.get("album", ""), "genre": re.sub(r"^\(\d+\)", "", tags.get("genre", "")),
                "bpm": bpm, "key": tags.get("key", ""), "lang": LANG_CODES.get(tags.get("lang", "")[:3].lower(), ""),
                "folder": p.parent.relative_to(MUSIC).as_posix().replace("/", " ") if p.parent != MUSIC else "",
                "hasArt": bool(tags.get("has_pic")), "_path": p, "_mtime": mtime,
            }
            _library[lid] = item
        tracks.append({k: v for k, v in item.items() if not k.startswith("_")})
    return tracks


# --------------------------------------------------------------------------- handler
class Handler(SimpleHTTPRequestHandler):
    def log_message(self, fmt, *args):
        if "/api/" in (args[0] if args else ""):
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

    def do_POST(self):
        if urlsplit(self.path).path != "/api/plan":
            return self.send_error(404)
        try:
            req = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))) or b"{}")
        except json.JSONDecodeError:
            return self.send_json({"error": "bad json"}, 400)
        args = (str(req.get("brief", ""))[:2000], str(req.get("language", ""))[:200],
                str(req.get("energy", "balanced")), int(req.get("minutes", 60)))
        self.send_json(claude_plan(*args) or rule_plan(*args))

    def do_GET(self):
        parts = urlsplit(self.path)
        path = parts.path
        if path.startswith("/api/audius/"):
            q = parts.query + ("&" if parts.query else "") + f"app_name={APP}"
            return self.proxy(urlunsplit(("https", "api.audius.co", "/v1/" + path.removeprefix("/api/audius/"), q, "")))
        if path.startswith("/api/stream/"):
            return self.stream(path.removeprefix("/api/stream/"))
        if path == "/api/lyrics":
            return self.lyrics(parse_qs(parts.query))
        if path == "/api/local":
            return self.send_json({"folder": str(MUSIC), "tracks": scan_library()})
        if path.startswith("/api/localfile/") or path.startswith("/api/localart/"):
            return self.local_file(path.split("/")[2], path.rsplit("/", 1)[1])
        if path == "/":
            self.path = "/index.html"
        return super().do_GET()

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

    def stream(self, track_id):
        if not re.fullmatch(r"[A-Za-z0-9]{1,32}", track_id):
            return self.send_error(400)
        file = CACHE / f"{track_id}.audio"
        with _locks_guard:
            lock = _locks.setdefault(track_id, threading.Lock())
        with lock:  # only download each track once even if requested twice
            if not file.exists():
                url = f"https://api.audius.co/v1/tracks/{track_id}/stream?app_name={APP}"
                try:
                    with urlopen(Request(url, headers=UA), timeout=60) as r:
                        data = r.read(MAX_TRACK_BYTES + 1)
                except (HTTPError, URLError, TimeoutError) as error:
                    return self.send_json({"error": f"stream failed: {error}"}, 502)
                if len(data) > MAX_TRACK_BYTES or len(data) < 10000:
                    return self.send_json({"error": "track too large or empty"}, 422)
                tmp = file.with_suffix(".part")
                tmp.write_bytes(data)
                tmp.replace(file)
        data = file.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", "audio/mpeg")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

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
        self.send_response(200)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def lyrics(self, qs):
        title = qs.get("title", [""])[0]
        artist = qs.get("artist", [""])[0]
        # Strip remix/feat/bracket noise so the lookup has a chance to match.
        clean = re.sub(r"[\(\[].*?[\)\]]|feat\..*|ft\..*", "", title, flags=re.I).strip() or title
        attempts = [{"track_name": clean, "artist_name": artist}, {"q": f"{clean} {artist}"}]
        for params in attempts:
            try:
                body, _, _ = fetch("https://lrclib.net/api/search?" + urlencode(params), timeout=10)
                results = json.loads(body)
            except Exception:
                continue
            norm = lambda s: re.sub(r"[^a-z0-9]", "", (s or "").lower())
            for r in results:
                # Only accept a result whose title really matches, never a random fuzzy hit.
                name = norm(r.get("trackName"))
                if not name or (norm(clean) not in name and name not in norm(clean)):
                    continue
                if r.get("plainLyrics") or r.get("instrumental"):
                    return self.send_json({
                        "found": True, "instrumental": bool(r.get("instrumental")),
                        "plain": r.get("plainLyrics") or "", "synced": r.get("syncedLyrics") or "",
                        "match": f"{r.get('trackName')} - {r.get('artistName')}",
                    })
        self.send_json({"found": False})


if __name__ == "__main__":
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8081
    os.chdir(ROOT)
    print(f"Afterhours AI DJ running at http://localhost:{port}", flush=True)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
