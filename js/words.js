// Lyrics -> timed, beat-snapped, normalised words, plus the crate-wide word index used by Word Echo.
// Pure module (no DOM) so it can be unit tested with node.

let LANGS = {};
let STOP = new Set(), POS = new Set(), NEG = new Set(), EXPL = new Set(), INDIC_STOP = new Set();
export function setLanguages(data) {
  LANGS = data || {};
  STOP = new Set(); POS = new Set(); NEG = new Set(); EXPL = new Set(); INDIC_STOP = new Set();
  for (const [name, l] of Object.entries(LANGS)) {
    if (name.startsWith('_')) continue;
    for (const w of l.stopwords || []) STOP.add(w);
    for (const w of l.pos || []) POS.add(w);
    for (const w of l.neg || []) NEG.add(w);
    for (const w of l.explicit || []) EXPL.add(w);
    if (['hindi', 'punjabi', 'urdu'].includes(name)) for (const w of l.stopwords || []) INDIC_STOP.add(w);
  }
  for (const w of LANGS.english?.stopwords || []) INDIC_STOP.delete(w);   // "the", "to"... are English too
  // romanised Hindi / Punjabi has many spellings ("teraa"/"tera"): also match the folded form
  for (const set of [STOP, POS, NEG, EXPL]) for (const w of [...set]) set.add(fold(w));
}
export const languages = () => LANGS;

// ---------------------------------------------------------------- transliteration (Devanagari, Gurmukhi -> Latin)
const DEV = {
  vowels: { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ee', 'उ': 'u', 'ऊ': 'oo', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au', 'ऑ': 'o' },
  matras: { 'ा': 'aa', 'ि': 'i', 'ी': 'ee', 'ु': 'u', 'ू': 'oo', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au', 'ॉ': 'o' },
  cons: { 'क': 'k', 'ख': 'kh', 'ग': 'g', 'घ': 'gh', 'ङ': 'n', 'च': 'ch', 'छ': 'chh', 'ज': 'j', 'झ': 'jh', 'ञ': 'n', 'ट': 't', 'ठ': 'th', 'ड': 'd', 'ढ': 'dh', 'ण': 'n', 'त': 't', 'थ': 'th', 'द': 'd', 'ध': 'dh', 'न': 'n', 'प': 'p', 'फ': 'ph', 'ब': 'b', 'भ': 'bh', 'म': 'm', 'य': 'y', 'र': 'r', 'ल': 'l', 'व': 'v', 'श': 'sh', 'ष': 'sh', 'स': 's', 'ह': 'h', 'क़': 'q', 'ख़': 'kh', 'ग़': 'gh', 'ज़': 'z', 'ड़': 'r', 'ढ़': 'rh', 'फ़': 'f', 'य़': 'y' },
  nukta: { 'ज': 'z', 'फ': 'f', 'ड': 'r', 'ढ': 'rh', 'क': 'q', 'ख': 'kh', 'ग': 'gh' },
  virama: '्', nuktaCh: '़', nasal: { 'ं': 'n', 'ँ': 'n', 'ः': 'h' },
};
const GUR = {
  vowels: { 'ਅ': 'a', 'ਆ': 'aa', 'ਇ': 'i', 'ਈ': 'ee', 'ਉ': 'u', 'ਊ': 'oo', 'ਏ': 'e', 'ਐ': 'ai', 'ਓ': 'o', 'ਔ': 'au' },
  matras: { 'ਾ': 'aa', 'ਿ': 'i', 'ੀ': 'ee', 'ੁ': 'u', 'ੂ': 'oo', 'ੇ': 'e', 'ੈ': 'ai', 'ੋ': 'o', 'ੌ': 'au' },
  cons: { 'ਕ': 'k', 'ਖ': 'kh', 'ਗ': 'g', 'ਘ': 'gh', 'ਙ': 'n', 'ਚ': 'ch', 'ਛ': 'chh', 'ਜ': 'j', 'ਝ': 'jh', 'ਞ': 'n', 'ਟ': 't', 'ਠ': 'th', 'ਡ': 'd', 'ਢ': 'dh', 'ਣ': 'n', 'ਤ': 't', 'ਥ': 'th', 'ਦ': 'd', 'ਧ': 'dh', 'ਨ': 'n', 'ਪ': 'p', 'ਫ': 'ph', 'ਬ': 'b', 'ਭ': 'bh', 'ਮ': 'm', 'ਯ': 'y', 'ਰ': 'r', 'ਲ': 'l', 'ਵ': 'v', 'ੜ': 'r', 'ਸ': 's', 'ਹ': 'h', 'ਸ਼': 'sh', 'ਖ਼': 'kh', 'ਗ਼': 'gh', 'ਜ਼': 'z', 'ਫ਼': 'f', 'ਲ਼': 'l' },
  nukta: { 'ਸ': 'sh', 'ਜ': 'z', 'ਫ': 'f', 'ਖ': 'kh', 'ਗ': 'gh', 'ਲ': 'l' },
  virama: '੍', nuktaCh: '਼', nasal: { 'ੰ': 'n', 'ਂ': 'n', 'ੱ': '' },
};
const INDIC_RE = /[ऀ-ॿ਀-੿]/;
export function transliterate(text) {
  if (!INDIC_RE.test(text)) return text;
  const out = []; const chars = [...text.normalize('NFC')];
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i], T = /[਀-੿]/.test(ch) ? GUR : /[ऀ-ॿ]/.test(ch) ? DEV : null;
    if (!T) { out.push(ch); continue; }
    if (T.vowels[ch]) { out.push(T.vowels[ch]); continue; }
    if (T.matras[ch]) { out.push(T.matras[ch]); continue; }
    if (T.nasal[ch] !== undefined) { out.push(T.nasal[ch]); continue; }
    if (T.cons[ch]) {
      let c = T.cons[ch], j = i + 1;
      if (chars[j] === T.nuktaCh) { c = T.nukta[ch] || c; j++; }
      const nx = chars[j];
      if (nx === T.virama) { out.push(c); i = j; continue; }
      if (T.matras[nx]) { out.push(c + T.matras[nx]); i = j; continue; }
      // inherent schwa, dropped at the end of a word
      const end = nx === undefined || !/[ऀ-ॿ਀-੿]/.test(nx) || (T.nasal[nx] !== undefined && !/[ऀ-ॿ਀-੿]/.test(chars[j + 1] || ' '));
      out.push(end ? c : c + 'a'); i = j - 1; continue;
    }
    // danda, digits, other marks
    out.push(ch === '।' || ch === '॥' ? '.' : '');
  }
  return out.join('');
}

// ---------------------------------------------------------------- normalisation
const stripAccents = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '');
export function tokenize(text) {
  return transliterate(String(text || '')).split(/[\s\-–—/]+/).map(t => stripAccents(t.toLowerCase()).replace(/['’`]/g, '').replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
}
export function stem(w) {
  for (const suf of ['ing', 'ed', 'es', 's', 'e']) if (w.endsWith(suf) && w.length - suf.length >= 4) return w.slice(0, -suf.length);
  return w;
}
// romanised Hindi / Punjabi spelling varies ("pyaar"/"pyar", "zindagi"/"jindagi"): fold it to one key
export function fold(w) {
  return w.replace(/aa+/g, 'a').replace(/ee+/g, 'i').replace(/oo+/g, 'u').replace(/w/g, 'v').replace(/z/g, 'j').replace(/q/g, 'k').replace(/ph/g, 'f').replace(/chh/g, 'ch').replace(/([a-z])\1+/g, '$1');
}
export const isStop = w => w.length < 3 || STOP.has(w) || STOP.has(fold(w));
export function isIndicText(text) {
  if (INDIC_RE.test(text)) return true;
  const toks = tokenize(text); if (toks.length < 8) return false;
  return toks.filter(t => INDIC_STOP.has(t)).length / toks.length >= 0.08;
}
export function wordKey(token, indic) {
  if (isStop(token)) return null;
  const k = stem(indic ? fold(token) : token);
  return k.length >= 3 ? k : null;
}
export const syllables = w => Math.max(1, (w.match(/[aeiouy]+/g) || []).length);

// ---------------------------------------------------------------- mood / explicit across every language
export function lyricStats(plain, themes = []) {
  const toks = tokenize(plain), set = new Set(toks);
  let p = 0, n = 0; for (const t of toks) { const f = fold(t); if (POS.has(t) || POS.has(f)) p++; else if (NEG.has(t) || NEG.has(f)) n++; }
  const explicit = toks.some(t => EXPL.has(t) || EXPL.has(fold(t)) || /^(fuck|motherfuck|shit|bitch|nigga)/.test(t));
  const themeHits = themes.filter(t => t.length > 2 && (set.has(t) || toks.some(x => x.startsWith(t))));
  return { mood: p > n * 1.5 && p > 0 ? 'uplifting' : n > p * 1.5 && n > 0 ? 'dark' : 'neutral', explicit, themeHits };
}
export const isExplicitWord = w => EXPL.has(w) || /^(fuck|motherfuck|shit|bitch|nigga)/.test(w);

// ---------------------------------------------------------------- word timing
export function parseSynced(lrc) {
  return String(lrc || '').split('\n').map(l => { const m = l.match(/^\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)$/); return m ? { t: +m[1] * 60 + +m[2], text: m[3] } : null; })
    .filter(l => l && l.text.trim()).sort((a, b) => a.t - b.t);
}
function nearestOnset(onsets, t, tol) {
  let lo = 0, hi = onsets.length - 1, best = null;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (onsets[m] < t) lo = m + 1; else hi = m - 1; }
  for (const i of [lo - 1, lo]) if (i >= 0 && i < onsets.length && Math.abs(onsets[i] - t) <= tol && (best == null || Math.abs(onsets[i] - t) < Math.abs(best - t))) best = onsets[i];
  return best;
}
export const sectionAt = (an, t) => an?.sections?.find(s => t >= s.start && t < s.end) || null;
function annotate(w, an) {
  if (an) {
    w.beat = Math.round((w.t - an.beatOffset) / an.beatLen); w.beatInBar = ((w.beat % 4) + 4) % 4;
    const s = sectionAt(an, w.t); w.section = s?.type || null; w.sectionLoud = s?.loudPct ?? 0;
  }
  return w;
}
// Level 1: LRCLIB line timestamps, words spread by syllables, starts snapped to onsets (+-120 ms)
export function wordsFromLines(lines, an, indic) {
  const words = [], outLines = [];
  lines.forEach((ln, li) => {
    const toks = tokenize(ln.text); if (!toks.length) return;
    const next = lines[li + 1]?.t ?? ln.t + 6, syl = toks.map(syllables), total = syl.reduce((a, b) => a + b, 0);
    const D = Math.max(0.4, Math.min(next - ln.t - 0.05, Math.max(0.6, total * 0.3)));
    let cum = 0;
    const lw = toks.map((tok, j) => {
      let t = ln.t + D * cum / total; cum += syl[j]; const end = ln.t + D * cum / total;
      if (j > 0 && an?.onsetTimes) { const o = nearestOnset(an.onsetTimes, t, 0.12); if (o != null) t = o; }
      return annotate({ w: tok, key: wordKey(tok, indic), t: +t.toFixed(3), end: +end.toFixed(3), conf: j === 0 ? 0.7 : 0.5, line: outLines.length, first: j === 0, explicit: isExplicitWord(tok) }, an);
    });
    outLines.push({ t: ln.t, end: +(ln.t + D).toFixed(3), text: ln.text });
    words.push(...lw);
  });
  return { words, lines: outLines, level: 1 };
}
// Level 2: Whisper word timestamps ({w, t, end, p}) and segments ({t, end, text})
export function wordsFromWhisper(tr, an, indic) {
  const lines = (tr.segments || []).map(s => ({ t: s.t, end: s.end, text: s.text.trim() }));
  const words = (tr.words || []).map(x => {
    const tok = tokenize(x.w)[0]; if (!tok) return null;
    const li = Math.max(0, lines.findIndex(l => x.t >= l.t - 0.05 && x.t < l.end + 0.05));
    return annotate({ w: tok, key: wordKey(tok, indic), t: x.t, end: x.end, conf: +(0.8 + 0.15 * clamp01(x.p ?? 0.5)).toFixed(3), line: li, first: false, explicit: isExplicitWord(tok) }, an);
  }).filter(Boolean);
  const seen = new Set(); for (const w of words) if (!seen.has(w.line)) { w.first = true; seen.add(w.line); }
  return { words, lines, level: 2 };
}
const clamp01 = v => Math.max(0, Math.min(1, v));
// lyric word timing corrects the cheap "vocal" bar feature
export function correctVocals(an, timed) {
  if (!an?.bars || !timed?.words?.length) return;
  const sung = new Set(timed.words.map(w => Math.floor(w.beat / 4)));
  an.vocalSource = 'lyrics';
  an.bars.forEach((b, i) => { b.vocal = sung.has(i) ? Math.max(b.vocal, 0.7) : Math.min(b.vocal, 0.3); });
  for (const s of an.sections || []) { let v = 0; for (let i = s.startBar; i < s.endBar; i++) v += an.bars[i].vocal; s.vocal = +(v / Math.max(1, s.endBar - s.startBar)).toFixed(3); }
}

export function markInstrumental(an) {
  if (!an?.bars) return;
  an.vocalSource = 'instrumental';
  for (const b of an.bars) b.vocal = Math.min(b.vocal, 0.1);
  for (const s of an.sections || []) s.vocal = Math.min(s.vocal, 0.1);
}

// ---------------------------------------------------------------- crate-wide word index
export class WordIndex {
  constructor() { this.map = new Map(); this.songs = new Map(); }
  set(songId, words) {
    this.remove(songId);
    const keys = new Set();
    for (const w of words || []) {
      if (!w.key) continue;
      keys.add(w.key);
      if (!this.map.has(w.key)) this.map.set(w.key, []);
      this.map.get(w.key).push({ songId, t: w.t, beat: w.beat, beatInBar: w.beatInBar, conf: w.conf, sectionType: w.section, w: w.w });
    }
    this.songs.set(songId, keys);
  }
  remove(songId) {
    const keys = this.songs.get(songId); if (!keys) return;
    for (const k of keys) { const arr = this.map.get(k).filter(e => e.songId !== songId); if (arr.length) this.map.set(k, arr); else this.map.delete(k); }
    this.songs.delete(songId);
  }
  get(key) { return this.map.get(key) || []; }
  df(key) { let n = 0; for (const keys of this.songs.values()) if (keys.has(key)) n++; return n; }
  idf(key) { const N = Math.max(1, this.songs.size), d = Math.max(1, this.df(key)); return Math.log(1 + N / d); }
}
