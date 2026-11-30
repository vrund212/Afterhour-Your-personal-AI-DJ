# Afterhours AI DJ

An AI DJ in the browser. You describe the occasion, languages and energy; it picks tracks from the free
**Audius** catalog, analyzes each one (BPM, beat grid, downbeats, energy, lyrics), then plays a live,
**beat-matched** mix with phrase-aligned blends and EQ bass swaps, visualized as it happens.

## Run

```
python server.py 8081
```
Open http://localhost:8081 (Chrome or Edge recommended). Pick a starter or write a brief → **Build my set** →
wait for the first track to analyze → **PLAY MIX**.

Optional: if Anthropic credentials are available (`ANTHROPIC_API_KEY`, or `ant auth login`) and
`pip install anthropic` is done, Claude (`claude-opus-5-5`) interprets the brief. Otherwise a built-in rule
planner is used. Set `DJ_NO_CLAUDE=1` to force the rule planner.

## How it works

| Stage | What happens |
|---|---|
| Plan | `/api/plan` turns the brief into search queries, genres, moods, tempo range, an energy curve per slot, lyric themes and a clean-lyrics flag. |
| Crate | Audius search → candidates (1.5–8 min, streamable). The top ones are downloaded via `/api/stream/<id>` (cached in `.cache/`) and analyzed in the background, 2 at a time. |
| Analysis | Decoded with Web Audio at 22 kHz → onset envelope (full band + kick band) → tempo by autocorrelation with harmonics and a tempo prior → tempo + beat phase refined with a comb filter → downbeat from kick onsets → loudness/energy → mix-in (first loud downbeat) and mix-out (32-beat phrase boundary) points. Audius' tagged BPM resolves half/double-time errors. Lyrics come from LRCLIB (theme words, mood, explicit check, synced lines). |
| Brain | Each next track is scored on: tempo distance to the master (≤8% pitch = clean beat-match), closeness to the planned tempo, energy vs the planned curve (relative to the crate), Camelot key compatibility, lyric themes/mood/explicit, artist repeats, beat-grid confidence. Requests get top priority. Every decision and its reasons appear in the **DJ Brain** panel. |
| Engine | Two decks (EQ low/mid/high + high-pass + fader). The incoming track is pitched to the master tempo and started on the outgoing track's phrase downbeat. Blend: B rises with its bass cut → bass swap on the middle downbeat → A fades out with highs rolled off → B's pitch rides back to its natural tempo over 64 beats. If tempos are too far apart it does a high-pass sweep cut instead. |
| Visuals | Scrolling waveforms with beat grid, downbeats, phrase lines and IN / MIX OUT markers; beat lights; crossfader; phase readout; rolling 3-minute tempo + volume timeline; energy plan vs actual; spectrum ring. |

Controls: play/pause, **Blend now** (blends on the next bar), seek, volume, mid-set **requests**, and
re-building with a new brief while the music keeps playing.

**Auto blend** (switch in the mix strip, on by default): blends at the 32-beat phrase nearest the chosen
play length (~1 / 2 / 3 min, or full songs). Off: each song plays to its outro and blends there, unless you
press **Blend now**. Either way the blend is beat-matched.

## Your own music (Hindi, Bollywood, anything)

- **Music folder:** copy songs into `music/` (sub-folders like `music/Hindi/` count as tags). MP3 tags
  (title, artist, genre, BPM, key, language, cover) are read; otherwise `Artist - Title.mp3` file names.
- **Add songs from this computer:** pick files anywhere on disk for the current session.
- **Music source** selector: *Audius + my music*, *Only my music*, *Only Audius*.
- Your songs are analyzed and beat-matched exactly like Audius tracks, appear in request search, and get a
  small preference. LRCLIB has lyrics for many Bollywood songs, so lyric matching works better for them.
- Languages expand into search words that actually find music on Audius (Hindi → bollywood, desi,
  hindi remix, hindi lofi …; also Punjabi, Tamil, Telugu, Urdu, Spanish, Korean …). Tracks that match the
  language (words, Devanagari/other scripts, folder name, ID3 language) score higher.

Why not stream every song from Spotify / YouTube / JioSaavn? Those streams are DRM-protected or their terms
forbid it, so a browser can't read the audio to detect beats and remix it. Songs you own are the way to
play any track.

## Limits

- Audius is an independent-music catalog: mainstream hits and some languages are thin. Language matching is by tags, titles and script.
- Lyrics only exist for songs LRCLIB knows; most Audius tracks show "No lyrics found".
- Key comes from Audius tags only (no audio key detection). Pitching ±8% shifts the key slightly (no time-stretch).
- Beat tracking assumes a steady tempo; live-drummed or tempo-changing tracks will drift during blends.
