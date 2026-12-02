# Afterhours AI DJ

An AI DJ in the browser. You describe the occasion, languages and energy; it picks tracks (free Audius and
Jamendo catalogs plus your own music), analyses each one (beat grid, bars, sections, groove, key, energy,
lyrics with word timing), and changes songs at a **moment** — a matching beat taking over at the peak, a word
both songs share, a drop — instead of at a fixed play length.

## Run

```
python server.py 8081
```
Open http://localhost:8081 (Chrome or Edge). Pick a starter or write a brief → **Build my set** → **PLAY MIX**.
The **Transition lab** (sidebar, or http://localhost:8081/lab.html) replays a single transition between two songs.

Optional extras (all off by default, the app works without them):

| Feature | How to turn it on |
|---|---|
| Claude reads the brief | **Your Claude subscription**: install Claude Code and log in once (`claude`, then `/login`); the server calls it headless (no tools, no saved session). Otherwise an API key: `pip install anthropic` + `ANTHROPIC_API_KEY`. `DJ_CLAUDE=cli` / `api` / `off` picks one, `DJ_CLAUDE_MODEL=opus` changes the model (default `sonnet`). The startup line shows which is used. |
| Jamendo (350k+ Creative Commons songs, many languages) | Get a free client ID at devportal.jamendo.com, then `set JAMENDO_CLIENT_ID=...` before starting the server. Artist + licence are shown on screen. |
| Whisper word timestamps (lyrics for songs LRCLIB lacks, incl. Hindi/Punjabi) | `pip install faster-whisper`. The `small` model runs on CPU (~1–2 min per song) for the top 8 crate songs only. `DJ_WHISPER_MODEL=base` is faster. |
| Audio cache size | `DJ_CACHE_MB` (default 2048). Oldest downloads are deleted beyond it. |

## Claude picks the songs

After the catalog search, Claude reads up to 260 candidates (title, artist, genre, tags, language, BPM, length, plays;
your own songs first) against your prompt and returns 30-60 **picks** with a fit of 1-10 and a short reason, plus the
clear misfits to **drop** (wrong language, lofi/meditation/podcast filler, explicit titles at family events,
duplicates). A pick of 10 adds +7 to the song's score, not picked −1, dropped −12, so the DJ analyses and plays
Claude's picks first. The crate shows ✦fit next to each pick (hover for the reason) and the brain card says
"Claude: fits the prompt 9/10 (…)". Takes ~10-20 s per build on your subscription; without Claude the text scoring is used.

## The song reserve (millions of songs over time)

`reserve.py` keeps a local catalog of every song the DJ has ever seen, in `.cache/reserve.db` (SQLite with full-text
search: only song details and where to stream them, no audio). It grows by itself:

- every Audius / Jamendo / Internet Archive search the app makes is stored;
- a **background harvester** walks the catalogs at ~1 request a second while the server runs: Audius genre charts
  (week, month, all time, for 45 genres) and Audius searches that snowball on words found in song titles, up to 1,000
  songs deep per word, plus the **Internet Archive netlabels** collection (~77,000 Creative Commons albums), album by
  album. That is roughly 150,000+ songs an hour, so the reserve reaches millions after a day or two of running.

Every build searches the reserve for each of Claude's queries (at a random depth), alongside the live catalogs, and
the reserve size is shown in the sidebar (RESERVE 12,345). Sources: Audius (millions of tracks), Internet Archive
netlabels (free, no key), Jamendo (600k, needs `JAMENDO_CLIENT_ID`). `DJ_HARVEST=0` turns the harvester off,
`DJ_HARVEST_RATE=2` doubles its pace. `GET /api/reserve/stats` shows its size by source.

## A fresh crate every set

Claude (or the rule planner) gives 20-30 varied searches per brief plus 2-5 Audius genres, and is told which artists you
heard recently. Each search reads 4 Audius pages (the first plus three random deeper ones, up to ~500 songs deep), and each
chosen genre adds its trending charts (week, month, year, all time) plus underground trending: ~150 catalog requests,
16 at a time, reaching ~2,000 unique playable songs per build (a different slice of Audius's catalog every time).
Jamendo pages are added when it is on. Claude then reviews 400 of them. Songs prepared in earlier sessions (in the
analysis cache) count as used: they're ranked lower and Claude is told to prefer fresh songs of similar fit.
Songs you played are remembered in the browser for 30 days and pushed down the crate (strongly for 2 days, less up to
a week), the analysis order has a little randomness, and ~12 songs are kept analysed and ready.

## The transition moves

| Move | When it is offered | What you hear |
|---|---|---|
| 💬 **Word Echo** | Same content word in A (inside the window) and B, word timing confidence ≥ 0.6, tempos within 8% | A's last copy of the word echoes out; B comes in singing the same word one bar later |
| ⚡ **Drop Swap** | A's build-up ends on a phrase line, B has a detected drop, tempos within 6% | A's riser, then B's drop lands on beat 1 instead of A's |
| 🔒 **Beat Lock** | Tempos within 4%, A in a loud bar, B has a drums-only section with a ≥ 70% similar kick pattern, same groove feel, steady tempo on both | B's drums slide under A, bass swaps on the one, A's melody filters away |
| ≋ **Phrase Blend** | Tempos within 8% (half/double time OK), same groove feel | 32-beat EQ blend (16 at peak, 8 for live-tempo songs): B rises highs-first (bass and mids cut), its mids come up into the switch, bass swap on the one, A's mids tuck under B's vocal, A fades with treble roll-off. B enters on its intro, a drums section, or (within 5% tempo) its chorus or drop |
| ◌ **Echo Out** | Always (fallback) | A melts into a swelling echo over a bar (thinning out, last beat rolled); B rises over 2 beats, opening from thin to full |
| ⌁ **Filter Cut** | Tempos too far apart | High-pass sweep on A over 8 beats into an echo tail; B starts as A leaves (the two beats never overlap out of sync) |

Switches happen only at **right points**: a section boundary after A's first chorus/drop, never inside a
build-up (except Drop Swap), and overlapping blends only where A's vocals are low. A song never plays into its outro: it leaves at a high point (end of a chorus/drop, or
while still loud), and a safety net forces a blend ~24 s before the outro if nothing is locked. Entering or leaving in the
middle of a sung line is allowed. The window starts at the play-length target (a minimum — the DJ never leaves early) and lasts
45 s; if no right point falls inside, the DJ waits for the next one.

**Mixing rules from the DJ handbook** (applied to every moment, reasons shown on the brain card):

- **Gain before faders**: each song is levelled to the same loudness (loud half of its bars → −11 dB) by a per-deck trim; a
  quiet song is raised only until its peaks sit 2 dB over full scale. A master limiter keeps overlaps from clipping.
- **Key as heard**: with no key lock, pitching B by the sync rate moves its key (~6% = one semitone = 7 steps on the
  Camelot wheel), so keys are compared after pitching. Key only matters where melodies overlap: a long blend into B's
  chorus counts fully, a drums entry or echo tail a little, Drop Swap not at all. Same / relative / one step score up; a
  +1 tone or +1 semitone lift is welcome while the planned energy rises; a clash or a pitch between two keys scores down.
- **Groove feel**: each song is read as straight, swung (6/8, garba, shuffle) or mixed from where its hats and claps fall.
  Straight ↔ swung never long-blends or Beat Locks (the beats line up but the groove doesn't): Echo Out instead.
- **Live tempo drift**: older film songs, qawwali and folk recordings wander off a fixed grid. Songs that stray > 30 ms get
  only 8-beat overlaps and no Beat Lock (the crate marks them "live tempo").
- **Vocal tempo window**: B may enter singing (chorus entry, Word Echo) only within ~5% tempo; past that a voice sounds stretched.

**score = judge(song) + 0.8 × moment score − 0.05 per second late − 4 if the special move was used recently**
(at most one Word Echo per 3 transitions, one Drop Swap per 4). The best (song, moment) pair is re-chosen every
2 s and **locked 15 s before it starts**; then all automation is scheduled on the Web Audio clock.

**Live FX** while a song plays (panel above the decks): the DJ adds effects on the beat from the song's
structure — a build-up (noise riser + high-pass sweep + loop roll, slam on the one) into each drop/chorus, an
echo + reverb throw into breakdowns, and (normal/party intensity) echo throws, bass kills, loop rolls and filter
dips on phrase lines. Effects never overlap a planned blend. Buttons fire any effect on the next bar; switch
AUTO off for plain songs between blends.

**Blend now**: click = the next right point within 16 beats; hold 0.6 s = instant switch on the next bar.

**Requests** play like any other song (normal play length) and can enter mid-song where the beat or a shared word lines up. They are never mixed into the song that was playing when asked. The DJ plans a runway of 1–2 bridge
songs (each hop ≤ 5% tempo gap, rated by its weakest hop), shows it as a card and a dotted line on the tempo
timeline, analyses bridge candidates near the needed tempo first, and re-plans after each bridge starts.

## Architecture

```
reserve.py         the song reserve: SQLite + full-text search, Internet Archive netlabels, background harvester
server.py          static allow-list, /api/plan, Audius + Jamendo proxies, /api/stream (cached), /api/lyrics (cached),
                   /api/local (language folders, hits, ID3), /api/analysis/<key> cache, /api/transcribe (faster-whisper)
js/analysis-core.js  pure DSP: beat grid, per-bar features, groove fingerprint, sections, key (chroma + Krumhansl)
js/analysis-worker.js  runs it in a Web Worker;  js/analysis.js  decode + worker + server cache
js/words.js        transliteration (Devanagari/Gurmukhi), normalising, Level 1 (LRCLIB lines) / Level 2 (Whisper) word timing, word index
js/moments.js      Moment Finder: right points, the six moves and their scores
js/recipes.js      Recipe Engine: each move as beat-timed automation steps + the generic player
js/engine.js       decks (EQ, high-pass, fader, echo send, reverb send, loop roll) + scheduling a moment
js/fx.js           live FX: build & drop, echo/reverb throws, loop roll, bass kill, filter dip, noise riser (auto + buttons)
js/brain.js        judge(), decide/lock loop, transitions, Blend now, request runway
js/crate.js        sources, background analysis, lyrics, Whisper queue, Prepare library
js/ui.js, main.js  rendering and wiring;  js/lab.js  Transition lab
languages.json     per-language search terms, scripts, codes, stopwords, mood + explicit words
```

## Your own music (every language)

- Put songs in **language folders**: `music/hindi/`, `music/punjabi/`, `music/tamil/`, `music/english/`… The
  folder name is the language tag; an ID3 `TLAN` tag wins over it. Add `music/<language>/hits/` (or a genre
  tag containing "famous"/"hits") for famous songs: they get +1 when the brief asks for hits / anthems /
  crowd-pleasers, and request search always lists your files first.
- **Prepare library** analyses every song once in the background; results are cached by a hash of the file,
  so a big library is analysed once, not on every launch.
- Add languages or search words in `languages.json` (no code change).

No free, legal API streams famous hits (Bollywood, Punjabi, Latin, K-pop, Top 40); Spotify, YouTube and
JioSaavn streams are DRM-protected or forbid it. Songs you own are the way to play them.

## Tests and tuning

```
node --test tests/*.test.mjs
python -m unittest discover -s tests -p "test_*.py"   # the song reserve
```
Synthetic click tracks (tempo within 0.05 BPM, first beat within 10 ms, 87 BPM half/double time, section
detection), timing math (the blueprint's worked Beat Lock example), word normalisation/transliteration and
the Moment Finder. Tune by ear in the **Transition lab** (pick A, B and a move; it starts 10 s before the
moment, draws every automation lane and measures beat drift: > 20 ms = flam, > 40 ms = trainwreck). Rate
transitions 1–5 in **Set history**; ratings are kept in the browser (localStorage) and included in the export,
for adjusting the weights in `TUNE` (js/moments.js).

## Limits

- Section labels and the vocal estimate are heuristics: good on dance music, weaker on pop/Bollywood (falls back
  to the phrase grid; Drop Swap only when a drop is clearly detected).
- Word Echo needs timed lyrics on both songs: LRCLIB (mostly famous songs, i.e. your own files) or Whisper.
- No key lock: pitching up to 8% shifts the key (taken into account when scoring); Beat Lock caps at 4%.
- Beat tracking assumes a steady tempo; live or tempo-changing songs fall back to Echo Out / Filter Cut.
