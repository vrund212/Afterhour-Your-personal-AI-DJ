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
| Claude reads the brief | `pip install anthropic` and set `ANTHROPIC_API_KEY` (or `ant auth login`). `DJ_NO_CLAUDE=1` forces the rule planner. |
| Jamendo (350k+ Creative Commons songs, many languages) | Get a free client ID at devportal.jamendo.com, then `set JAMENDO_CLIENT_ID=...` before starting the server. Artist + licence are shown on screen. |
| Whisper word timestamps (lyrics for songs LRCLIB lacks, incl. Hindi/Punjabi) | `pip install faster-whisper`. The `small` model runs on CPU (~1–2 min per song) for the top 8 crate songs only. `DJ_WHISPER_MODEL=base` is faster. |
| Audio cache size | `DJ_CACHE_MB` (default 2048). Oldest downloads are deleted beyond it. |

## The transition moves

| Move | When it is offered | What you hear |
|---|---|---|
| 💬 **Word Echo** | Same content word in A (inside the window) and B, word timing confidence ≥ 0.6, tempos within 8% | A's last copy of the word echoes out; B comes in singing the same word one bar later |
| ⚡ **Drop Swap** | A's build-up ends on a phrase line, B has a detected drop, tempos within 6% | A's riser, then B's drop lands on beat 1 instead of A's |
| 🔒 **Beat Lock** | Tempos within 4%, A in a loud bar, B has a drums-only section with a ≥ 70% similar kick pattern | B's drums slide under A, bass swaps on the one, A's melody filters away |
| ≋ **Phrase Blend** | Tempos within 8% (half/double time OK) | 32-beat blend (16 at peak): B rises bass-cut, bass swap, A fades with treble roll-off. B enters on its intro or mid-song on a drums section, chorus or drop |
| ◌ **Echo Out** | Always (fallback) | A's last beat rolls into a delay tail; B starts clean on its intro |
| ⌁ **Filter Cut** | Tempos too far apart | High-pass sweep on A over 8 beats |

Switches happen only at **right points**: a section boundary after A's first chorus/drop, never inside a
build-up (except Drop Swap), and overlapping blends only where A's vocals are low. A song never plays into its outro: it leaves at a high point (end of a chorus/drop, or
while still loud), and a safety net forces a blend ~24 s before the outro if nothing is locked. Entering or leaving in the
middle of a sung line is allowed. The window starts at the play-length target (a minimum — the DJ never leaves early) and lasts
45 s; if no right point falls inside, the DJ waits for the next one.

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
- Pitching up to 8% shifts the key slightly (no key lock); Beat Lock caps at 4%.
- Beat tracking assumes a steady tempo; live or tempo-changing songs fall back to Echo Out / Filter Cut.
