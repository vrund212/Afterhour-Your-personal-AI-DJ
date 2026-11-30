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
export async function jamendo(query, limit = 40) {
  if (!S.config.jamendo) return [];
  const r = await fetch(`/api/jamendo/search?query=${encodeURIComponent(query)}&limit=${limit}`); if (!r.ok) return [];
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
  return s + Math.log10(c.plays + 1) * 0.35 + Math.min(c.hits, 3) * 0.6;
}

// ---------------------------------------------------------------- build a set
export async function searchCatalogs(plan, src) {
  if (src !== 'audius') for (const t of await loadLibrary()) if (!S.pool.has(t.id)) S.pool.set(t.id, localCandidate(t));
  if (src !== 'local') {
    const [au, ja] = await Promise.all([
      Promise.all(plan.queries.map(q => audius(`tracks/search?query=${encodeURIComponent(q)}&limit=40`).catch(() => []))),
      Promise.all(plan.queries.slice(0, 6).map(q => jamendo(q, 30).catch(() => []))),
    ]);
    for (const t of au.flat()) { if (!usable(t)) continue; const c = S.pool.get(t.id) || toCandidate(t); c.hits++; S.pool.set(t.id, c); }
    for (const t of ja.flat()) { if (!(t.duration >= 90 && t.duration <= 480)) continue; const c = S.pool.get(t.id) || jamendoCandidate(t); c.hits++; S.pool.set(t.id, c); }
    if (S.pool.size < 6) for (const t of (await audius(`tracks/search?query=${encodeURIComponent(plan.genres[0] || 'dance')}&limit=40`).catch(() => []))) if (usable(t) && !S.pool.has(t.id)) S.pool.set(t.id, { ...toCandidate(t), hits: 1 });
  }
  for (const c of S.pool.values()) if (c.status === 'new' || c.status === 'ready') c.textScore = textScore(c);
}

// ---------------------------------------------------------------- background prep
export function prepPriority(c, targetBpm) {
  let p = (c.request ? 1000 : 0) + c.textScore + (c.famous && S.plan?.crowdPleasers ? 1 : 0);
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
    if (!todo || (readyCount >= (S.runway?.want ? 14 : 8) && !todo.request)) break;      // ~8 analysed songs keeps Word Echo / Beat Lock options open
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
