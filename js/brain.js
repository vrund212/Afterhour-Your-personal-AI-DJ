// DJ Brain: which song next AND when/how to switch. final = judge(B) + 0.8 x moment - lateness - cooldown.
// Tentative choice every 2 s, locked 15 s before it starts. Requests travel an organic runway of 1-2 bridges.
import { S, toast, octaveNear, pct, fmt, clamp } from './state.js';
import { findMoments, finalScore, TUNE, lastExit } from './moments.js';
import { scheduleMoment } from './engine.js';
import { keyOf, keyCompat, keyFitAt } from './keys.js';
import { MOVES } from './recipes.js';
import { tempoMatch, nextGridPos, beatIndex } from './timing.js';
import { pump, transcribeTick, rememberPlayed } from './crate.js';
import * as hooks from './hooks.js';
import { fxTick } from './fx.js';

export const other = d => d === S.decks.A ? S.decks.B : S.decks.A;

// ---------------------------------------------------------------- song score (unchanged idea, minus the +100 request jump)
export function targetFor(slot) {
  const curve = S.plan?.energyCurve || [0.6], e = curve[Math.min(slot, curve.length - 1)], [lo, hi] = S.plan?.bpm || [100, 128];
  return { e, bpm: lo + (hi - lo) * e };
}
export function relEnergy(x) {
  const es = [...S.pool.values()].filter(c => c.an).map(c => c.an.energy); if (!es.length) return 0.5;
  let lo = Math.min(...es), hi = Math.max(...es); if (hi - lo < 0.15) { const m = (lo + hi) / 2; lo = m - 0.075; hi = m + 0.075; }
  return clamp((x - lo) / (hi - lo), 0, 1);
}
const rising = () => targetFor(S.playedLog.length + 1).e > targetFor(S.playedLog.length).e + 0.02;
const energyMatch = c => clamp(1 - Math.abs(relEnergy(c.an.energy) - targetFor(S.playedLog.length).e) * 2, 0, 1);
export function judge(c, refDeck) {
  const slot = S.playedLog.length, { e, bpm: T } = targetFor(slot), why = [];
  let s = c.textScore; const an = c.an;
  if (c.claudeFit != null) why.push(`Claude: fits the prompt ${c.claudeFit}/10 (${c.claudeWhy})`);
  else if (c.textScore >= 2) why.push(`Matches the brief (${[c.genre, c.mood].filter(Boolean).join(', ') || 'tags'})`);
  if (c.langMatch) why.push(`Language match: ${S.plan.language}`);
  if (c.source === 'local' || c.source === 'file') { s += 1.5; why.push('From your own music'); }
  if (c.famous && S.plan?.crowdPleasers) { s += 1; why.push('Famous hit (crowd-pleasers asked for)'); }
  const ref = refDeck?.live ? refDeck.effBpm() : null;
  if (ref) {
    const b = octaveNear(an.bpm, ref), d = Math.abs(b - ref) / ref;
    if (d <= 0.08) { s += 3 * (1 - d / 0.08); why.push(`${an.bpm.toFixed(1)} BPM: needs ${(d * 100).toFixed(1)}% pitch to lock to ${ref.toFixed(1)}`); }
    else { s -= 3; why.push(`${an.bpm.toFixed(0)} BPM is ${(d * 100).toFixed(0)}% off; needs an echo/filter exit`); }
  }
  const dT = Math.abs(octaveNear(an.bpm, T) - T) / T; s += 2 * (1 - Math.min(1, dT / 0.15));
  const rel = relEnergy(an.energy);
  s += 2.5 * (1 - Math.abs(rel - e) * 2.5);
  why.push(`Energy ${pct(rel)} of this crate vs planned ${pct(e)} for slot ${slot + 1}`);
  // keys as they will sound: B pitched to A's tempo (no key lock, ~6% = one semitone)
  const kf = ref ? keyFitAt(refDeck.track, refDeck.rate(), c, ref / octaveNear(an.bpm, ref)) : null;
  if (kf && kf.fit >= 0.85) { s += 1.2; why.push(`Key ${kf.label}`); }
  else if (kf && kf.fit >= 0.5) { s += kf.lift && rising() ? 0.9 : 0.4; why.push(`Key ${kf.label}`); }
  else if (kf) { s -= 0.5; why.push(`Key ${kf.label} (the move hides it)`); }
  const ly = c.lyrics;
  if (ly?.found && !ly.instrumental) {
    if (ly.themeHits?.length) { s += 0.7 * Math.min(3, ly.themeHits.length); why.push(`Lyrics touch on: ${ly.themeHits.join(', ')}`); }
    if (ly.mood && ly.mood !== 'neutral') why.push(`Lyric mood: ${ly.mood}`);
    if (ly.explicit && S.plan?.avoidExplicit) { s -= 50; why.push('Explicit lyrics: avoided for this crowd'); }
  } else if (ly?.instrumental) why.push('Instrumental');
  if (S.recentArtists.slice(-3).includes(c.artist)) { s -= 3; why.push('Artist played recently'); }
  if (an.confidence < 1.4) { s -= 1; why.push('Weak beat grid (less reliable for sync)'); }
  return { s, why, slot, e, T };
}

// ---------------------------------------------------------------- search windows
export function liveCtx(A, extra = {}) {
  const a = A.track, an = a.an, now = S.ctx.currentTime, posA = A.pos(now), rate = A.rate(now), entry = S.currentEntry ?? an.mixIn;
  let target = a.role === 'bridge' ? an.firstMainEnd : (S.auto && S.playLen) ? entry + S.playLen : lastExit(an);
  target = Math.min(target, lastExit(an));   // never plan to play into the outro
  const earliest = Math.max(posA + TUNE.minLead * rate, target);
  return {
    effA: an.bpm * rate, target, earliest, latest: Math.max(target + TUNE.windowLatest, earliest + 1), minStartPos: posA + 0.6 * rate,
    peak: targetFor(S.playedLog.length).e > 0.8, rising: rising(), idf: k => S.wordIndex.idf(k), avoidExplicit: !!S.plan?.avoidExplicit, ...extra,
  };
}
// a song that is not playing yet, imagined as a bridge: it leaves at its first right exit after its first chorus/drop
function hypoCtx(X) {
  const an = X.an;
  return { effA: an.bpm, target: an.firstMainEnd, earliest: an.firstMainEnd, latest: an.firstMainEnd + TUNE.windowLatest, minStartPos: -Infinity, peak: false, idf: k => S.wordIndex.idf(k), avoidExplicit: !!S.plan?.avoidExplicit };
}

// ---------------------------------------------------------------- decide (every 2 s) and lock (< 15 s away)
export function decide() {
  const A = S.current; if (!A?.live || S.transition || !A.track?.an) return;
  // commit: a chosen moment that is getting close is kept until it locks. Re-deciding only looks >= minLead ahead,
  // so without this the close moment drops out of the search and the blend keeps sliding later (to the outro).
  const t = S.tentative;
  if (t && t.c === S.next && A.anchor) {
    const startIn = A.timeAt(t.m.aTime) - t.m.lead * 60 / A.effBpm() - S.ctx.currentTime;
    if (startIn > 0.3 && startIn < TUNE.minLead + 4) return;
  }
  const a = A.track, ctxA = liveCtx(A), forced = runwayNext();
  if (forced?.status === 'failed' || forced?.status === 'played') { planRunway(); return; }
  let pool;
  if (forced) pool = forced.an && (forced.status === 'ready' || forced === S.next) ? [forced] : [];
  else pool = [...S.pool.values()].filter(c => c.an && (c.status === 'ready' || c === S.next) && !c.request);
  const judged = pool.map(c => ({ c, j: judge(c, A) })).sort((x, y) => y.j.s - x.j.s).slice(0, 5);
  const all = [];
  for (const { c, j } of judged) {
    const ms = findMoments(a, c, { ...ctxA, energyMatch: energyMatch(c) });
    for (const m of ms.slice(0, 6)) all.push({ c, j, m, f: finalScore(j.s, m, ctxA.target, S.moveLog) });
  }
  all.sort((x, y) => y.f - x.f || MOVES[y.m.type].priority - MOVES[x.m.type].priority);
  S.candidates = all.slice(0, 10); S.window = ctxA;
  const best = all[0];
  if (!best) { S.tentative = null; if (!S.next && judged[0]) loadNext(judged[0].c); if (!pool.length) pump(); return; }
  const prev = S.tentative, runnerOf = b => all.find(x => x.c !== b.c) || all.find(x => x !== b) || null;
  // keep the decoded choice unless the new one is clearly better (no decode ping-pong)
  if (prev && prev.c === S.next && best.c !== prev.c) {
    const still = all.find(x => x.c === prev.c);
    if (still && best.f < still.f + 0.75) { S.tentative = { ...still, runner: best }; return; }
  }
  S.tentative = { ...best, runner: runnerOf(best) };
  if (S.next !== best.c) loadNext(best.c);
}
// safety net: the song is about to reach its outro and nothing is locked -> blend at the next phrase now
function urgentTick(now) {
  const A = S.current; if (!A?.live || S.transition || !A.track?.an) return;
  const an = A.track.an, rate = A.rate(now), pos = A.pos(now), ceiling = lastExit(an);
  if (pos < ceiling - TUNE.urgentBefore * rate || pos < (S.currentEntry || 0) + 30) return;
  if (!S.next) { const t = S.tentative?.c || [...S.pool.values()].find(c => c.an && c.status === 'ready' && !c.request); if (t) loadNext(t); return; }
  if (other(A).track !== S.next) return;
  const t = S.tentative;   // a planned moment at or before the last peak that can still start: trust it
  if (t && t.m.aTime <= ceiling + 0.05 && A.timeAt(t.m.aTime) - t.m.lead * 60 / A.effBpm() > now + 0.5) return;
  const c = S.next, ctx = liveCtx(A, { manual: true, target: pos, earliest: pos + 0.5 * rate, latest: Math.max(pos + 16 * an.beatLen, ceiling), minStartPos: pos + 0.25 * rate });
  const m = findMoments(A.track, c, { ...ctx, energyMatch: energyMatch(c) }).filter(x => x.aTime <= Math.max(pos + 16 * an.beatLen, ceiling) + 0.01).sort((x, y) => x.aTime - y.aTime || y.score - x.score)[0];
  if (m) { lock(c, m, { c, m, j: judge(c, A), f: 0, manual: true }); return; }
  blendNow(true);
}
export function lockTick() {
  const t = S.tentative, A = S.current; if (!t || S.transition || !A?.live) return;
  if (S.next !== t.c || other(A).track !== t.c || !t.c.buffer) return;
  const now = S.ctx.currentTime, startAt = A.timeAt(t.m.aTime) - t.m.lead * 60 / A.effBpm();
  if (startAt - now > TUNE.lockAhead) return;
  if (startAt < now + 0.3) { S.tentative = null; return; }   // missed: re-decide
  lock(t.c, t.m, t);
}
function lock(c, m, info) {
  const A = S.current, B = other(A);
  const tr = scheduleMoment(A, B, m, S.ctx.currentTime);
  if (!tr) { S.tentative = null; return false; }
  tr.c = c; tr.info = info; S.transition = tr; S.tentative = null;
  S.flash = { t: tr.T, deck: B.name };   // beat lights + spectrum pulse on the switch beat
  S.events.push({ t: tr.T, label: MOVES[m.type].label });
  hooks.logDecision(c, info.j, info.manual ? 'Blend now' : runwayRole(c), m, info.runner);
  hooks.decksChanged();
  return true;
}
const runwayRole = c => S.runway?.req?.c === c ? 'Request' : S.runway?.path?.[0] === c ? 'Bridge' : 'Next';

// ---------------------------------------------------------------- deck loading
export async function loadNext(c) {
  if (S.nextLoading) { S.wantNext = c; return; }
  if (!c.bytes) { c.status = 'new'; pump(); return; }
  S.nextLoading = true;
  try {
    if (S.next && S.next !== c) unloadNext();
    const B = other(S.current);
    c.status = 'deck'; c.buffer = await S.ctx.decodeAudioData(c.bytes.slice(0));
    B.load(c); S.next = c;
  } catch (e) { c.status = 'failed'; c.error = e.message; console.warn('decode failed', c.title, e); }
  finally {
    S.nextLoading = false;
    const w = S.wantNext; S.wantNext = null;
    if (w && w !== S.next && w.status !== 'failed') loadNext(w);
    hooks.decksChanged();
  }
}
export function unloadNext() {
  if (!S.next) return; const B = other(S.current);
  B.stop(); B.track = null; B.anchor = null;
  if (S.next.status === 'deck') S.next.status = 'ready';
  S.next.buffer = null; S.next = null; hooks.decksChanged();
}
export async function loadOpener() {
  if (S.nextLoading || S.current) return;
  const ready = [...S.pool.values()].filter(c => c.status === 'ready' && c.an);
  const first = runwayNext() && runwayNext().status === 'ready' ? runwayNext() : ready.map(c => ({ c, j: judge(c, null) })).sort((x, y) => y.j.s - x.j.s)[0]?.c;
  if (!first) return;
  S.nextLoading = true;
  try {
    const A = S.decks.A; first.status = 'deck'; first.buffer = await S.ctx.decodeAudioData(first.bytes.slice(0));
    A.load(first); S.current = A; hooks.logDecision(first, judge(first, null), 'Opener');
  } finally { S.nextLoading = false; }
  hooks.decksChanged();
}

// ---------------------------------------------------------------- transitions in flight
export function tick() {
  if (!S.started || S.ctx.state !== 'running') { hooks.text(); return; }
  const now = S.ctx.currentTime, tr = S.transition;
  if (tr) {
    if (tr.m.synced && now >= tr.startAt && tr.from.live && tr.to.live && now < tr.end) {
      const ms = phaseMs(tr, now); tr.drift = ms; tr.maxDrift = Math.max(tr.maxDrift, Math.abs(ms));
    }
    if (now >= tr.end) finishTransition();
  }
  if (S.waitingForNext && S.next && other(S.current).track === S.next) startNextNow();
  if (!S.transition && now - S.lastDecide >= 2) { S.lastDecide = now; decide(); if (S.runway && !S.runway.path && S.runway.req.c.an) planRunway(); }
  lockTick();
  urgentTick(now);
  fxTick(now);
  if (now - S.lastTx > 5) { S.lastTx = now; transcribeTick(new Set([...S.pool.values()].filter(c => c.an && c.status === 'ready').sort((x, y) => y.textScore - x.textScore).slice(0, 8).map(c => c.id))); }
  const A = S.decks.A, B = S.decks.B, last = S.history[S.history.length - 1];
  if (!last || now - last.t >= 0.25) {
    S.history.push({ t: now, a: A.live ? A.effBpm() : null, b: B.live ? B.effBpm() : null, ga: A.live ? A.fader.gain.value : 0, gb: B.live ? B.fader.gain.value : 0 });
    while (S.history.length && now - S.history[0].t > 185) S.history.shift();
    while (S.events.length && now - S.events[0].t > 185) S.events.shift();
  }
  hooks.text();
}
export function phaseMs(tr, now) {
  const A = tr.from, B = tr.to, ta = A.track.an, tb = B.track.an;
  const fa = (A.pos(now) - ta.beatOffset) / ta.beatLen, fb = (B.pos(now) - tb.beatOffset) / (tb.beatLen / (tr.m.mult || 1));
  const d = ((fa - fb) % 1 + 1.5) % 1 - 0.5;
  return Math.round(d * 60 / tr.effA * 1000) || 0;
}
function finishTransition() {
  const tr = S.transition; S.transition = null;
  const A = tr.from, B = tr.to, c = tr.c, prevTitle = A.track?.title;
  A.stop(); retire(A);
  S.current = B; S.next = null; S.currentEntry = tr.m.bOffset ?? B.pos();
  B.reset(S.ctx.currentTime, 1);
  startedPlaying(c); S.moveLog.push(tr.m.type);
  if (Math.abs(B.rate() - 1) > 0.002) B.setRate(1, 64 * c.an.beatLen);   // ride back to the natural tempo
  S.setHistory.push({
    id: Date.now(), at: new Date().toLocaleTimeString(), from: prevTitle, to: c.title, toArtist: c.artist, move: tr.m.type, score: tr.m.score, final: tr.info?.f,
    reason: tr.m.reason, word: tr.m.meta?.word, groove: tr.m.meta?.groove, drift: tr.m.synced ? tr.maxDrift : null, bpm: tr.effA, rating: null,
  });
  runwayAdvance(c);
  hooks.historyChanged(); hooks.decksChanged();
}
export function retire(deck) {
  const t = deck.track;
  if (t) { t.status = 'played'; t.buffer = null; t.bytes = null; S.wordIndex.remove(t.id); }
  deck.track = null; deck.anchor = null;
}
export function startedPlaying(c) { S.playedLog.push({ c, energy: c.an.energy, slot: S.playedLog.length }); S.recentArtists.push(c.artist); rememberPlayed(c); }
export function onDeckEnded(deck) {
  if (S.transition || deck !== S.current) return;
  retire(deck);
  if (S.next && other(deck).track === S.next) startNextNow(); else { S.waitingForNext = true; hooks.decksChanged(); }
}
export function startNextNow() {
  const B = other(S.current), c = S.next; S.waitingForNext = false;
  B.reset(S.ctx.currentTime, 1); B.start(S.ctx.currentTime + 0.05, c.an.mixIn, 1);
  S.current = B; S.next = null; S.currentEntry = c.an.mixIn; startedPlaying(c); runwayAdvance(c); hooks.decksChanged();
}
export function cancelTransition() {
  const tr = S.transition; if (!tr) return true;
  const now = S.ctx.currentTime; if (now >= tr.startAt) return false;
  tr.to.stop(); tr.to.anchor = null; tr.to.reset(now, 0); tr.from.reset(now, 1);
  S.events = S.events.filter(e => e.t !== tr.T); S.transition = null; hooks.decksChanged();
  return true;
}
// settings changed: forget a choice that hasn't started yet
export function replan() { S.tentative = null; S.lastDecide = 0; if (S.transition && S.ctx.currentTime < S.transition.startAt - 1) cancelTransition(); }

// Blend now: snap to the next right point within 16 beats; instant = echo out on the next bar
export function blendNow(instant = false) {
  if (!S.started) return toast('Press play first.');
  const A = S.current, now = S.ctx.currentTime;
  if (S.transition) { if (now >= S.transition.startAt - 0.3) return toast('Already blending'); cancelTransition(); }
  const c = S.next;
  if (!c || other(A).track !== c) return toast(S.nextLoading ? 'Next track is loading…' : 'Next track is still being analyzed…');
  const an = A.track.an, posA = A.pos(now), rate = A.rate(now);
  let m = null;
  if (!instant) {
    const ctx = liveCtx(A, { manual: true, target: posA, earliest: posA + 0.5 * rate, latest: posA + 16 * an.beatLen, minStartPos: posA + 0.25 * rate });
    m = findMoments(A.track, c, { ...ctx, energyMatch: energyMatch(c) }).filter(x => x.aTime <= posA + 16 * an.beatLen + 0.01)[0] || null;
  }
  if (!m) {
    const p = nextGridPos(an, posA + 0.35 * rate, 4), tm = tempoMatch(A.effBpm(), c.an.bpm), synced = tm.diff <= 0.08;
    m = { type: 'echoOut', songId: c.id, aBeat: Math.round(beatIndex(an, p)), aTime: p, lead: 0, tail: 8, mult: synced ? tm.mult : 1, rateB: synced ? tm.r : 1, synced, bOffset: c.an.mixIn, score: 2, reason: 'manual: echo out on the next bar', meta: {} };
  }
  if (lock(c, m, { c, m, j: judge(c, A), f: 0, manual: true })) toast(instant ? 'Instant switch on the next bar' : `${MOVES[m.type].label} at the ${m.pointLabel || 'next bar'}`);
}

// ---------------------------------------------------------------- organic requests: the runway
let reqSeq = 0;
export function addRequest(c) {
  c.request = true;
  S.requests.push({ id: ++reqSeq, c, askedDuring: S.current?.track?.id ?? null, status: c.an ? 'ready' : 'analyzing' });
  if (c.status === 'failed') c.status = 'new';
  if (c.an) planRunway(); else pump();
  hooks.requestsChanged();
}
export function onSongReady(c) {
  const rw = S.runway;
  if (!rw?.want || c.request || S.transition?.c === rw.path?.[0] || S.ctx.currentTime - (rw.plannedAt || 0) < 3) return;
  planRunway();
}
export function onRequestReady(c) {
  const r = S.requests.find(x => x.c === c && x.status === 'analyzing'); if (!r) return;
  r.status = 'ready'; planRunway(); hooks.requestsChanged();
}
export function runwayNext() { const rw = S.runway; if (!rw || !rw.path) return null; return rw.path[0] || rw.req.c; }
const tempoGap = (effA, bpm) => Math.abs(octaveNear(bpm, effA) - effA) / effA;
function bridgeFit(X, O, R) {
  const why = []; let s = 0;
  const bo = O.an.bpm, br = octaveNear(R.an.bpm, bo), bx = octaveNear(X.an.bpm, bo), mid = (bo + br) / 2;
  const half = 1 - Math.min(1, Math.abs(bx - mid) / Math.max(2, Math.abs(bo - br) / 2 + 1));
  s += half * 2; if (half > 0.4) why.push(`tempo ${bx.toFixed(0)} between ${bo.toFixed(0)} and ${br.toFixed(0)}`);
  const kx = keyOf(X), ko = keyOf(O), kr = keyOf(R);
  if (kx && kr && keyCompat(kx, kr) && (!ko || keyCompat(ko, kx))) { s += 1; why.push(`key ${kx} next to ${[ko, kr].filter(Boolean).join(' and ')}`); }
  const lo = Math.min(O.an.energy, R.an.energy), hi = Math.max(O.an.energy, R.an.energy);
  if (X.an.energy >= lo - 0.05 && X.an.energy <= hi + 0.05) { s += 0.5; why.push('energy in between'); }
  if (R.lang && X.lang === R.lang) { s += 1; why.push(`shares ${R.lang}`); }
  const gw = new Set(`${R.genre} ${R.tags}`.toLowerCase().split(/\W+/).filter(w => w.length > 3));
  if (`${X.genre} ${X.tags}`.toLowerCase().split(/\W+/).some(w => gw.has(w))) { s += 0.7; why.push('shares a style with the request'); }
  const rk = new Set((R.timed?.words || []).map(w => w.key).filter(Boolean));
  const shared = (X.timed?.words || []).find(w => w.key && rk.has(w.key));
  if (shared) { s += 0.5; why.push(`shares the word '${shared.w}' with the request`); }
  return { s, why };
}
export function planRunway() {
  const req = S.requests.find(r => r.status !== 'done' && r.c.status !== 'failed');
  if (!req) { S.runway = null; hooks.requestsChanged(); return; }
  if (!req.c.an) { S.runway = { req, path: null }; hooks.requestsChanged(); return; }
  if (!S.current?.track || !S.started) { S.runway = { req, path: [] }; hooks.requestsChanged(); return; }
  const origin = S.transition ? S.transition.c : S.current.track, R = req.c;
  if (origin === R) return;
  req.bridges = req.bridges || 0;
  const needBridge = origin.id === req.askedDuring && req.bridges === 0;
  const oCtx = S.transition ? hypoCtx(origin) : liveCtx(S.current);
  const hop = (from, fctx, to, strict = true) => {
    if (strict && tempoGap(fctx.effA, to.an.bpm) > 0.05) return null;
    const m = findMoments(from, to, { ...fctx, energyMatch: 0.5 })[0];
    return m ? { score: m.score, m } : null;
  };
  const X = [...S.pool.values()].filter(c => c.an && (c.status === 'ready' || c === S.next) && !c.request && c !== origin && c !== R);
  let choice = null;
  if (!needBridge) { const h = hop(origin, oCtx, R); if (h && h.score >= 6) choice = { path: [], hops: [h], min: h.score, why: [] }; }
  if (!choice && req.bridges < 2) {
    let best = null;
    for (const x of X) {
      const h1 = hop(origin, oCtx, x), h2 = h1 && hop(x, hypoCtx(x), R); if (!h1 || !h2) continue;
      const fit = bridgeFit(x, origin, R), min = Math.min(h1.score, h2.score), ps = min + 0.3 * judge(x, null).s / 5 + 0.3 * fit.s;
      if (!best || ps > best.ps) best = { path: [x], hops: [h1, h2], min, ps, why: [fit.why] };
    }
    if (best && best.min >= 6) choice = best;
    if (!choice && req.bridges === 0) {
      const top1 = X.map(x => ({ x, h: hop(origin, oCtx, x) })).filter(o => o.h).sort((a, b) => b.h.score - a.h.score).slice(0, 8);
      const top2 = X.map(y => ({ y, h: hop(y, hypoCtx(y), R) })).filter(o => o.h).sort((a, b) => b.h.score - a.h.score).slice(0, 8);
      let best2 = null;
      for (const { x, h: h1 } of top1) for (const { y, h: h3 } of top2) {
        if (x === y) continue; const h2 = hop(x, hypoCtx(x), y); if (!h2) continue;
        const fx = bridgeFit(x, origin, y), fy = bridgeFit(y, x, R), min = Math.min(h1.score, h2.score, h3.score), ps = min + 0.15 * (fx.s + fy.s);
        if (!best2 || ps > best2.ps) best2 = { path: [x, y], hops: [h1, h2, h3], min, ps, why: [fx.why, fy.why] };
      }
      if (best2 && best2.min >= 6) choice = best2;
      else choice = best2 || best;   // best path anyway; its last hop is a Phrase Blend or Echo Out, never a hard cut
    } else if (!choice) choice = best;
    if (!choice) {   // tempos too far for the 5% rule: relax it, still walk through the closest songs
      for (const x of X) {
        const h1 = hop(origin, oCtx, x, false), h2 = h1 && hop(x, hypoCtx(x), R, false); if (!h1 || !h2) continue;
        const fit = bridgeFit(x, origin, R), ps = Math.min(h1.score, h2.score) + 0.3 * fit.s;
        if (!choice || ps > choice.ps) choice = { path: [x], hops: [h1, h2], min: Math.min(h1.score, h2.score), ps, why: [fit.why] };
      }
    }
  }
  if (!choice) choice = { path: needBridge && X.length ? [X.sort((a, b) => tempoGap(a.an.bpm, R.an.bpm) - tempoGap(b.an.bpm, R.an.bpm))[0]] : [], hops: [], min: 0, why: [['closest tempo in the crate']] };
  const prevFirst = S.runway?.req === req ? S.runway.path?.[0] : null;
  const lo = Math.min(origin.an.bpm, octaveNear(R.an.bpm, origin.an.bpm)), hi = Math.max(origin.an.bpm, octaveNear(R.an.bpm, origin.an.bpm));
  S.runway = { req, path: choice.path, hops: choice.hops, min: choice.min, why: choice.why, eta: runwayEta(choice, origin), want: choice.min < 6 ? { lo, hi } : null, plannedAt: S.ctx.currentTime };
  if (S.runway.want) pump();   // look for better bridges in the crate
  choice.path.forEach((x, i) => { if (x !== prevFirst && !(i > 0 && S.runway.loggedSecond === x.id)) hooks.logDecision(x, judge(x, null), `Bridge ${req.bridges + i + 1} to "${R.title}"`, null, null, choice.why[i]); });
  S.runway.loggedSecond = choice.path[1]?.id;
  if (S.tentative && runwayNext() !== S.tentative.c) S.tentative = null;
  hooks.requestsChanged();
}
function runwayEta(choice, origin) {
  const A = S.current; if (!A?.live) return null;
  const now = S.ctx.currentTime, rate = A.rate(now);
  let t = 0;
  const first = choice.hops[0]?.m;
  if (S.transition) t += Math.max(0, S.transition.end - now) + (choice.hops[0] ? (choice.hops[0].m.aTime - (S.transition.m.bOffset || 0)) : 90);
  else t += Math.max(0, ((first ? first.aTime : liveCtx(A).target) - A.pos(now)) / rate);
  for (let i = 1; i < choice.hops.length; i++) t += Math.max(30, choice.hops[i].m.aTime - choice.hops[i - 1].m.bOffset);
  return { at: now + t, steps: [origin, ...choice.path, S.requests.find(r => r.status !== 'done')?.c].filter(Boolean).map(c => ({ title: c.title, bpm: c.an.bpm })) };
}
function runwayAdvance(c) {
  const rw = S.runway; if (!rw) return;
  if (c === rw.req.c) { rw.req.status = 'done'; c.role = 'request'; S.runway = null; toast(`Request "${c.title}" is playing`); planRunway(); }
  else if (rw.path?.[0] === c) { c.role = 'bridge'; rw.req.bridges = (rw.req.bridges || 0) + 1; rw.path.shift(); planRunway(); }
  hooks.requestsChanged();
}
