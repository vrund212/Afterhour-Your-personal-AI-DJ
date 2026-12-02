// The crate: catalog search (Audius, Jamendo, your music, session files), background download + analysis,
// lyrics, word timing (LRCLIB lines, optional Whisper) and the crate-wide word index.
import { S, $, toast, octaveNear } from './state.js';
import { analyze, sha1Hex } from './analysis.js';
import { camelot } from './keys.js';
import { parseSynced, wordsFromLines, wordsFromWhisper, lyricStats, isIndicText, correctVocals, markInstrumental, languages } from './words.js';
import * as hooks from './hooks.js';

const INDIC = new Set(['hindi', 'punjabi', 'urdu']);
const ISO = { hindi: 'hi', punjabi: 'pa', urdu: 'ur', tamil: 'ta', telugu: 'te', marathi: 'mr', bengali: 'bn', gujarati: 'gu', spanish: 'es', portuguese: 'pt', french: 'fr', korean: 'ko', japanese: 'ja', arabic: 'ar', english: 'en' };

export async function audius(path) { const r = await fetch(`/api/audius/${path}`); if (!r.ok) throw Error(`Audius ${r.status}`); return (await r.json()).data || []; }
export async function jamendo(query, limit = 40, offset = 0) {
  if (!S.config.jamendo) return [];
  const r = await fetch(`/api/jamendo/search?query=${encodeURIComponent(query)}&limit=${limit}&offset=${offset}`); if (!r.ok) return [];
  return (await r.json()).data || [];
}
const base = { status: 'new', hits: 0, request: false, textScore: 0, plays: 0, famous: false, lang: '' };
export function toCandidate(t) {
  return {
    ...base, id: t.id, source: 'audius', cacheKey: `au-${t.id}`, title: t.title, artist: t.user?.name || 'Unknown', genre: t.genre || '', mood: t.mood || '', tags: t.tags || '',
    metaBpm: t.bpm > 40 ? +t.bpm : null, key: camelot(t.musical_key), keyName: t.musical_key || '',
    art: t.artwork?.['480x480'] || t.artwork?.['150x150'] || '', duration: t.duration, plays: t.play_count || 0,
  };
}
export function jamendoCandidate(t) {
  return {
    ...base, id: t.id, source: 'jamendo', cacheKey: `ja-${t.id.slice(1)}`, title: t.title, artist: t.artist || 'Unknown', genre: t.genre || '', mood: '', tags: t.tags || '',
    lang: Object.entries(ISO).find(([, c]) => c === t.lang)?.[0] || '', metaBpm: null, key: null, art: t.art || '', duration: t.duration, license: t.license || '', vocal: t.vocal || '',
  };
}
// a song from the local reserve or an Internet Archive search (normalised rows from reserve.py)
const CACHE_PREFIX = { audius: id => `au-${id}`, jamendo: id => `ja-${id.slice(1)}`, archive: id => `ia-${id.slice(2)}` };
export function rowCandidate(r) {
  return {
    ...base, id: r.id, source: r.source, cacheKey: CACHE_PREFIX[r.source](r.id), title: r.title, artist: r.artist || 'Unknown',
    genre: r.genre || '', mood: r.mood || '', tags: [r.tags, r.album].filter(Boolean).join(' '), lang: r.lang || '',
    metaBpm: r.bpm > 40 ? r.bpm : null, key: camelot(r.key), keyName: r.key || '', art: r.art || '', duration: r.duration,
    plays: r.plays || 0, license: r.license || '',
  };
}
export async function reserveSearch(q, limit = 100, offset = 0) {
  const r = await fetch(`/api/reserve/search?q=${encodeURIComponent(q)}&limit=${limit}&offset=${offset}${S.config.jamendo ? '' : '&sources=audius,archive'}`);
  return r.ok ? (await r.json()).data || [] : [];
}
export async function archiveSearch(q, albums = 8) {
  const r = await fetch(`/api/archive/search?query=${encodeURIComponent(q)}&albums=${albums}`);
  return r.ok ? (await r.json()).data || [] : [];
}
export function localCandidate(t) {
  return {
    ...base, id: t.id, source: 'local', cacheKey: `lo-${t.hash}`, url: `/api/localfile/${t.id}`, title: t.title || 'Untitled', artist: t.artist || 'My music',
    genre: t.genre || '', tags: [t.folder, t.album, t.lang, t.famous ? 'hits' : ''].filter(Boolean).join(' '), lang: t.lang || '', famous: !!t.famous,
    metaBpm: t.bpm > 40 ? t.bpm : null, key: camelot(t.key), keyName: t.key || '', art: t.hasArt ? `/api/localart/${t.id}` : '', duration: null, hits: 1,
  };
}
export function fileCandidate(f) {
  const stem = f.name.replace(/\.[^.]+$/, '').replace(/^\d{1,3}[\s._-]+/, '').replace(/_/g, ' ');
  const [artist, ...rest] = stem.includes(' - ') ? stem.split(' - ') : ['', stem];
  const folders = (f.webkitRelativePath || '').split('/').slice(0, -1);
  return {
    ...base, id: 'F' + (++S.fileSeq), source: 'file', file: f, title: rest.join(' - ').trim() || stem, artist: artist.trim() || 'My music',
    tags: folders.join(' '), lang: langOfFolders(folders), famous: folders.some(x => /^(hits|famous)$/i.test(x)), metaBpm: null, key: null, art: '', duration: null, hits: 1,
  };
}
function langOfFolders(folders) {
  const L = languages();
  for (const x of folders) for (const [name, l] of Object.entries(L)) if (!name.startsWith('_') && [name, ...(l.aliases || [])].includes(x.toLowerCase())) return name;
  return '';
}

export async function loadLibrary() {
  try { const r = await (await fetch('/api/local')).json(); S.library = r.tracks; S.libraryFolder = r.folder; } catch { S.library = []; }
  hooks.libraryChanged(); return S.library;
}

// ---------------------------------------------------------------- songs you've heard (kept across sessions)
// A song played in the last few days is pushed down the crate so every set sounds fresh.
const HEARD = 'dj.heard', DAY = 864e5;
function heardMap() { try { return JSON.parse(localStorage.getItem(HEARD) || '{}'); } catch { return {}; } }
export function rememberPlayed(c) {
  const m = heardMap(), now = Date.now(); m[c.id] = { t: now, a: c.artist };
  for (const [k, v] of Object.entries(m)) if (now - v.t > 30 * DAY) delete m[k];
  try { localStorage.setItem(HEARD, JSON.stringify(m)); } catch { }
}
export function heardPenalty(c) {
  const h = heardMap()[c.id]; if (!h) return 0;
  const days = (Date.now() - h.t) / DAY;
  return days < 2 ? 4 : days < 7 ? 2.5 : days < 30 ? 1 : 0;
}
export const recentArtists = () => [...new Set(Object.values(heardMap()).sort((a, b) => b.t - a.t).map(h => h.a).filter(Boolean))].slice(0, 30);

// ---------------------------------------------------------------- scoring helpers
export function langMatch(c) {
  const p = S.plan, terms = p?.langTerms || []; if (!terms.length) return null;
  const hay = ` ${c.title} ${c.genre} ${c.tags} `.toLowerCase(), L = languages();
  const langs = (p.language || '').toLowerCase().split(/[,/&]| and /).map(x => x.trim()).filter(Boolean)
    .map(x => Object.keys(L).find(n => n === x || (L[n].aliases || []).includes(x)) || x);
  return terms.some(t => new RegExp(`(^|[^\\p{L}])${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\p{L}])`, 'u').test(hay))
    || langs.some(l => (L[l]?.script && new RegExp(`[${L[l].script}]`, 'u').test(hay)) || c.lang === l);
}
export const usable = t => t && t.duration >= 90 && t.duration <= 480 && t.is_streamable !== false && !t.is_delete && t.access?.stream !== false;
export function textScore(c) {
  const p = S.plan, hay = `${c.title} ${c.genre} ${c.mood} ${c.tags}`.toLowerCase(); let s = 0;
  for (const g of p.genres) if (hay.includes(g.toLowerCase())) s += 2;
  for (const m of p.moods) if (hay.includes(m.toLowerCase())) s += 1;
  for (const t of p.themes) if (hay.includes(t)) s += 0.5;
  c.langMatch = langMatch(c);
  if (c.langMatch === true) s += 3; else if (c.langMatch === false && c.source !== 'local' && c.source !== 'file') s -= 1.5;
  if (c.metaBpm) { const b = octaveNear(c.metaBpm, (p.bpm[0] + p.bpm[1]) / 2); if (b >= p.bpm[0] - 4 && b <= p.bpm[1] + 4) s += 1; }
  return s + Math.log10(c.plays + 1) * 0.35 + Math.min(c.hits, 3) * 0.6 - heardPenalty(c) + claudeBonus(c) - (c.usedBefore ? 2.5 : 0);
}
// Claude's pick for the prompt dominates: fit 10 -> +7, fit 5 -> +1, not picked -> -1, rejected -> -12 (never analysed
// while anything else is left)
export function claudeBonus(c) {
  if (c.claudeReject) return -12;
  if (c.claudeFit != null) return (c.claudeFit - 4) * 1.2;
  return S.curated ? -1 : 0;
}

// ---------------------------------------------------------------- Claude picks the songs that fit the prompt
export async function curate(plan, brief) {
  const all = [...S.pool.values()].filter(c => c.status === 'new' || c.status === 'ready');
  const mine = all.filter(c => c.source === 'local' || c.source === 'file');
  // what Claude sees: your songs, then catalog songs ranked by text fit with randomness, fresh before used
  const rest = all.filter(c => !mine.includes(c)).map(c => [c, c.textScore + (c.usedBefore ? 0 : 3) + Math.random() * 4]).sort((a, b) => b[1] - a[1]).map(x => x[0]);
  const list = [...mine.slice(0, 150), ...rest].slice(0, 400);
  const songs = list.map((c, i) => ({
    i, title: c.title, artist: c.artist, genre: c.genre || undefined, mood: c.mood || undefined,
    tags: (c.tags || '').slice(0, 80) || undefined, lang: c.lang || undefined, bpm: c.metaBpm ? Math.round(c.metaBpm) : undefined,
    min: c.duration ? +(c.duration / 60).toFixed(1) : undefined, plays: c.plays || undefined, mine: mine.includes(c) || undefined, used: c.usedBefore || undefined,
  }));
  const p = { summary: plan.summary, language: plan.language, genres: plan.genres, moods: plan.moods, bpm: plan.bpm, themes: plan.themes, avoidExplicit: plan.avoidExplicit, crowdPleasers: plan.crowdPleasers };
  let res = null;
  try { res = await (await fetch('/api/curate', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brief, plan: p, songs }) })).json(); } catch { }
  if (!res?.picks) return null;
  for (const c of list) { c.claudeFit = null; c.claudeWhy = ''; c.claudeReject = false; }
  for (const { i, fit, why } of res.picks) { list[i].claudeFit = fit; list[i].claudeWhy = why; }
  for (const i of res.reject) if (list[i].claudeFit == null) list[i].claudeReject = true;
  S.curated = true; res.fresh = res.picks.filter(p => !list[p.i].usedBefore).length;
  for (const c of all) c.textScore = textScore(c);
  hooks.crateChanged();
  return res;
}

// run async jobs with at most n at a time (a big crate is ~150 catalog requests)
async function throttled(jobs, n) {
  const out = new Array(jobs.length); let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, jobs.length) }, async () => { while (next < jobs.length) { const i = next++; out[i] = await jobs[i](); } }));
  return out;
}

// ---------------------------------------------------------------- build a set
export async function searchCatalogs(plan, src) {
  if (src !== 'audius') for (const t of await loadLibrary()) if (!S.pool.has(t.id)) S.pool.set(t.id, localCandidate(t));
  if (src !== 'local') {
    // a big, different crate every build: each query is searched by relevance AND by a random order/page
    // (popular / recent, deeper pages), plus the plan's genres on their own
    const pick = a => a[Math.floor(Math.random() * a.length)];
    const qs = [...new Set([...plan.queries, ...(plan.genres || []).slice(0, 4)])];
    const reqs = qs.flatMap(q => {
      // first page + 3 random deeper pages (up to ~500 songs deep): far past the usual top results
      const [p1, p2, p3] = [50, 100, 150, 200, 250, 300, 350, 400, 450].sort(() => Math.random() - 0.5);
      return [
        `tracks/search?query=${encodeURIComponent(q)}&limit=50`,
        `tracks/search?query=${encodeURIComponent(q)}&limit=50&offset=${p1}`,
        `tracks/search?query=${encodeURIComponent(q)}&limit=50&offset=${p2}`,
        `tracks/search?query=${encodeURIComponent(q)}&limit=50&sort_method=${pick(['popular', 'recent'])}&offset=${p3}`,
      ];
    });
    // the genre charts Claude chose: trending this week / month / all time, plus underground trending
    for (const g of plan.audiusGenres || []) for (const time of ['week', 'month', 'allTime']) reqs.push(`tracks/trending?genre=${encodeURIComponent(g)}&time=${time}`);
    if (plan.audiusGenres?.length) reqs.push('tracks/trending/underground?limit=100');
    const [au, ja, rs, ia] = await Promise.all([
      throttled(reqs.map(r => () => audius(r).catch(() => [])), 16),
      throttled(qs.slice(0, 16).map(q => () => jamendo(q, 50, pick([0, 0, 50, 100, 150])).catch(() => [])), 6),
      // the local reserve (every song ever seen + the background harvest): instant, any depth
      throttled(qs.map(q => () => reserveSearch(q, 120, pick([0, 0, 100, 300, 600, 1000])).catch(() => [])), 8),
      // Internet Archive netlabels (Creative Commons albums)
      throttled(qs.slice(0, 8).map(q => () => archiveSearch(q, 6).catch(() => [])), 4),
    ]);
    for (const r of [...rs.flat(), ...ia.flat()]) {
      if (!(r.duration >= 90 && r.duration <= 480)) continue;
      const c = S.pool.get(r.id) || rowCandidate(r); c.hits++; S.pool.set(r.id, c);
    }
    for (const t of au.flat()) { if (!usable(t)) continue; const c = S.pool.get(t.id) || toCandidate(t); c.hits++; S.pool.set(t.id, c); }
    for (const t of ja.flat()) { if (!(t.duration >= 90 && t.duration <= 480)) continue; const c = S.pool.get(t.id) || jamendoCandidate(t); c.hits++; S.pool.set(t.id, c); }
    if (S.pool.size < 6) for (const t of (await audius(`tracks/search?query=${encodeURIComponent(plan.genres[0] || 'dance')}&limit=40`).catch(() => []))) if (usable(t) && !S.pool.has(t.id)) S.pool.set(t.id, { ...toCandidate(t), hits: 1 });
  }
  // songs prepared in earlier sessions (in the analysis cache) count as used: fresh ones go first
  let used = new Set(); try { used = new Set((await (await fetch('/api/analysis-keys')).json()).keys); } catch { }
  for (const c of S.pool.values()) if (c.source === 'audius' || c.source === 'jamendo' || c.source === 'archive') c.usedBefore = used.has(c.cacheKey) || heardPenalty(c) > 0;
  for (const c of S.pool.values()) if (c.status === 'new' || c.status === 'ready') { c.textScore = textScore(c); c.jitter = Math.random() * 4; }
}

// ---------------------------------------------------------------- background prep
export function prepPriority(c, targetBpm) {
  let p = (c.request ? 1000 : 0) + c.textScore + (c.jitter || 0) + (c.famous && S.plan?.crowdPleasers ? 1 : 0);
  const want = S.runway?.want;   // a request runway needs bridge songs between two tempos: analyse those first
  if (want && c.metaBpm) { const b = octaveNear(c.metaBpm, (want.lo + want.hi) / 2); if (b >= want.lo - 1 && b <= want.hi + 1) p += 6; }
  if (c.metaBpm && targetBpm) p += 2 * (1 - Math.min(1, Math.abs(octaveNear(c.metaBpm, targetBpm) - targetBpm) / targetBpm / 0.12));
  return p;
}
export function pump() {
  const T = hooks.targetBpm();
  while (S.analyzing < 2) {
    const readyCount = [...S.pool.values()].filter(c => c.status === 'ready').length;
    const todo = [...S.pool.values()].filter(c => c.status === 'new').sort((a, b) => prepPriority(b, T) - prepPriority(a, T))[0];
    if (!todo || (readyCount >= (S.runway?.want ? 18 : 12) && !todo.request)) break;     // ~12 analysed songs: more choice for every blend
    prepare(todo);
  }
  hooks.crateChanged();
}
export async function fetchBytes(c) {
  if (c.file) return c.file.arrayBuffer();
  const r = await fetch(c.url || `/api/stream/${c.id}`);
  if (!r.ok) throw Error(`download ${r.status}`);
  return r.arrayBuffer();
}
async function prepare(c) {
  c.status = 'loading'; S.analyzing++; hooks.crateChanged();
  try {
    c.bytes = await fetchBytes(c);
    if (c.source === 'file' && !c.cacheKey) c.cacheKey = `fi-${await sha1Hex(c.bytes)}`;
    const [res, ly] = await Promise.all([analyze(c.bytes, { metaBpm: c.metaBpm }, c.cacheKey), fetchLyrics(c)]);
    const an = res.an;
    if (an.duration > 660 || an.duration < 45) throw Error('song must be 45 s to 11 min');
    c.duration = an.duration; c.an = an; c.lyrics = ly; c.cached = res.cached;
    if (!c.key && an.key) { c.keyDetected = true; }
    applyTiming(c);
    if (S.config.whisper && c.source !== 'file') await checkTranscript(c);
    c.status = 'ready';
  } catch (e) { c.status = 'failed'; c.error = e.message; c.bytes = null; console.warn('prep failed', c.title, e); }
  finally { S.analyzing--; hooks.candidateReady(c); pump(); }
}

// ---------------------------------------------------------------- lyrics + word timing
export async function fetchLyrics(c) {
  try {
    const r = await (await fetch(`/api/lyrics?title=${encodeURIComponent(c.title)}&artist=${encodeURIComponent(c.artist)}`)).json();
    if (!r.found) return { found: false };
    if (r.instrumental) return { found: true, instrumental: true, themeHits: [], mood: 'instrumental', explicit: false };
    return { found: true, instrumental: false, plain: r.plain, synced: r.synced, ...lyricStats(r.plain, S.plan?.themes || []), first: r.plain.split('\n').find(l => l.trim()) || '' };
  } catch { return { found: false }; }
}
const isIndic = c => INDIC.has(c.lang) || (c.lyrics?.plain && isIndicText(c.lyrics.plain)) || /[ऀ-ॿ਀-੿]/.test(c.title);
export function applyTiming(c) {
  const ly = c.lyrics;
  if (c.whisper) c.timed = wordsFromWhisper(c.whisper, c.an, isIndic(c));
  else if (ly?.found && ly.synced) c.timed = wordsFromLines(parseSynced(ly.synced), c.an, isIndic(c));
  else c.timed = null;
  if (c.timed) { correctVocals(c.an, c.timed); S.wordIndex.set(c.id, c.timed.words); }
  else S.wordIndex.remove(c.id);
  if (!c.timed && (ly?.instrumental || c.vocal === 'instrumental')) markInstrumental(c.an);
}
// Level 2 (optional): faster-whisper word timestamps, cached on the server
export async function checkTranscript(c) {
  try {
    const r = await (await fetch(`/api/transcribe/${c.id}`)).json();
    if (r.status === 'done') useTranscript(c, r.result); else c.tx = r.status;
  } catch { }
}
function useTranscript(c, tr) {
  c.whisper = { segments: tr.segments, words: tr.words }; c.tx = 'done';
  if (!c.lyrics?.found || c.lyrics.instrumental) {
    const plain = tr.segments.map(s => s.text).join('\n');
    if (plain.trim()) c.lyrics = { found: true, instrumental: false, plain, synced: '', fromWhisper: true, ...lyricStats(plain, S.plan?.themes || []), first: tr.segments[0]?.text || '' };
  }
  if (c.an) applyTiming(c);
}
// every few seconds: transcribe the top 8 candidates (requests first), poll the ones in progress
export async function transcribeTick(topIds) {
  if (!S.config.whisper) return;
  const want = [...S.pool.values()].filter(c => c.an && c.source !== 'file' && c.tx !== 'done' && (c.request || topIds.has(c.id)) && !['played', 'failed'].includes(c.status));
  for (const c of want) {
    if (!c.tx || c.tx === 'not started' || c.tx === 'no audio yet') {
      const lang = ISO[c.lang] || ISO[(S.plan?.language || '').toLowerCase().split(/[,/&]/)[0].trim()] || '';
      try { const r = await (await fetch(`/api/transcribe/${c.id}?lang=${lang}`, { method: 'POST' })).json(); c.tx = r.status; if (r.status === 'done') useTranscript(c, r.result); } catch { }
    } else if (c.tx === 'queued' || c.tx === 'running') {
      try { const r = await (await fetch(`/api/transcribe/${c.id}`)).json(); if (r.status === 'done') { useTranscript(c, r.result); hooks.crateChanged(); } else c.tx = r.status; } catch { }
    }
  }
}

// ---------------------------------------------------------------- "Prepare library": analyse every local song once, in the background
export async function prepareLibrary(onProgress) {
  if (S.prepLib?.running) { S.prepLib.stop = true; return; }
  const lib = await loadLibrary(), todo = lib.filter(t => !t.analyzed);
  S.prepLib = { running: true, stop: false, done: 0, total: todo.length };
  onProgress();
  for (const t of todo) {
    if (S.prepLib.stop) break;
    try { const bytes = await fetchBytes({ url: `/api/localfile/${t.id}` }); await analyze(bytes, { metaBpm: t.bpm > 40 ? t.bpm : null }, `lo-${t.hash}`); t.analyzed = true; }
    catch (e) { console.warn('library prep failed', t.title, e); }
    S.prepLib.done++; onProgress();
  }
  S.prepLib.running = false; onProgress(); loadLibrary();
}
