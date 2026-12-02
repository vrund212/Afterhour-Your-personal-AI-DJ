"""The song reserve: a local SQLite catalog of every song the DJ has ever seen, searchable instantly.

It grows three ways:
  * every Audius / Jamendo / Internet Archive search the app makes is stored,
  * a slow background harvester walks the catalogs (Audius genre charts and searches that snowball on words found in
    titles; Internet Archive netlabels albums) at about one request a second,
  * nothing is ever downloaded here: only song details and where to stream them.

Sources: audius (millions of tracks), jamendo (600k, needs JAMENDO_CLIENT_ID), archive (Internet Archive netlabels:
~77k Creative Commons albums). Turn the harvester off with DJ_HARVEST=0, pace it with DJ_HARVEST_RATE (requests/s).
"""
import hashlib
import json
import os
import random
import re
import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from urllib.parse import quote, urlencode

_db = None
_lock = threading.Lock()
_fetch = None          # fetch(url, timeout) -> (bytes, status, content type), from server.py
_status = {"running": False, "jobs": 0, "last": "", "errors": 0}

IA_COLLECTION = "netlabels"
AUDIO_FORMATS = ("VBR MP3", "MP3", "128Kbps MP3", "64Kbps MP3")
WORD_RE = re.compile(r"[^\W\d_]{4,15}", re.U)
STOP = set("""this that with from your have what when will they them their there into love feat remix original mix
version edit official audio video music song songs track beat beats prod free download extended radio intro outro
part live remastered instrumental type""".split())


# --------------------------------------------------------------------------- storage
def init(path, fetch):
    global _db, _fetch
    _fetch = fetch
    _db = sqlite3.connect(str(path), check_same_thread=False, timeout=30)
    _db.execute("PRAGMA journal_mode=WAL")
    _db.executescript("""
        CREATE TABLE IF NOT EXISTS songs (id TEXT PRIMARY KEY, source TEXT, title TEXT, artist TEXT, genre TEXT, mood TEXT,
            tags TEXT, lang TEXT, bpm REAL, key TEXT, duration REAL, plays INTEGER, art TEXT, url TEXT, license TEXT,
            album TEXT, added REAL, seen REAL);
        CREATE VIRTUAL TABLE IF NOT EXISTS songs_fts USING fts5(id UNINDEXED, title, artist, genre, mood, tags, album,
            tokenize='unicode61 remove_diacritics 2');
        CREATE TABLE IF NOT EXISTS harvest (job TEXT PRIMARY KEY, done REAL, n INTEGER);
        CREATE TABLE IF NOT EXISTS terms (term TEXT PRIMARY KEY, n INTEGER DEFAULT 0, next_offset INTEGER DEFAULT 0, exhausted INTEGER DEFAULT 0);
        CREATE TABLE IF NOT EXISTS ia_items (identifier TEXT PRIMARY KEY, done INTEGER DEFAULT 0);
    """)
    _db.commit()


def add(rows):
    """Insert new songs (and refresh play counts of known ones). Returns how many were new."""
    if not rows or _db is None:
        return 0
    now, new = time.time(), 0
    with _lock:
        for r in rows:
            if not r.get("id") or not r.get("title"):
                continue
            cur = _db.execute(
                "INSERT OR IGNORE INTO songs VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                (r["id"], r["source"], r["title"][:200], (r.get("artist") or "")[:120], (r.get("genre") or "")[:80],
                 (r.get("mood") or "")[:60], (r.get("tags") or "")[:300], r.get("lang") or "", r.get("bpm"), r.get("key") or "",
                 r.get("duration"), r.get("plays") or 0, r.get("art") or "", r.get("url") or "", r.get("license") or "",
                 (r.get("album") or "")[:200], now, now))
            if cur.rowcount:
                new += 1
                _db.execute("INSERT INTO songs_fts VALUES (?,?,?,?,?,?,?)", (r["id"], r["title"], r.get("artist") or "",
                            r.get("genre") or "", r.get("mood") or "", r.get("tags") or "", r.get("album") or ""))
            else:
                _db.execute("UPDATE songs SET seen=?, plays=MAX(plays, ?) WHERE id=?", (now, r.get("plays") or 0, r["id"]))
        _db.commit()
    return new


def get(song_id):
    with _lock:
        row = _db.execute("SELECT * FROM songs WHERE id=?", (song_id,)).fetchone()
        cols = [d[0] for d in _db.execute("SELECT * FROM songs LIMIT 0").description]
    return dict(zip(cols, row)) if row else None


def _fts_query(q):
    words = [w for w in re.findall(r"[^\W_]+", q.lower(), re.U) if len(w) > 1][:8]
    return " OR ".join(f'"{w}"*' for w in words)


def search(q, limit=100, offset=0, sources=None):
    """Full-text search of the reserve: best matches (bm25, play count) with some shuffling, so repeats vary."""
    fq = _fts_query(q or "")
    cols = "s.id, s.source, s.title, s.artist, s.genre, s.mood, s.tags, s.lang, s.bpm, s.key, s.duration, s.plays, s.art, s.url, s.license, s.album"
    where, args = "s.duration BETWEEN 90 AND 480", []
    if sources:
        where += " AND s.source IN (%s)" % ",".join("?" * len(sources)); args += list(sources)
    with _lock:
        if fq:
            rows = _db.execute(f"SELECT {cols} FROM songs_fts f JOIN songs s ON s.id = f.id WHERE songs_fts MATCH ? AND {where} "
                               f"ORDER BY bm25(songs_fts) LIMIT ? OFFSET ?", [fq] + args + [limit * 3, offset]).fetchall()
        else:
            rows = _db.execute(f"SELECT {cols} FROM songs s WHERE {where} ORDER BY RANDOM() LIMIT ?", args + [limit * 3]).fetchall()
    keys = ["id", "source", "title", "artist", "genre", "mood", "tags", "lang", "bpm", "key", "duration", "plays", "art", "url", "license", "album"]
    out = [dict(zip(keys, r)) for r in rows]
    random.shuffle(out)
    return out[:limit]


def stats():
    with _lock:
        by = dict(_db.execute("SELECT source, COUNT(*) FROM songs GROUP BY source").fetchall())
        jobs = _db.execute("SELECT COUNT(*) FROM harvest").fetchone()[0]
    return {"total": sum(by.values()), "by_source": by, "harvest_jobs": jobs, "harvester": dict(_status)}


# --------------------------------------------------------------------------- normalising catalog results
def from_audius(t):
    if not isinstance(t, dict) or not t.get("id") or t.get("is_delete") or t.get("is_streamable") is False:
        return None
    return {"id": t["id"], "source": "audius", "title": t.get("title") or "", "artist": (t.get("user") or {}).get("name", ""),
            "genre": t.get("genre") or "", "mood": t.get("mood") or "", "tags": t.get("tags") or "",
            "bpm": t.get("bpm") if (t.get("bpm") or 0) > 40 else None, "key": t.get("musical_key") or "",
            "duration": t.get("duration"), "plays": t.get("play_count") or 0,
            "art": (t.get("artwork") or {}).get("480x480") or (t.get("artwork") or {}).get("150x150") or ""}


def from_jamendo(t):
    return {"id": t["id"], "source": "jamendo", "title": t.get("title", ""), "artist": t.get("artist", ""), "genre": t.get("genre", ""),
            "tags": t.get("tags", ""), "lang": t.get("lang", ""), "duration": t.get("duration"), "art": t.get("art", ""),
            "license": t.get("license", ""), "url": ""}


def ia_id(identifier, name):
    return "IA" + hashlib.sha1(f"{identifier}/{name}".encode()).hexdigest()[:20]


def _length(v):
    try:
        if isinstance(v, str) and ":" in v:
            p = [float(x) for x in v.split(":")]
            return p[-1] + 60 * p[-2] + (3600 * p[-3] if len(p) > 2 else 0)
        return float(v)
    except (TypeError, ValueError):
        return None


def from_ia_item(meta):
    """Tracks of one Internet Archive item (album) from its /metadata JSON."""
    m, ident = meta.get("metadata") or {}, (meta.get("metadata") or {}).get("identifier")
    if not ident:
        return []
    subj = m.get("subject"); subj = " ".join(subj) if isinstance(subj, list) else (subj or "")
    album, artist, lic = m.get("title") or "", m.get("creator") or "", m.get("licenseurl") or ""
    artist = " ".join(artist) if isinstance(artist, list) else artist
    rows, seen = [], set()
    for f in meta.get("files") or []:
        if f.get("format") not in AUDIO_FORMATS or f.get("source") == "derivative" and f.get("format") != "VBR MP3":
            continue
        base = re.sub(r"\.[^.]+$", "", f["name"])
        if base in seen:
            continue
        seen.add(base)
        rows.append({"id": ia_id(ident, f["name"]), "source": "archive", "title": f.get("title") or base.replace("_", " "),
                     "artist": f.get("creator") or f.get("artist") or artist, "genre": f.get("genre") or "",
                     "tags": subj[:300], "duration": _length(f.get("length")), "album": album, "license": lic,
                     "url": f"https://archive.org/download/{quote(ident)}/{quote(f['name'])}",
                     "art": f"https://archive.org/services/img/{quote(ident)}"})
    return rows


def _get_json(url, timeout=25):
    body, _, _ = _fetch(url, timeout)
    return json.loads(body)


def ia_list(query="", page=1, rows=50, sort="downloads desc"):
    q = f"collection:{IA_COLLECTION} AND mediatype:audio" + (f" AND ({query})" if query else "")
    params = [("q", q), ("fl[]", "identifier"), ("rows", rows), ("page", page), ("output", "json")]
    if sort:
        params.append(("sort[]", sort))
    return [d["identifier"] for d in _get_json("https://archive.org/advancedsearch.php?" + urlencode(params))["response"]["docs"]]


def ia_item(identifier):
    rows = from_ia_item(_get_json(f"https://archive.org/metadata/{quote(identifier)}"))
    add(rows)
    with _lock:
        _db.execute("INSERT OR REPLACE INTO ia_items VALUES (?, 1)", (identifier,)); _db.commit()
    return rows


def ia_search(query, albums=8, page=1):
    """Live Internet Archive search: the best matching albums' tracks (stored in the reserve as well)."""
    words = " ".join(re.findall(r"[^\W_]+", query, re.U)[:6])
    if not words:
        return []
    ids = ia_list(words, page=page, rows=albums, sort=None)   # relevance, not most-downloaded
    with ThreadPoolExecutor(6) as ex:
        return [t for rows in ex.map(lambda i: _safe(ia_item, i, default=[]), ids) for t in rows]


def _safe(fn, *a, default=None):
    try:
        return fn(*a)
    except Exception:
        return default


# --------------------------------------------------------------------------- snowballing vocabulary
def learn_terms(rows):
    counts = {}
    for r in rows:
        for w in WORD_RE.findall(f"{r.get('title', '')} {r.get('genre', '')}".lower()):
            if w not in STOP:
                counts[w] = counts.get(w, 0) + 1
    if counts:
        with _lock:
            _db.executemany("INSERT INTO terms(term, n) VALUES (?, ?) ON CONFLICT(term) DO UPDATE SET n = n + excluded.n", counts.items())
            _db.commit()


def seed_terms(words):
    with _lock:
        _db.executemany("INSERT OR IGNORE INTO terms(term, n) VALUES (?, 1000)", [(w.lower(),) for w in words if w])
        _db.commit()


# --------------------------------------------------------------------------- harvester
def _job_done(job, n):
    with _lock:
        _db.execute("INSERT OR REPLACE INTO harvest VALUES (?, ?, ?)", (job, time.time(), n)); _db.commit()


def _recent(job, days):
    with _lock:
        r = _db.execute("SELECT done FROM harvest WHERE job=?", (job,)).fetchone()
    return r and time.time() - r[0] < days * 86400


def _jobs(genres, app):
    """An endless, varied stream of (name, callable) harvest jobs."""
    charts = [(g, t) for g in genres for t in ("week", "month", "allTime")]   # Audius rejects "year"
    ia_page = 1
    while True:
        # 1) an Audius genre chart not refreshed for 3 days
        random.shuffle(charts)
        for g, t in charts[:3]:
            job = f"audius:trending:{g}:{t}"
            if not _recent(job, 3):
                url = f"https://api.audius.co/v1/tracks/trending?genre={quote(g)}&time={t}&app_name={app}"
                yield job, lambda url=url: _audius(url)
                break
        # 2) Audius search on the next page of a vocabulary word (seeded, then learnt from titles)
        with _lock:
            row = _db.execute("SELECT term, next_offset FROM terms WHERE exhausted=0 ORDER BY n DESC, RANDOM() LIMIT 1 OFFSET ?",
                              (random.randint(0, 20),)).fetchone() or \
                  _db.execute("SELECT term, next_offset FROM terms WHERE exhausted=0 ORDER BY n DESC LIMIT 1").fetchone()
        if row:
            term, off = row
            url = f"https://api.audius.co/v1/tracks/search?query={quote(term)}&limit=50&offset={off}&app_name={app}"
            yield f"audius:search:{term}:{off}", lambda url=url, term=term, off=off: _audius_term(url, term, off)
        # 3) an Internet Archive netlabels album (list pages fill the queue)
        with _lock:
            item = _db.execute("SELECT identifier FROM ia_items WHERE done=0 LIMIT 1").fetchone()
        if item:
            yield f"archive:item:{item[0]}", lambda i=item[0]: len(ia_item(i))
        elif ia_page <= 1600:
            p = ia_page; ia_page += 1
            yield f"archive:list:{p}", lambda p=p: _ia_list_page(p)


def _audius(url):
    data = _get_json(url).get("data") or []
    rows = [r for r in map(from_audius, data) if r]
    learn_terms(rows)
    return add(rows)


def _audius_term(url, term, off):
    data = _get_json(url).get("data") or []
    rows = [r for r in map(from_audius, data) if r]
    learn_terms(rows)
    with _lock:
        _db.execute("UPDATE terms SET next_offset=?, exhausted=? WHERE term=?", (off + 50, int(len(data) < 50 or off + 50 >= 1000), term))
        _db.commit()
    return add(rows)


def _ia_list_page(page):
    ids = ia_list(page=page, rows=100)
    with _lock:
        _db.executemany("INSERT OR IGNORE INTO ia_items(identifier) VALUES (?)", [(i,) for i in ids]); _db.commit()
    return 0


def start_harvester(genres, seed, app):
    if os.environ.get("DJ_HARVEST", "1") == "0" or _db is None:
        return
    rate = max(0.1, float(os.environ.get("DJ_HARVEST_RATE", "1")))
    seed_terms(seed)

    def run():
        _status["running"] = True
        for job, fn in _jobs(genres, app):
            t0 = time.time()
            try:
                n = fn()
                _job_done(job, n or 0)
                _status["jobs"] += 1; _status["last"] = job
                if _status["jobs"] % 500 == 0:
                    print(f"[reserve] {stats()['total']:,} songs in the reserve ({_status['jobs']} harvest jobs)", flush=True)
            except Exception as error:
                _status["errors"] += 1; _status["last"] = f"{job}: {type(error).__name__}"
                print(f"[reserve] harvest job failed ({job}): {type(error).__name__}: {error}", flush=True)
                _job_done(job, 0)   # don't retry a failing job straight away
                time.sleep(5)
            time.sleep(max(0.0, 1 / rate - (time.time() - t0)))

    threading.Thread(target=run, daemon=True, name="reserve-harvester").start()
