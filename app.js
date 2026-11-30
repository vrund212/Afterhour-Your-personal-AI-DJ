'use strict';
/* Afterhours AI DJ
 *  1. PLAN     brief + language + energy  ->  /api/plan  (Claude or rule planner)
 *  2. CRATE    Audius search -> candidates -> download + analyze in background
 *              (BPM, beat grid, downbeats, energy, mix points, lyrics via LRCLIB)
 *  3. BRAIN    picks each next track live: tempo distance, key, energy curve, lyrics, requests
 *  4. ENGINE   two Web Audio decks; the incoming deck is pitched to the master tempo,
 *              started on a phrase-aligned downbeat, then blended with EQ bass swap
 *  5. VISUALS  scrolling beat-gridded waveforms, beat lights, phase meter, tempo timeline
 */
const $ = s => document.querySelector(s);
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = s => !isFinite(s) || s < 0 ? '0:00' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const pct = x => `${Math.round(x * 100)}%`;
function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2800); }

const S = {
  ctx: null, masterGain: null, analyser: null, decks: {}, volume: 0.9,
  plan: null, brief: '', pool: new Map(), building: false,
  current: null,          // deck that is on air
  next: null,             // candidate loaded on the other deck
  nextLoading: false, transition: null, started: false, waitingForNext: false,
  playedLog: [], recentArtists: [], analyzing: 0, history: [], events: [],
  auto: true, playLen: 120,           // auto-blend switch + seconds to play each track (0 = full song)
  library: [], libraryFolder: '', files: [], fileSeq: 0,   // your own music
};

// =====================================================================  AUDIO ENGINE
function initAudio() {
  if (S.ctx) return;
  const ctx = S.ctx = new AudioContext({ latencyHint: 'playback' });
  S.masterGain = ctx.createGain(); S.masterGain.gain.value = S.volume;
  S.analyser = ctx.createAnalyser(); S.analyser.fftSize = 1024; S.analyser.smoothingTimeConstant = 0.75;
  S.masterGain.connect(S.analyser); S.analyser.connect(ctx.destination);
  S.decks.A = new Deck('A'); S.decks.B = new Deck('B');
  setInterval(tick, 100);
  requestAnimationFrame(draw);
}
const other = d => d === S.decks.A ? S.decks.B : S.decks.A;

class Deck {
  constructor(name) {
    const c = S.ctx; this.name = name;
    this.low = c.createBiquadFilter(); this.low.type = 'lowshelf'; this.low.frequency.value = 220;
    this.mid = c.createBiquadFilter(); this.mid.type = 'peaking'; this.mid.frequency.value = 1200; this.mid.Q.value = 0.8;
    this.high = c.createBiquadFilter(); this.high.type = 'highshelf'; this.high.frequency.value = 3500;
    this.hp = c.createBiquadFilter(); this.hp.type = 'highpass'; this.hp.frequency.value = 10; this.hp.Q.value = 0.7;
    this.fader = c.createGain();
    this.meter = c.createAnalyser(); this.meter.fftSize = 512;
    this.low.connect(this.mid); this.mid.connect(this.high); this.high.connect(this.hp); this.hp.connect(this.fader);
    this.fader.connect(S.masterGain); this.fader.connect(this.meter);
    this.track = null; this.src = null; this.anchor = null;
  }
  load(track) { this.stop(); this.track = track; this.anchor = null; this.resetFx(); }
  resetFx() {
    const t = S.ctx.currentTime;
    for (const [p, v] of [[this.low.gain, 0], [this.mid.gain, 0], [this.high.gain, 0], [this.hp.frequency, 10], [this.fader.gain, 1]]) {
      p.cancelScheduledValues(t); p.setValueAtTime(v, t);
    }
  }
  start(when, offset, rate) {
    this.stop();
    const s = S.ctx.createBufferSource();
    s.buffer = this.track.buffer; s.playbackRate.value = rate; s.connect(this.low);
    s.start(when, Math.max(0, offset));
    s.onended = () => { if (this.src === s) { this.src = null; onDeckEnded(this); } };
    this.src = s;
    this.anchor = { t: when, pos: offset, r0: rate, r1: rate, dur: 0 };
  }
  stop() { if (this.src) { const s = this.src; this.src = null; s.onended = null; try { s.stop(); } catch { } } }
  get live() { return !!this.src && S.ctx.currentTime >= this.anchor.t; }
  // track position (seconds) at context time t, integrating a possibly ramping playbackRate
  pos(t = S.ctx.currentTime) {
    const a = this.anchor; if (!a) return this.track?.an?.mixIn ?? 0;
    const dt = t - a.t; if (dt <= 0) return a.pos;
    if (a.dur > 0 && dt < a.dur) return a.pos + a.r0 * dt + (a.r1 - a.r0) * dt * dt / (2 * a.dur);
    return a.pos + (a.dur > 0 ? (a.r0 + a.r1) / 2 * a.dur : 0) + a.r1 * (dt - a.dur);
  }
  rate(t = S.ctx.currentTime) {
    const a = this.anchor; if (!a) return 1; const dt = t - a.t;
    if (dt <= 0) return a.r0; if (a.dur > 0 && dt < a.dur) return a.r0 + (a.r1 - a.r0) * dt / a.dur; return a.r1;
  }
  // context time at which the track reaches position p
  timeAt(p) {
    const a = this.anchor; if (p <= a.pos) return a.t; const d = p - a.pos;
    if (a.dur > 0) {
      const rampDist = (a.r0 + a.r1) / 2 * a.dur;
      if (d <= rampDist) { const k = (a.r1 - a.r0) / a.dur; return Math.abs(k) < 1e-9 ? a.t + d / a.r0 : a.t + (-a.r0 + Math.sqrt(a.r0 * a.r0 + 2 * k * d)) / k; }
      return a.t + a.dur + (d - rampDist) / a.r1;
    }
    return a.t + d / a.r1;
  }
  setRate(target, dur) {
    if (!this.src) return;
    const now = S.ctx.currentTime, p = this.pos(now), r = this.rate(now), pr = this.src.playbackRate;
    pr.cancelScheduledValues(now); pr.setValueAtTime(r, now);
    if (dur > 0) pr.linearRampToValueAtTime(target, now + dur); else pr.setValueAtTime(target, now);
    this.anchor = { t: now, pos: p, r0: r, r1: target, dur: Math.max(0, dur) };
  }
  effBpm() { return this.track?.an ? this.track.an.bpm * this.rate() : null; }
  level() { const b = new Float32Array(this.meter.fftSize); this.meter.getFloatTimeDomainData(b); let s = 0; for (const x of b) s += x * x; return Math.sqrt(s / b.length); }
}

// =====================================================================  ANALYSIS
// Decodes at 22.05 kHz, builds an onset-strength envelope (full band + kick band),
// estimates tempo by autocorrelation with a tempo prior, refines tempo + beat phase with
// a comb filter over the whole track, then finds downbeats, energy and mix points.
async function analyzeBytes(bytes, cand) {
  const buf = await new OfflineAudioContext(1, 1, 22050).decodeAudioData(bytes.slice(0));
  const sr = buf.sampleRate, n = buf.length, c0 = buf.getChannelData(0), c1 = buf.numberOfChannels > 1 ? buf.getChannelData(1) : c0;
  const hop = 256, frames = Math.floor(n / hop), fps = sr / hop;
  const full = new Float32Array(frames), low = new Float32Array(frames);
  const WB = 0.05, wbins = Math.ceil(buf.duration / WB), wave = new Float32Array(wbins), waveLow = new Float32Array(wbins), wcnt = new Float32Array(wbins);
  const aLow = 1 - Math.exp(-2 * Math.PI * 150 / sr); let lp = 0;
  for (let f = 0, j = 0; f < frames; f++) {
    let ef = 0, el = 0;
    for (let i = 0; i < hop; i++, j++) { const x = (c0[j] + c1[j]) * 0.5; lp += aLow * (x - lp); ef += x * x; el += lp * lp; }
    full[f] = ef / hop; low[f] = el / hop;
    const wb = Math.floor(f / fps / WB); wave[wb] += full[f]; waveLow[wb] += low[f]; wcnt[wb]++;
  }
  let wmax = 1e-9;
  for (let i = 0; i < wbins; i++) { wave[i] = Math.sqrt(wave[i] / (wcnt[i] || 1)); waveLow[i] = Math.sqrt(waveLow[i] / (wcnt[i] || 1)); wmax = Math.max(wmax, wave[i]); }
  for (let i = 0; i < wbins; i++) { wave[i] /= wmax; waveLow[i] /= wmax; }

  // onset envelopes (log-energy rise), local mean removed
  const env = new Float32Array(frames), envLow = new Float32Array(frames);
  for (let f = 1; f < frames; f++) {
    const df = Math.log1p(1e3 * full[f]) - Math.log1p(1e3 * full[f - 1]);
    const dl = Math.log1p(1e3 * low[f]) - Math.log1p(1e3 * low[f - 1]);
    envLow[f] = Math.max(0, dl); env[f] = Math.max(0, df) + 1.5 * envLow[f];
  }
  const W = 24, pre = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) pre[f + 1] = pre[f] + env[f];
  for (let f = 0; f < frames; f++) { const a = Math.max(0, f - W), b = Math.min(frames, f + W); env[f] = Math.max(0, env[f] - (pre[b] - pre[a]) / (b - a)); }
  const smooth = new Float32Array(frames);
  for (let f = 1; f < frames - 1; f++) smooth[f] = 0.25 * env[f - 1] + 0.5 * env[f] + 0.25 * env[f + 1];
  const at = (arr, x) => { const i = Math.floor(x), fr = x - i; return i + 1 < arr.length && i >= 0 ? arr[i] * (1 - fr) + arr[i + 1] * fr : 0; };

  // 1) coarse tempo: autocorrelation on a central window, harmonics + log-normal prior
  const s0 = Math.floor(frames * 0.15), s1 = Math.min(frames - 1, s0 + Math.floor(fps * 120));
  const acf = lag => { let s = 0; for (let i = s0; i < s1 - lag - 1; i++) s += env[i] * at(env, i + lag); return s; };
  let best = 0, bestBpm = 120, total = 0, count = 0;
  for (let bpm = 70; bpm <= 180; bpm += 0.5) {
    const lag = 60 * fps / bpm;
    let s = 0; for (let k = 1; k <= 4; k++) s += acf(lag * k) / k;
    s *= Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.7) ** 2);
    total += s; count++;
    if (s > best) { best = s; bestBpm = bpm; }
  }
  const confidence = best / (total / count);

  // 2) octave decision: prefer the catalog's tagged BPM when it agrees up to a factor of 2
  if (cand.metaBpm) for (const m of [0.5, 2]) if (Math.abs(bestBpm * m - cand.metaBpm) / cand.metaBpm < 0.05) bestBpm *= m;

  // 3) refine tempo and beat phase with a comb over the whole track
  const comb = bpm => {
    const period = 60 * fps / bpm; let bs = -1, bp = 0;
    for (let ph = 0; ph < period; ph += 0.5) { let s = 0; for (let x = ph; x < frames - 1; x += period) s += at(smooth, x); if (s > bs) { bs = s; bp = ph; } }
    return { s: bs, ph: bp };
  };
  let ref = { bpm: bestBpm, ...comb(bestBpm) };
  for (let b = bestBpm - 0.6; b <= bestBpm + 0.6; b += 0.02) { const r = comb(b); if (r.s > ref.s) ref = { bpm: b, ...r }; }
  const bpm = ref.bpm, period = 60 * fps / bpm, beatLen = 60 / bpm;

  // 4) downbeat: which of the 4 beat positions carries the strongest kick onsets
  let dbBest = -1, dbM = 0;
  for (let m = 0; m < 4; m++) { let s = 0; for (let x = ref.ph + m * period; x < frames - 1; x += 4 * period) s += at(envLow, x); if (s > dbBest) { dbBest = s; dbM = m; } }
  const beatOffset = (ref.ph + dbM * period) / fps;  // first downbeat (s)

  // 5) energy: loudness + tempo, bar energies for mix points
  let ms = 0, ml = 0; for (let f = 0; f < frames; f++) { ms += full[f]; ml += low[f]; }
  const rms = Math.sqrt(ms / frames), db = 20 * Math.log10(rms + 1e-9);
  let flux = 0; for (let f = 0; f < frames; f++) flux += env[f]; flux /= frames;   // rhythmic activity
  const loud = clamp((db + 20) / 12, 0, 1);
  const energy = clamp(0.35 * loud + 0.4 * clamp((bpm - 75) / 65, 0, 1) + 0.25 * clamp(flux * 40, 0, 1), 0, 1);
  const duration = buf.duration, bar = 4 * beatLen, barE = [];
  for (let t = beatOffset; t + bar < duration; t += bar) { let s = 0, k = 0; for (let f = Math.floor(t * fps); f < (t + bar) * fps && f < frames; f++, k++) s += full[f]; barE.push(s / (k || 1)); }
  const med = [...barE].sort((a, b) => a - b)[Math.floor(barE.length / 2)] || 0;
  const firstLoud = Math.max(0, barE.findIndex(e => e > med * 0.08));
  const mixIn = beatOffset + firstLoud * bar;
  // mix out: phrase (32-beat) boundary that leaves room for a 32-beat blend, near the target play length
  // every 32-beat phrase boundary that leaves room for a full 32-beat blend = possible mix-out points
  const phrases = [];
  for (let p = beatOffset; p + 32 * beatLen <= duration - 0.5; p += 32 * beatLen) if (p >= mixIn + 30) phrases.push(p);
  const mixOutFallback = beatOffset + Math.floor((Math.max(mixIn, duration - 16 * beatLen - 1) - beatOffset) / bar) * bar;
  return { bpm, beatLen, beatOffset, duration, confidence, energy, loud, lowShare: ml / (ms || 1), wave, waveLow, waveBin: WB, mixIn, phrases, mixOutFallback };
}
// Auto blend ON: the phrase closest to the chosen play length. OFF (or "full songs"): the last phrase (outro).
function mixOutFor(an) {
  const ph = an.phrases; if (!ph.length) return an.mixOutFallback;
  if (!S.auto || !S.playLen) return ph[ph.length - 1];
  let best = ph[0]; for (const p of ph) if (p <= an.mixIn + S.playLen + 8) best = p;
  return best;
}

// =====================================================================  LYRICS + KEYS
const POS = /\b(love|dance|light|shine|happy|joy|alive|free|high|sun|fly|smile|together|forever|heaven|gold|party|celebrate|good)\b/g;
const NEG = /\b(cry|pain|dark|lonely|lost|die|death|hate|broken|tears|alone|cold|hurt|sad|kill)\b/g;
const EXPLICIT = /\b(fuck\w*|shit\w*|bitch\w*|motherfuck\w*|pussy|dick|cunt|nigga\w*)\b/;
async function fetchLyrics(c) {
  try {
    const r = await (await fetch(`/api/lyrics?title=${encodeURIComponent(c.title)}&artist=${encodeURIComponent(c.artist)}`)).json();
    if (!r.found) return { found: false };
    if (r.instrumental) return { found: true, instrumental: true, themeHits: [], mood: 'instrumental', explicit: false, synced: [] };
    const text = r.plain.toLowerCase();
    const themeHits = (S.plan?.themes || []).filter(t => t.length > 2 && new RegExp(`\\b${t.replace(/[^\p{L}\p{N}]/gu, '')}`, 'u').test(text));
    const p = (text.match(POS) || []).length, n = (text.match(NEG) || []).length;
    const synced = (r.synced || '').split('\n').map(l => { const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/); return m ? { t: +m[1] * 60 + +m[2], text: m[3] } : null; }).filter(Boolean);
    return { found: true, instrumental: false, themeHits, mood: p > n * 1.5 ? 'uplifting' : n > p * 1.5 ? 'dark' : 'neutral', explicit: EXPLICIT.test(text), synced, first: r.plain.split('\n').find(l => l.trim()) || '' };
  } catch { return { found: false }; }
}
const CAM = { C: ['8B', '5A'], G: ['9B', '6A'], D: ['10B', '7A'], A: ['11B', '8A'], E: ['12B', '9A'], B: ['1B', '10A'], 'F#': ['2B', '11A'], Gb: ['2B', '11A'], Db: ['3B', '12A'], 'C#': ['3B', '12A'], Ab: ['4B', '1A'], 'G#': ['4B', '1A'], Eb: ['5B', '2A'], 'D#': ['5B', '2A'], Bb: ['6B', '3A'], 'A#': ['6B', '3A'], F: ['7B', '4A'] };
function camelot(k) {
  if (!k) return null;
  const m = String(k).replace(/\s*sharp/i, '#').replace(/\s*flat/i, 'b').match(/^([A-Ga-g][#b]?)\s*(major|minor|maj|min|m)?/i);
  if (!m) return null; const root = m[1][0].toUpperCase() + m[1].slice(1);
  return CAM[root]?.[/^m(in)?(or)?$/i.test(m[2] || '') ? 1 : 0] || null;
}
function keyCompat(a, b) {
  if (!a || !b) return null; if (a === b) return 'same key';
  const na = parseInt(a), nb = parseInt(b), la = a.slice(-1), lb = b.slice(-1);
  if (na === nb) return 'relative major/minor'; const d = (na - nb + 12) % 12;
  return la === lb && (d === 1 || d === 11) ? 'adjacent on the wheel' : null;
}

// =====================================================================  CATALOG + PLAN
async function audius(path) { const r = await fetch(`/api/audius/${path}`); if (!r.ok) throw Error(`Audius ${r.status}`); return (await r.json()).data || []; }
function toCandidate(t) {
  return {
    id: t.id, title: t.title, artist: t.user?.name || 'Unknown', genre: t.genre || '', mood: t.mood || '', tags: t.tags || '',
    metaBpm: t.bpm > 40 ? +t.bpm : null, key: camelot(t.musical_key), keyName: t.musical_key || '',
    art: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '', duration: t.duration, plays: t.play_count || 0,
    status: 'new', hits: 0, request: false, textScore: 0, source: 'audius',
  };
}
function localCandidate(t) {
  return {
    id: t.id, source: 'local', url: `/api/localfile/${t.id}`, title: t.title || 'Untitled', artist: t.artist || 'My music',
    genre: t.genre || '', mood: '', tags: [t.folder, t.album, t.lang].filter(Boolean).join(' '), lang: t.lang || '',
    metaBpm: t.bpm > 40 ? t.bpm : null, key: camelot(t.key), keyName: t.key || '', art: t.hasArt ? `/api/localart/${t.id}` : '',
    duration: null, plays: 0, status: 'new', hits: 1, request: false, textScore: 0,
  };
}
function fileCandidate(f) {
  const stem = f.name.replace(/\.[^.]+$/, '').replace(/^\d{1,3}[\s._-]+/, '').replace(/_/g, ' ');
  const [artist, ...rest] = stem.includes(' - ') ? stem.split(' - ') : ['', stem];
  return {
    id: 'F' + (++S.fileSeq), source: 'file', file: f, title: rest.join(' - ').trim() || stem, artist: artist.trim() || 'My music',
    genre: '', mood: '', tags: (f.webkitRelativePath || '').split('/').slice(0, -1).join(' '), lang: '',
    metaBpm: null, key: null, art: '', duration: null, plays: 0, status: 'new', hits: 1, request: false, textScore: 0,
  };
}
async function loadLibrary() {
  try { const r = await (await fetch('/api/local')).json(); S.library = r.tracks; S.libraryFolder = r.folder; } catch { S.library = []; }
  renderLibraryInfo(); return S.library;
}
function renderLibraryInfo() {
  const n = S.library.length, f = S.files.length;
  $('#libraryInfo').innerHTML = `<b>My music:</b> ${n} song${n === 1 ? '' : 's'} in <code>${esc(S.libraryFolder || 'music')}</code>${f ? ` · ${f} added this session` : ''}`;
}
// does this track match the requested language? (tags/title words, script, folder name, ID3 language)
function langMatch(c) {
  const p = S.plan, terms = p?.langTerms || []; if (!terms.length) return null;
  const hay = ` ${c.title} ${c.genre} ${c.tags} `.toLowerCase();
  const langs = (p.language || '').toLowerCase().split(/[,/&]| and /).map(x => x.trim()).filter(Boolean);
  return terms.some(t => new RegExp(`(^|[^\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u').test(hay))
    || langs.some(l => SCRIPTS[l]?.test(hay) || c.lang === l);
}
const usable = t => t && t.duration >= 90 && t.duration <= 480 && t.is_streamable !== false && !t.is_delete && t.access?.stream !== false;
const SCRIPTS = { hindi: /[ऀ-ॿ]/, punjabi: /[਀-੿]/, arabic: /[؀-ۿ]/, tamil: /[஀-௿]/, telugu: /[ఀ-౿]/, korean: /[가-힯]/, japanese: /[぀-ヿ]/ };
function textScore(c) {
  const p = S.plan, hay = `${c.title} ${c.genre} ${c.mood} ${c.tags}`.toLowerCase(); let s = 0;
  for (const g of p.genres) if (hay.includes(g.toLowerCase())) s += 2;
  for (const m of p.moods) if (hay.includes(m.toLowerCase())) s += 1;
  for (const t of p.themes) if (hay.includes(t)) s += 0.5;
  c.langMatch = langMatch(c);
  if (c.langMatch === true) s += 3; else if (c.langMatch === false && c.source === 'audius') s -= 1.5;
  if (c.metaBpm) { const b = octaveNear(c.metaBpm, (p.bpm[0] + p.bpm[1]) / 2); if (b >= p.bpm[0] - 4 && b <= p.bpm[1] + 4) s += 1; }
  return s + Math.log10(c.plays + 1) * 0.35 + Math.min(c.hits, 3) * 0.6;
}
const octaveNear = (b, ref) => [b / 2, b, b * 2].reduce((a, x) => Math.abs(x - ref) < Math.abs(a - ref) ? x : a, b);

async function buildSet() {
  if (S.building) return;
  const brief = $('#prompt').value.trim();
  if (!brief) { toast('Describe the vibe first.'); $('#prompt').focus(); return; }
  initAudio(); S.ctx.resume();
  S.building = true; setBuild('Planning the set…');
  try {
    const minutes = +$('#duration').value;
    const plan = await (await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brief, language: $('#language').value, energy: $('#energy').value, minutes }) })).json();
    plan.targetPlay = minutes * 60 / plan.energyCurve.length;
    S.plan = plan; S.brief = brief;
    renderPlan();
    $('#setHeading').textContent = brief.length > 48 ? brief.slice(0, 47) + '…' : brief;
    setBuild('Searching the catalog…');
    // new brief mid-set: keep what is on the decks (and your analyzed own songs), refresh the crate
    const src = $('#source').value;
    for (const [id, c] of S.pool) {
      const idle = ['new', 'ready', 'failed'].includes(c.status);
      if (idle && (c.source === 'audius' || c.status === 'failed' || (c.source === 'local' && src === 'audius'))) S.pool.delete(id);
    }
    if (S.next && !S.transition) unloadNext();
    if (src !== 'audius') for (const t of await loadLibrary()) if (!S.pool.has(t.id)) S.pool.set(t.id, localCandidate(t));
    if (src !== 'local') {
      const results = await Promise.all(plan.queries.map(q => audius(`tracks/search?query=${encodeURIComponent(q)}&limit=40`).catch(() => [])));
      for (const t of results.flat()) {
        if (!usable(t)) continue;
        const c = S.pool.get(t.id) || toCandidate(t); c.hits++; S.pool.set(t.id, c);
      }
      if (S.pool.size < 6) for (const t of (await audius(`tracks/search?query=${encodeURIComponent(plan.genres[0] || 'dance')}&limit=40`).catch(() => []))) if (usable(t) && !S.pool.has(t.id)) S.pool.set(t.id, { ...toCandidate(t), hits: 1 });
    }
    for (const c of S.pool.values()) if (c.status === 'new' || c.status === 'ready') c.textScore = textScore(c);
    const avail = [...S.pool.values()].filter(c => c.status === 'new' || c.status === 'ready');
    if (!avail.length) throw Error(src === 'local' ? `No songs in your music folder yet. Copy songs into ${S.libraryFolder} (or use "Add songs") and build again.` : 'No streamable tracks matched. Try broader genres (e.g. "house", "lofi", "afrobeats").');
    const mine = avail.filter(c => c.source !== 'audius').length, langHits = avail.filter(c => c.langMatch).length;
    setMix(`${avail.length} candidates (${mine} yours, ${avail.length - mine} Audius)${plan.langTerms?.length ? ` · ${langHits} match ${plan.language}` : ''}`, 'Downloading + analyzing beats, tempo, energy and lyrics…');
    setBuild('Analyzing first tracks…');
    pump();
    toast(`Plan ready (${plan.source === 'claude' ? 'Claude' : 'rule'} planner). Analyzing tracks…`);
    $('#setSection').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    setMix('Could not build this set', e.message); toast(e.message);
  } finally { S.building = false; setBuild(null); }
}
function setBuild(label) { $('#createSetLabel').textContent = label || (S.started ? 'Update the set' : 'Build my set'); }
function setMix(title, desc) { $('#mixTitle').textContent = title; $('#mixDesc').textContent = desc; }

// =====================================================================  BACKGROUND PREP
function prepPriority(c) {
  const T = targetFor(S.playedLog.length).bpm;
  let p = (c.request ? 1000 : 0) + c.textScore;
  if (c.metaBpm) p += 2 * (1 - Math.min(1, Math.abs(octaveNear(c.metaBpm, T) - T) / T / 0.12));
  return p;
}
function pump() {
  while (S.analyzing < 2) {
    const readyCount = [...S.pool.values()].filter(c => c.status === 'ready').length;
    const todo = [...S.pool.values()].filter(c => c.status === 'new').sort((a, b) => prepPriority(b) - prepPriority(a))[0];
    if (!todo || (readyCount >= 5 && !todo.request)) break;
    prepare(todo);
  }
  renderCrate();
}
async function prepare(c) {
  c.status = 'loading'; S.analyzing++; renderCrate();
  try {
    if (c.file) c.bytes = await c.file.arrayBuffer();
    else {
      const r = await fetch(c.url || `/api/stream/${c.id}`);
      if (!r.ok) throw Error(`download ${r.status}`);
      c.bytes = await r.arrayBuffer();
    }
    const [an, ly] = await Promise.all([analyzeBytes(c.bytes, c), fetchLyrics(c)]);
    if (an.duration > 660 || an.duration < 45) throw Error('song must be 45 s to 11 min');
    c.duration = an.duration;
    c.an = an; c.lyrics = ly; c.status = 'ready';
  } catch (e) { c.status = 'failed'; c.error = e.message; c.bytes = null; console.warn('prep failed', c.title, e); }
  finally { S.analyzing--; onCandidateReady(c); pump(); }
}
function onCandidateReady(c) {
  if (c.status !== 'ready') return;
  if (!S.current && !S.started && !S.nextLoading) return void loadOpener();
  // a request finished analyzing: bump whatever is cued, as long as the blend hasn't begun
  if (c.request && S.next && !S.next.request && (!S.transition || S.ctx.currentTime < S.transition.T - 2)) {
    cancelTransition(); unloadNext(); toast(`Request "${c.title}" analyzed: it's next`);
  }
}

// =====================================================================  DJ BRAIN (selection)
function targetFor(slot) {
  const curve = S.plan?.energyCurve || [0.6], e = curve[Math.min(slot, curve.length - 1)], [lo, hi] = S.plan?.bpm || [100, 128];
  return { e, bpm: lo + (hi - lo) * e };
}
function judge(c, refDeck) {
  const slot = S.playedLog.length, { e, bpm: T } = targetFor(slot), why = [];
  let s = c.textScore; const an = c.an;
  if (c.request) { s += 100; why.push('Crowd request: jumps the queue'); }
  if (c.textScore >= 2) why.push(`Matches the brief (${[c.genre, c.mood].filter(Boolean).join(', ') || 'tags'})`);
  if (c.langMatch) why.push(`Language match: ${S.plan.language}`);
  if (c.source !== 'audius') { s += 1.5; why.push('From your own music'); }
  const ref = refDeck?.effBpm();
  if (ref) {
    const b = octaveNear(an.bpm, ref), d = Math.abs(b - ref) / ref;
    if (d <= 0.08) { s += 3 * (1 - d / 0.08); why.push(`${an.bpm.toFixed(1)} BPM: needs ${(d * 100).toFixed(1)}% pitch to lock to ${ref.toFixed(1)}`); }
    else { s -= 3; why.push(`${an.bpm.toFixed(0)} BPM is ${(d * 100).toFixed(0)}% off; would need a filter/echo cut`); }
  }
  const dT = Math.abs(octaveNear(an.bpm, T) - T) / T; s += 2 * (1 - Math.min(1, dT / 0.15));
  const rel = relEnergy(an.energy);
  s += 2.5 * (1 - Math.abs(rel - e) * 2.5);
  why.push(`Energy level ${pct(rel)} of this crate vs planned ${pct(e)} for slot ${slot + 1}`);
  const kc = keyCompat(refDeck?.track?.key, c.key);
  if (kc) { s += 1.2; why.push(`Key ${refDeck.track.key} → ${c.key}: ${kc}`); }
  else if (refDeck?.track?.key && c.key) { s -= 0.5; why.push(`Key ${refDeck.track.key} → ${c.key}: not harmonic (bass swap hides it)`); }
  const ly = c.lyrics;
  if (ly?.found && !ly.instrumental) {
    if (ly.themeHits.length) { s += 0.7 * Math.min(3, ly.themeHits.length); why.push(`Lyrics touch on: ${ly.themeHits.join(', ')}`); }
    if (ly.mood !== 'neutral') why.push(`Lyric mood: ${ly.mood}`);
    if (ly.explicit && S.plan?.avoidExplicit) { s -= 50; why.push('Explicit lyrics: avoided for this crowd'); }
  } else if (ly?.instrumental) why.push('Instrumental');
  if (S.recentArtists.slice(-3).includes(c.artist)) { s -= 3; why.push('Artist played recently'); }
  if (an.confidence < 1.4) { s -= 1; why.push('Weak beat grid (less reliable for sync)'); }
  return { s, why, slot, e, T };
}
// energy relative to every analyzed track so far (mastered tracks are all loud; ranking is what matters)
function relEnergy(x) {
  const es = [...S.pool.values()].filter(c => c.an).map(c => c.an.energy);
  let lo = Math.min(...es), hi = Math.max(...es); if (hi - lo < 0.15) { const m = (lo + hi) / 2; lo = m - 0.075; hi = m + 0.075; }
  return clamp((x - lo) / (hi - lo), 0, 1);
}
function pickBest(refDeck) {
  let best = null;
  for (const c of S.pool.values()) if (c.status === 'ready') { const j = judge(c, refDeck); if (!best || j.s > best.j.s) best = { c, j }; }
  return best;
}
async function loadOpener() {
  const pick = pickBest(null); if (!pick) return;
  S.nextLoading = true;
  try {
    const A = S.decks.A; await loadToDeck(A, pick.c); S.current = A;
    logDecision(pick.c, pick.j, 'Opener');
    setMix('Ready on Deck A', `"${pick.c.title}". Press PLAY MIX to start the set.`);
    $('#startMix').disabled = false;
  } finally { S.nextLoading = false; }
  updateDeckUI();
}
async function chooseAndLoadNext() {
  if (S.nextLoading || S.next) return;
  const A = S.current, pick = pickBest(A?.live ? A : null);
  if (!pick) { pump(); return; }
  S.nextLoading = true;
  try { await loadToDeck(other(A), pick.c); S.next = pick.c; logDecision(pick.c, pick.j, pick.c.request ? 'Request' : 'Next'); }
  catch (e) { pick.c.status = 'failed'; console.warn(e); }
  finally { S.nextLoading = false; }
  pump(); updateDeckUI();
}
async function loadToDeck(deck, c) {
  c.status = 'deck';
  c.buffer = await S.ctx.decodeAudioData(c.bytes.slice(0));
  deck.load(c);
}
function unloadNext() {
  if (!S.next) return; const B = other(S.current);
  B.stop(); B.track = null; B.anchor = null;
  S.next.status = 'ready'; S.next.buffer = null; S.next = null; updateDeckUI();
}

// =====================================================================  TRANSITIONS
const nextGrid = (an, pos, beats) => { const g = beats * an.beatLen; return an.beatOffset + Math.ceil((pos - an.beatOffset) / g) * g; };
function curve(fn, n = 64) { const a = new Float32Array(n); for (let i = 0; i < n; i++) a[i] = fn(i / (n - 1)); return a; }
function scheduleTransition(now) {
  const A = S.current, B = other(A), ta = A.track.an, tb = B.track.an, t0 = S.ctx.currentTime;
  if (A.anchor.dur > 0 && t0 < A.anchor.t + A.anchor.dur) A.setRate(A.rate(), 0);  // freeze any tempo ride
  const rA = A.rate(), effA = ta.bpm * rA, posA = A.pos();
  // tempo match: interpret B at half/normal/double time, whichever is closest
  const mult = [0.5, 1, 2].reduce((a, m) => Math.abs(tb.bpm * m - effA) < Math.abs(tb.bpm * a - effA) ? m : a, 1);
  const rateB = effA / (tb.bpm * mult), synced = Math.abs(rateB - 1) <= 0.08;
  const highEnergy = targetFor(S.playedLog.length).e > 0.8;
  let L = synced ? (highEnergy ? 16 : 32) : 8;
  let p = now ? nextGrid(ta, posA + 0.6 * rA, 4) : (mixOutFor(ta) > posA + 1.5 ? mixOutFor(ta) : nextGrid(ta, posA + 1.5, 16));
  while (L > 4 && p + L * ta.beatLen > ta.duration - 0.3) L /= 2;
  if (p + L * ta.beatLen > ta.duration) { p = nextGrid(ta, posA + 0.6, 1); L = 4; }
  const T = A.timeAt(p), Ldur = L * ta.beatLen / rA, mid = T + Ldur / 2, end = T + Ldur;
  const rB = synced ? rateB : 1, Tb = synced ? T : T + Ldur * 0.5;

  // reset automation to a known state
  for (const [prm, v] of [[A.fader.gain, 1], [A.low.gain, 0], [A.high.gain, 0], [A.hp.frequency, 10]]) { prm.cancelScheduledValues(t0); prm.setValueAtTime(v, t0); }
  B.resetFx(); B.fader.gain.setValueAtTime(0, t0);
  B.start(Tb, tb.mixIn, rB);
  if (synced) {
    // B rises during the first half with its bass cut; bass swap on the middle downbeat; A fades in the second half
    B.low.gain.setValueAtTime(-26, t0); B.low.gain.setValueAtTime(0, mid);
    B.fader.gain.setValueCurveAtTime(curve(x => Math.sin(x * Math.PI / 2)), T, Ldur / 2);
    A.low.gain.setValueAtTime(-26, mid);
    A.high.gain.setValueAtTime(0, mid); A.high.gain.linearRampToValueAtTime(-12, end);
    A.fader.gain.setValueCurveAtTime(curve(x => Math.cos(x * Math.PI / 2)), mid, Ldur / 2);
  } else {
    // tempos too far apart: high-pass sweep A out, drop B in on A's last bars
    A.hp.frequency.setValueAtTime(10, T); A.hp.frequency.exponentialRampToValueAtTime(1800, end);
    A.fader.gain.setValueCurveAtTime(curve(x => Math.cos(x * Math.PI / 2)), T, Ldur);
    B.fader.gain.setValueCurveAtTime(curve(x => Math.sin(x * Math.PI / 2)), Tb, end - Tb);
  }
  S.transition = { T, Tb, end, mid, L, synced, rateB: rB, mult, from: A, to: B, startPos: p, effA };
  S.events.push({ t: T, label: synced ? `blend ${L} beats` : 'filter cut' });
}
function cancelTransition() {
  const tr = S.transition; if (!tr) return;
  const t0 = S.ctx.currentTime;
  if (t0 >= tr.Tb) return;  // already audible; let it finish
  tr.to.stop(); tr.to.anchor = null; tr.to.resetFx(); tr.from.resetFx();
  S.events.pop(); S.transition = null;
}
function finishTransition() {
  const { from: A, to: B } = S.transition; S.transition = null;
  A.stop(); retire(A);
  S.current = B; S.next = null; B.resetFx();
  startedPlaying(B.track);
  // ride the pitch back to the track's natural tempo over 64 beats so the set's tempo can travel
  if (Math.abs(B.rate() - 1) > 0.002) B.setRate(1, 64 * B.track.an.beatLen);
  updateDeckUI();
}
function retire(deck) { if (deck.track) { deck.track.status = 'played'; deck.track.buffer = null; deck.track.bytes = null; } deck.track = null; deck.anchor = null; }
function startedPlaying(c) {
  S.playedLog.push({ c, energy: c.an.energy, slot: S.playedLog.length });
  S.recentArtists.push(c.artist);
}
function onDeckEnded(deck) {
  if (S.transition || deck !== S.current) return;
  retire(deck);
  if (S.next) startNextNow(); else { S.waitingForNext = true; setMix('Waiting for the next track', 'Still analyzing candidates…'); }
}
function startNextNow() {
  const B = other(S.current); S.waitingForNext = false;
  B.resetFx(); B.start(S.ctx.currentTime + 0.05, B.track.an.mixIn, 1);
  S.current = B; S.next = null; startedPlaying(B.track); updateDeckUI();
}
function blendNow() {
  if (!S.started) return toast('Press play first.');
  if (!S.next) return toast(S.nextLoading ? 'Next track is loading…' : 'Next track is still being analyzed…');
  if (S.transition) { if (S.ctx.currentTime >= S.transition.T - 0.5) return toast('Already blending'); cancelTransition(); }
  scheduleTransition(true); toast('Blending on the next bar');
}

// =====================================================================  MAIN LOOP
function tick() {
  if (!S.started || S.ctx.state !== 'running') { if (S.current) updateText(); return; }
  const now = S.ctx.currentTime;
  if (S.transition && now >= S.transition.end) finishTransition();
  if (S.waitingForNext && S.next) startNextNow();
  if (!S.next && !S.nextLoading && S.current) chooseAndLoadNext();
  if (S.next && !S.transition && S.current?.live) scheduleTransition(false);
  // timeline sample
  const A = S.decks.A, B = S.decks.B, last = S.history[S.history.length - 1];
  if (!last || now - last.t >= 0.25) {
    S.history.push({ t: now, a: A.live ? A.effBpm() : null, b: B.live ? B.effBpm() : null, ga: A.live ? A.fader.gain.value : 0, gb: B.live ? B.fader.gain.value : 0 });
    while (S.history.length && now - S.history[0].t > 185) S.history.shift();
    while (S.events.length && now - S.events[0].t > 185) S.events.shift();
  }
  updateText();
}
async function togglePlay() {
  if (!S.current) return toast(S.pool.size ? 'Still analyzing the first track…' : 'Build a set first.');
  initAudio();
  if (!S.started) {
    await S.ctx.resume();
    const A = S.current; A.resetFx(); A.start(S.ctx.currentTime + 0.08, 0, 1);
    S.started = true; startedPlaying(A.track); updateDeckUI();
  } else if (S.ctx.state === 'running') await S.ctx.suspend();
  else await S.ctx.resume();
  updatePlayButtons();
}
function updatePlayButtons() {
  const playing = S.started && S.ctx?.state === 'running';
  $('#playButton').textContent = playing ? '❚❚' : '▶';
  $('#startMix').textContent = playing ? '❚❚ PAUSE' : '▶ PLAY MIX';
  $('#livePill').classList.toggle('on', playing); $('#livePillText').textContent = playing ? 'LIVE' : S.started ? 'PAUSED' : 'IDLE';
}

// =====================================================================  UI TEXT
function deckLabel(d) {
  if (!d.track) return 'EMPTY';
  if (S.transition && d === S.transition.to) return S.ctx.currentTime >= S.transition.Tb ? 'MIXING IN' : 'CUED';
  if (S.transition && d === S.transition.from && S.ctx.currentTime >= S.transition.T) return 'MIXING OUT';
  return d === S.current ? (S.started ? 'ON AIR' : 'LOADED') : 'CUED';
}
function updateDeckUI() {
  for (const n of ['A', 'B']) {
    const d = S.decks[n], c = d?.track;
    $(`#deck${n}Title`).textContent = c?.title || 'No track loaded';
    $(`#deck${n}Artist`).textContent = c ? `${c.artist}${c.genre ? ' · ' + c.genre : ''}` : '—';
    const art = $(`#deck${n}Art`); art.style.backgroundImage = c?.art ? `url("${c.art}")` : ''; art.textContent = c?.art ? '' : '♫';
    $(`#deck${n}Key`).textContent = `KEY ${c?.key || '—'}`;
    $(`#deck${n}Energy`).textContent = c ? `NRG ${pct(c.an.energy)}` : 'NRG —';
  }
  const cur = S.current?.track, nx = S.next;
  $('#nowTitle').textContent = cur?.title || 'Your next favorite';
  $('#nowArtist').textContent = cur ? cur.artist : 'Build a set to begin';
  const cover = $('#coverArt'); cover.style.backgroundImage = cur?.art ? `url("${cur.art}")` : ''; cover.classList.toggle('has-art', !!cur?.art);
  $('#upNextTitle').textContent = nx?.title || (S.started ? 'DJ is choosing…' : 'Nothing queued');
  $('#upNextArtist').textContent = nx ? `${nx.artist} · ${nx.an.bpm.toFixed(1)} BPM` : 'The DJ picks the next track live';
  const ua = $('#upNextArt'); ua.style.background = nx?.art ? `center/cover url("${nx.art}")` : ''; ua.textContent = nx?.art ? '' : '♫';
  $('#mixNow').disabled = !S.next || !S.started;
  if (S.started && cur) setMix(`Now playing: ${cur.title}`, `${cur.artist} · ${cur.an.bpm.toFixed(1)} BPM native · slot ${S.playedLog.length} of ${S.plan.energyCurve.length}${nx ? ` · next: ${nx.title}` : ''}`);
  renderCrate(); drawEnergy();
}
function updateText() {
  const now = S.ctx.currentTime, tr = S.transition, cur = S.current;
  for (const n of ['A', 'B']) {
    const d = S.decks[n], c = d.track, card = $(`#card${n}`);
    $(`#deck${n}State`).textContent = deckLabel(d);
    card.classList.toggle('onair', !!c && d === S.current && S.started);
    card.classList.toggle('cue', !!c && d !== S.current);
    if (c) {
      const r = d.anchor ? d.rate(now) : (tr?.to === d ? tr.rateB : 1);
      $(`#deck${n}Bpm`).textContent = (c.an.bpm * r).toFixed(1);
      $(`#deck${n}Pitch`).textContent = `${r >= 1 ? '+' : '−'}${Math.abs((r - 1) * 100).toFixed(1)}%`;
      $(`#meter${n}`).style.width = d.live ? `${clamp(d.level() * 260, 0, 100)}%` : '0%';
      $(`#lyric${n}`).textContent = lyricLine(c, d.pos(now));
    } else { $(`#deck${n}Bpm`).textContent = '—'; $(`#deck${n}Pitch`).textContent = '±0.0%'; $(`#meter${n}`).style.width = '0%'; $(`#lyric${n}`).textContent = '—'; }
  }
  const eff = cur?.live ? cur.effBpm() : null;
  $('#masterBpm').textContent = eff ? eff.toFixed(1) : '—';
  if (cur?.track && cur.live) {
    const p = cur.pos(now), dur = cur.track.an.duration;
    $('#elapsed').textContent = fmt(p); $('#remaining').textContent = '-' + fmt(dur - p);
    if (document.activeElement !== $('#seek')) $('#seek').value = Math.round(p / dur * 1000);
  }
  // blend panel
  const B = cur && other(cur), tb = B?.track;
  const gA = cur?.live ? cur.fader.gain.value : 0, gB = B?.live ? B.fader.gain.value : 0;
  $('#xfaderKnob').style.left = `${(cur === S.decks.A ? gB / (gA + gB || 1) : 1 - gB / (gA + gB || 1)) * 100}%`;
  if (!tb) {
    $('#transitionMatch').textContent = S.started ? (S.nextLoading ? 'Loading next track…' : 'Choosing next track…') : 'Waiting';
    for (const id of ['#beatMatch', '#phaseMatch', '#keyMatch', '#lyricMatch']) $(id).textContent = '—';
    $('#blendProgress').style.width = '0%'; $('#nextIn').textContent = ''; return;
  }
  if (tr) {
    const left = tr.T - now;
    $('#transitionMatch').textContent = left > 0
      ? `${S.auto ? '' : 'Auto off · outro '}${tr.synced ? 'Beat-matched blend' : 'Filter cut'} in ${fmt(left)}`
      : tr.synced ? `Blending · bass swap ${now < tr.mid ? 'on beat ' + (tr.L / 2 + 1) : 'done'}` : 'High-pass sweep out…';
    $('#nextIn').textContent = left > 0 ? `IN ${fmt(left)}` : 'MIXING';
    $('#blendProgress').style.width = `${clamp((now - tr.T) / (tr.end - tr.T), 0, 1) * 100}%`;
    setDetail('#beatMatch', `Tempo ${tb.an.bpm.toFixed(1)}${tr.mult !== 1 ? (tr.mult > 1 ? '×2' : '÷2') : ''} → ${tr.effA.toFixed(1)} (${tr.rateB >= 1 ? '+' : '−'}${Math.abs((tr.rateB - 1) * 100).toFixed(1)}%)`, tr.synced ? 'good' : 'warn');
    if (now >= tr.Tb && cur.live && B.live && tr.synced) {
      const fa = (cur.pos(now) - cur.track.an.beatOffset) / cur.track.an.beatLen, fb = (B.pos(now) - tb.an.beatOffset) / (tb.an.beatLen / tr.mult);
      const d = ((fa - fb) % 1 + 1.5) % 1 - 0.5; const ms = Math.round(d * 60 / tr.effA * 1000) || 0;
      setDetail('#phaseMatch', `Beat grids ${ms > 0 ? '+' : ''}${ms} ms apart ${Math.abs(ms) < 25 ? '· locked' : '· drifting'}`, Math.abs(ms) < 25 ? 'good' : 'warn');
    } else setDetail('#phaseMatch', `Phase: B starts on A's ${tr.L >= 16 ? 'phrase' : 'bar'} downbeat`, '');
  } else {
    $('#transitionMatch').textContent = 'Next track cued'; $('#nextIn').textContent = ''; $('#blendProgress').style.width = '0%';
    setDetail('#beatMatch', `Tempo ${tb.an.bpm.toFixed(1)} BPM`, ''); setDetail('#phaseMatch', 'Phase —', '');
  }
  const kc = keyCompat(cur?.track?.key, tb.key);
  setDetail('#keyMatch', cur?.track?.key && tb.key ? `Key ${cur.track.key} → ${tb.key} ${kc ? '· ' + kc : '· clash'}` : 'Key: not tagged', kc ? 'good' : '');
  const ly = tb.lyrics;
  setDetail('#lyricMatch', !ly?.found ? 'Lyrics: none found' : ly.instrumental ? 'Lyrics: instrumental' : `Lyrics: ${ly.mood}${ly.themeHits.length ? ' · ' + ly.themeHits.slice(0, 3).join(', ') : ''}${ly.explicit ? ' · explicit' : ''}`, ly?.themeHits?.length ? 'good' : '');
}
function setDetail(id, text, cls) { const el = $(id); el.textContent = text; el.className = cls || ''; }
function lyricLine(c, pos) {
  const ly = c.lyrics;
  if (!ly?.found) return 'No lyrics found (LRCLIB)';
  if (ly.instrumental) return 'Instrumental';
  if (ly.synced.length) { let line = ''; for (const l of ly.synced) { if (l.t <= pos) line = l.text; else break; } return line ? `♪ ${line}` : '♪ …'; }
  return `♪ ${ly.first}`;
}
function renderPlan() {
  const p = S.plan;
  $('#planBox').innerHTML = `<b>${esc(p.summary)}</b><br>${p.genres.map(g => `<span class="tag">${esc(g)}</span>`).join('')}${p.moods.map(g => `<span class="tag">${esc(g)}</span>`).join('')}<br>Tempo ${p.bpm[0]}–${p.bpm[1]} BPM<br>${p.avoidExplicit ? 'Clean lyrics only<br>' : ''}Planner: ${p.source === 'claude' ? 'Claude' : 'built-in rules'}`;
  $('#sourceStatus').textContent = p.source === 'claude' ? 'CLAUDE · AUDIUS · LRCLIB' : 'AUDIUS · LRCLIB';
}
function renderCrate() {
  clearTimeout(renderCrate.h);
  renderCrate.h = setTimeout(() => {
    const order = { deck: 0, ready: 1, loading: 2, new: 3, played: 4, failed: 5 };
    const list = [...S.pool.values()].sort((a, b) => order[a.status] - order[b.status] || b.textScore - a.textScore).slice(0, 40);
    $('#crateCount').textContent = [...S.pool.values()].filter(c => c.status === 'ready').length;
    $('#crateStatus').textContent = `${S.analyzing} analyzing`;
    if (!list.length) return;
    $('#crate').innerHTML = list.map(c => `<div class="crate-row"><div><strong>${esc(c.title)}</strong><span>${esc(c.artist)} · ${c.an ? c.an.bpm.toFixed(1) + ' BPM · NRG ' + pct(c.an.energy) : c.metaBpm ? '~' + c.metaBpm + ' BPM (tag)' : 'BPM ?'}${c.key ? ' · ' + c.key : ''}${c.lyrics?.found ? (c.lyrics.instrumental ? ' · instr.' : ' · lyrics ✓') : ''}</span></div><em class="${c.status}">${c.source !== 'audius' ? 'MINE · ' : ''}${c.request ? 'REQ · ' : ''}${{ deck: 'ON DECK', ready: 'READY', loading: 'ANALYZING…', new: 'queued', played: 'played', failed: 'failed' }[c.status]}</em></div>`).join('');
  }, 120);
}
function logDecision(c, j, kind) {
  const log = $('#brainLog'); if (log.querySelector('.muted-note')) log.innerHTML = '';
  const el = document.createElement('div'); el.className = 'decision' + (c.request ? ' request' : '');
  el.innerHTML = `<strong>${esc(kind)}: ${esc(c.title)} <span style="color:#8d8b96;font-weight:400">· ${esc(c.artist)}</span></strong><small>SLOT ${j.slot + 1} · TARGET ${pct(j.e)} NRG / ${j.T.toFixed(0)} BPM · DETECTED ${c.an.bpm.toFixed(1)} BPM (grid conf ${c.an.confidence.toFixed(1)}) · SCORE ${j.s.toFixed(1)}</small><ul>${j.why.map(w => `<li>${esc(w)}</li>`).join('')}</ul>`;
  log.prepend(el);
}

// =====================================================================  VISUALS
function fit(cv) { const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1, w = Math.round(r.width * dpr), h = Math.round(r.height * dpr); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); return [g, r.width, r.height]; }
function draw() {
  requestAnimationFrame(draw);
  if (!S.ctx) return;
  const now = S.ctx.currentTime;
  for (const n of ['A', 'B']) drawDeck(S.decks[n], $(`#wave${n}`), now, n === 'A' ? '#d3ff67' : '#a78bfa');
  drawTimeline(now); drawSpectrum();
  for (const n of ['A', 'B']) {
    const d = S.decks[n], dots = $(`#dots${n}`).children, an = d.track?.an;
    let on = -1;
    if (an && d.live) { const b = (d.pos(now) - an.beatOffset) / an.beatLen; if (b >= 0 && b % 1 < 0.3) on = Math.floor(b) % 4; }
    for (let i = 0; i < 4; i++) dots[i].classList.toggle('on', i === on);
  }
}
function drawDeck(d, cv, now, color) {
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const an = d?.track?.an;
  if (!an) { g.fillStyle = '#55545e'; g.font = '10px DM Mono, monospace'; g.fillText('EMPTY DECK', 10, h / 2 + 3); return; }
  const pos = d.pos(now), before = 5, span = 14, t0 = pos - before, X = t => (t - t0) / span * w, mid = h / 2;
  const tr = S.transition;
  if (tr && tr.from === d) { g.fillStyle = '#ffffff0d'; g.fillRect(X(tr.startPos), 0, X(tr.startPos + tr.L * an.beatLen) - X(tr.startPos), h); }
  // beat grid
  const k0 = Math.ceil((t0 - an.beatOffset) / an.beatLen), k1 = Math.floor((t0 + span - an.beatOffset) / an.beatLen);
  for (let k = k0; k <= k1; k++) {
    const x = X(an.beatOffset + k * an.beatLen), down = ((k % 4) + 4) % 4 === 0, phrase = ((k % 32) + 32) % 32 === 0;
    g.fillStyle = phrase ? '#ffffff70' : down ? '#ffffff38' : '#ffffff14'; g.fillRect(x, 0, phrase ? 2 : 1, h);
  }
  // waveform: height = RMS, brightness = bass share
  const bin = an.waveBin;
  for (let x = 0; x < w; x += 2) {
    const t = t0 + x / w * span, i = Math.floor(t / bin); if (i < 0 || i >= an.wave.length) continue;
    const a = an.wave[i], lo = an.waveLow[i], hgt = a * (h * 0.46);
    g.fillStyle = t < pos ? '#ffffff30' : color; g.globalAlpha = t < pos ? 1 : 0.45 + 0.55 * clamp(lo / (a + 1e-6) * 1.6, 0, 1);
    g.fillRect(x, mid - hgt, 1.5, hgt * 2);
  }
  g.globalAlpha = 1;
  const mark = (t, label, c) => { const x = X(t); if (x < 0 || x > w) return; g.fillStyle = c; g.fillRect(x, 0, 2, h); g.font = '8px DM Mono, monospace'; g.fillText(label, x + 3, 9); };
  mark(an.mixIn, 'IN', '#a78bfa'); mark(tr?.from === d ? tr.startPos : mixOutFor(an), 'MIX OUT', '#ffcf5c');
  g.fillStyle = '#fff'; g.fillRect(X(pos) - 1, 0, 2, h);
  g.fillStyle = '#ffffffaa'; g.font = '8px DM Mono, monospace'; g.fillText(`${fmt(pos)} / ${fmt(an.duration)}`, w - 70, h - 4);
}
function drawTimeline(now) {
  const [g, w, h] = fit($('#timeline')); g.clearRect(0, 0, w, h);
  const H = S.history, span = 180, X = t => w - (now - t) / span * w, pad = 14;
  if (!H.length) { g.fillStyle = '#55545e'; g.font = '10px DM Mono, monospace'; g.fillText('Tempo and crossfade appear here once the mix is playing', 10, h / 2); return; }
  // volume areas
  for (const [key, col] of [['ga', '#d3ff6730'], ['gb', '#a78bfa30']]) {
    g.beginPath(); g.moveTo(X(H[0].t), h);
    for (const s of H) g.lineTo(X(s.t), h - s[key] * (h - pad));
    g.lineTo(X(H[H.length - 1].t), h); g.closePath(); g.fillStyle = col; g.fill();
  }
  // bpm lines
  const vals = H.flatMap(s => [s.a, s.b]).filter(Boolean);
  let lo = Math.min(...vals), hi = Math.max(...vals); if (!vals.length) { lo = 100; hi = 130; }
  const c = (lo + hi) / 2, r = Math.max(3, (hi - lo) / 2 + 1); lo = c - r; hi = c + r;
  const Y = b => pad + (1 - (b - lo) / (hi - lo)) * (h - 2 * pad);
  g.font = '9px DM Mono, monospace'; g.fillStyle = '#77768088';
  for (const b of [lo + r * 0.2, c, hi - r * 0.2]) { g.fillRect(0, Y(b), w, 1); g.fillText(b.toFixed(1), 4, Y(b) - 3); }
  for (const [key, col] of [['a', '#d3ff67'], ['b', '#a78bfa']]) {
    g.beginPath(); let pen = false;
    for (const s of H) { if (s[key] == null) { pen = false; continue; } const x = X(s.t), y = Y(s[key]); pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
    g.strokeStyle = col; g.lineWidth = 2; g.stroke();
  }
  for (const e of S.events) { const x = X(e.t); if (x < 0) continue; g.fillStyle = '#ffcf5c'; g.fillRect(x, 0, 1, h); g.fillText(e.label, x + 3, 10); }
}
function drawEnergy() {
  const cv = $('#energyChart'); if (!S.plan) return;
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const cur = S.plan.energyCurve, n = cur.length, X = i => 10 + i / (n - 1) * (w - 20), Y = e => h - 12 - e * (h - 24);
  g.strokeStyle = '#ffffff55'; g.setLineDash([4, 4]); g.beginPath(); cur.forEach((e, i) => i ? g.lineTo(X(i), Y(e)) : g.moveTo(X(i), Y(e))); g.stroke(); g.setLineDash([]);
  g.fillStyle = '#d3ff67'; g.strokeStyle = '#d3ff67'; g.beginPath();
  S.playedLog.forEach((p, i) => { const x = X(Math.min(i, n - 1)), y = Y(p.energy); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  S.playedLog.forEach((p, i) => { g.beginPath(); g.arc(X(Math.min(i, n - 1)), Y(p.energy), 3.5, 0, 7); g.fill(); });
  g.fillStyle = '#77768088'; g.font = '9px DM Mono, monospace'; g.fillText('slot 1', 8, h - 1); g.fillText(`slot ${n}`, w - 40, h - 1);
}
function drawSpectrum() {
  const cv = $('#spectrum'); if (!cv.offsetParent) return;
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const data = new Uint8Array(S.analyser.frequencyBinCount); S.analyser.getByteFrequencyData(data);
  const N = 96, cx = w / 2, cy = h / 2, r0 = 102;
  for (let i = 0; i < N; i++) {
    const v = data[Math.floor(Math.pow(i / N, 1.7) * data.length * 0.7)] / 255, a = i / N * Math.PI * 2 - Math.PI / 2, len = 3 + v * 30;
    g.strokeStyle = `hsla(${80 + i / N * 180},90%,70%,${0.25 + v * 0.75})`; g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); g.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len)); g.stroke();
  }
}

// =====================================================================  REQUESTS
async function searchRequest() {
  const q = $('#requestSearch').value.trim(); if (!q) return;
  $('#searchResults').innerHTML = '<p>Searching…</p>';
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const mine = [...S.library.map(t => S.pool.get(t.id) || localCandidate(t)), ...S.files]
    .filter(c => words.every(w => `${c.title} ${c.artist} ${c.genre} ${c.tags}`.toLowerCase().includes(w))).slice(0, 15);
  const rs = (await audius(`tracks/search?query=${encodeURIComponent(q)}&limit=20`).catch(() => [])).filter(usable).map(toCandidate);
  const list = [...mine, ...rs];
  $('#searchResults').innerHTML = list.map((c, i) => `<div class="search-result"><img src="${esc(c.art)}" alt=""><div><strong>${c.source !== 'audius' ? '<span class="mine">MY MUSIC</span> ' : ''}${esc(c.title)}</strong><span>${esc(c.artist)}${c.genre ? ' · ' + esc(c.genre) : ''}${c.metaBpm ? ' · ' + Math.round(c.metaBpm) + ' BPM' : ''}${c.duration ? ' · ' + fmt(c.duration) : ''}</span></div><button data-i="${i}">+ Add</button></div>`).join('')
    || '<p>Nothing found in your music or on Audius.</p>';
  $('#searchResults').querySelectorAll('[data-i]').forEach(btn => btn.onclick = () => {
    let c = list[+btn.dataset.i]; c = S.pool.get(c.id) || c; S.pool.set(c.id, c);
    if (c.status === 'played' || c.status === 'deck') return toast('Already played or on deck');
    c.request = true; c.textScore = S.plan ? textScore(c) : 0;
    if (c.status === 'failed') c.status = 'new';
    $('#modal').classList.remove('open');
    toast(`"${c.title}" requested: analyzing…`);
    if (c.status === 'ready') onCandidateReady(c); else pump();
  });
}

// =====================================================================  WIRING
$('#createSet').onclick = buildSet;
document.querySelectorAll('.chip').forEach(x => x.onclick = () => { $('#prompt').value = x.dataset.prompt; if (x.dataset.energy) $('#energy').value = x.dataset.energy; });
document.querySelectorAll('[data-scroll]').forEach(x => x.onclick = () => $(x.dataset.scroll).scrollIntoView({ behavior: 'smooth' }));
for (const s of ['#requestButton', '#requestButton2']) $(s).onclick = () => { $('#modal').classList.add('open'); $('#requestSearch').focus(); loadLibrary(); };
$('#closeModal').onclick = () => $('#modal').classList.remove('open');
$('#modal').onclick = e => { if (e.target.id === 'modal') $('#modal').classList.remove('open'); };
$('#searchRequest').onclick = searchRequest;
$('#requestSearch').onkeydown = e => { if (e.key === 'Enter') searchRequest(); };
$('#startMix').onclick = togglePlay; $('#playButton').onclick = togglePlay;
$('#mixNow').onclick = blendNow; $('#nextTrack').onclick = blendNow;
$('#volUp').onclick = () => { S.volume = clamp(S.volume + 0.1, 0, 1.2); if (S.masterGain) S.masterGain.gain.value = S.volume; toast(`Volume ${pct(S.volume)}`); };
$('#volDown').onclick = () => { S.volume = clamp(S.volume - 0.1, 0, 1.2); if (S.masterGain) S.masterGain.gain.value = S.volume; toast(`Volume ${pct(S.volume)}`); };
$('#seek').onchange = () => {
  const d = S.current; if (!d?.live || !d.track) return;
  if (S.transition) { if (S.ctx.currentTime >= S.transition.T - 0.5) return toast('Can’t seek during a blend'); cancelTransition(); }
  const p = +$('#seek').value / 1000 * d.track.an.duration;
  d.start(S.ctx.currentTime + 0.03, p, d.rate());
};
window.addEventListener('resize', () => drawEnergy());
// auto blend: changing a setting re-plans a blend that hasn't started yet (the main loop schedules it again)
function replanBlend() { if (S.transition && S.ctx.currentTime < S.transition.T - 1) cancelTransition(); }
$('#autoBlend').onchange = e => {
  S.auto = e.target.checked; $('#playLen').disabled = !S.auto; replanBlend();
  toast(S.auto ? 'Auto blend on' : 'Auto blend off: songs play to the outro, or press BLEND NOW');
};
$('#playLen').onchange = e => { S.playLen = +e.target.value; replanBlend(); toast(S.playLen ? `Blending every ~${S.playLen / 60} min` : 'Playing full songs'); };
// add songs from anywhere on this computer (this session only)
$('#addFiles').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => {
  const files = [...e.target.files].filter(f => /^audio\//.test(f.type) || /\.(mp3|m4a|aac|wav|ogg|flac|opus|webm)$/i.test(f.name));
  for (const f of files) { const c = fileCandidate(f); if (S.plan) c.textScore = textScore(c); S.files.push(c); S.pool.set(c.id, c); }
  e.target.value = ''; renderLibraryInfo(); pump();
  toast(files.length ? `Added ${files.length} song${files.length > 1 ? 's' : ''}: analyzing…` : 'No audio files selected');
};
loadLibrary();
