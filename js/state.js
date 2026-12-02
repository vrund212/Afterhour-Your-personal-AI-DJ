// Shared app state + small DOM helpers.
import { WordIndex } from './words.js';

export const $ = s => document.querySelector(s);
export const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
export const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmt = s => !isFinite(s) || s < 0 ? '0:00' : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
export const pct = x => `${Math.round(x * 100)}%`;
export const octaveNear = (b, ref) => [b / 2, b, b * 2].reduce((a, x) => Math.abs(x - ref) < Math.abs(a - ref) ? x : a, b);
export function toast(msg) { const t = $('#toast'); if (!t) return; t.textContent = msg; t.classList.add('show'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('show'), 2800); }

export const DECK_COLORS = { A: '#d3ff67', B: '#a78bfa' };

export const S = {
  ctx: null, masterGain: null, analyser: null, decks: {}, volume: 0.9, config: { jamendo: false, whisper: false },
  plan: null, brief: '', pool: new Map(), building: false,
  current: null,            // deck that is on air
  currentEntry: 0,          // A's song position when it became the on-air song (play-length target counts from here)
  next: null,               // candidate decoded on the other deck
  nextLoading: false,
  tentative: null,          // { c, m, f, j, runner } best (song, moment) so far, re-decided every 2 s until locked
  candidates: [],           // top moments of the last decision (for the markers)
  transition: null,         // locked + scheduled recipe
  started: false, waitingForNext: false, lastDecide: 0, lastTx: 0,
  playedLog: [], recentArtists: [], moveLog: [], analyzing: 0, history: [], events: [], setHistory: [],
  auto: true, playLen: 90, curated: false,   // curated: Claude has picked songs from this crate
  library: [], libraryFolder: '', files: [], fileSeq: 0, prepLib: null,
  wordIndex: new WordIndex(),
  requests: [], runway: null,
  flash: null,
  fx: { auto: true, level: 'normal', planned: new Set(), log: [] },   // live FX while songs play
};
