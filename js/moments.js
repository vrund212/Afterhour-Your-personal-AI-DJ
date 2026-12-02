// Moment Finder: every legal switch moment between the playing song A and a candidate B, each with a score,
// a time and a recipe. Pure (no DOM / audio) so it can be tested with node.
import { tempoMatch, closeness, beatPos, beatIndex, wordEchoBeat } from './timing.js';
import { cosine } from './analysis-core.js';
import { MOVES } from './recipes.js';
import { keyFitAt } from './keys.js';

export const TUNE = {
  limits: { beatLock: 0.04, dropSwap: 0.06, wordEcho: 0.08, phraseBlend: 0.08 },
  vocalMax: 0.4, vocalMaxProxy: 0.5, wordConf: 0.6, groove: 0.7, peakLoud: 0.6,
  windowLatest: 45, minLead: 20, lockAhead: 15, minRemainB: 90, highPoint: 0.4, urgentBefore: 24,
  momentWeight: 0.8, latePerSec: 0.05, cooldownPenalty: 4, cooldown: { wordEcho: 3, dropSwap: 4 },
  vocalStretch: 0.05,   // tempo window for B entering with vocals: past ~5% pitch a voice sounds stretched
  driftMs: 30,          // a song whose beats stray more than this from a fixed grid flams in long overlaps
  keyWeight: 1.5,       // key matters only where melodies overlap: scaled by each move's melodic exposure
  longBlend: 0.6,       // smoothness: bonus per doubling of the blend length (8 -> 16 -> 32 beats)
};
// how much of each move has the two songs' melodies sounding together (Drop Swap and Filter Cut: none)
const KEY_EXPOSURE = { beatLock: 0.6, wordEcho: 0.6, echoOut: 0.25 };
const pct = x => `${Math.round(x * 100)}%`;
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const sectionAt = (an, t) => an.sections?.find(s => t >= s.start && t < s.end) || null;
const barOf = (an, pos) => Math.floor(beatIndex(an, pos) / 4 + 1e-6);

// ---------------------------------------------------------------- right exit points in A
export function exitPoints(an, ctx) {
  const bar = 4 * an.beatLen, secs = an.sections || [], all = [];
  const ceiling = lastExit(an);                       // never play into the outro, where energy (and often tempo) falls
  const energyBefore = pos => meanLoud(an, beatIndex(an, pos) - 16, beatIndex(an, pos));   // loudness of the 4 bars before
  const point = (b, kind, label) => {
    const pos = an.beatOffset + b * bar, prev = sectionAt(an, pos - 0.1), next = sectionAt(an, pos + 0.1), energy = energyBefore(pos);
    // high-point bonus: leaving at the end of a chorus/drop, or while the song is still loud
    const bonus = (prev && (prev.type === 'chorus' || prev.type === 'drop') ? 1.5 : 0) + 1.5 * energy;
    return { bar: b, beat: b * 4, pos, prev, next, bonus, energy, kind, label: label || (prev ? `end of ${prev.type}` : kind) };
  };
  for (let i = 1; i < secs.length; i++) if (!all.some(p => p.bar === secs[i].startBar)) all.push(point(secs[i].startBar, 'section'));
  if (ctx.manual) {   // Blend now: any 16-beat phrase line also counts
    const g = ((an.gridPhase || 0) % 4 + 4) % 4;
    for (let b = g; an.beatOffset + b * bar < an.duration; b += 4) if (!all.some(p => p.bar === b)) all.push(point(b, 'phrase', 'phrase line'));
  }
  all.sort((a, b) => a.pos - b.pos);
  // a song may leave once its first main part is over OR once its play length is reached (whichever is first)
  const minPos = Math.min(an.firstMainEnd ?? 0, ctx.target ?? Infinity);
  const high = list => { const loud = list.filter(p => p.energy >= TUNE.highPoint); return loud.length ? loud : list; };
  const legal = all.filter(p => p.pos <= an.duration - 2 && (ctx.manual || p.pos >= minPos - 0.01) && (ctx.manual || p.pos <= ceiling + 0.05));
  const latestCap = ctx.manual ? ctx.latest : Math.min(ctx.latest, ceiling);
  let pts = high(legal.filter(p => p.pos >= ctx.earliest - 0.05 && p.pos <= latestCap + 0.05)), extended = false, fallback = false;
  if (!pts.length && !ctx.manual) {
    // no section boundary inside the window: the 16-beat phrase lines inside it, loud ones first
    const g = ((an.gridPhase || 0) % 4 + 4) % 4, lines = [];
    for (let b = g; an.beatOffset + b * bar <= latestCap + 0.05; b += 4) {
      const pos = an.beatOffset + b * bar;
      if (pos >= ctx.earliest && pos >= minPos - 0.01) lines.push(point(b, 'phrase', 'phrase line'));
    }
    pts = high(lines);
  }
  if (!pts.length) { const nx = high(legal.filter(p => p.pos >= Math.max(ctx.earliest, ctx.latest))); if (nx.length) { pts = [nx[0]]; extended = true; } }
  if (!pts.length && !ctx.manual) {
    // nothing legal left (song entered late / is short / already near its end): the next 16-beat line,
    // before the outro if at all possible
    const g = ((an.gridPhase || 0) % 4 + 4) % 4;
    for (const limit of [ceiling, an.duration - 8 * an.beatLen]) {
      for (let b = g; an.beatOffset + b * bar <= limit; b += 4) {
        const pos = an.beatOffset + b * bar; if (pos >= ctx.earliest) { pts = [{ ...point(b, 'fallback', 'last phrase') }]; fallback = true; break; }
      }
      if (pts.length) break;
    }
  }
  return { points: pts, extended, fallback, latest: pts.length ? Math.max(ctx.latest, pts[pts.length - 1].pos) : ctx.latest };
}

// the latest point a song may play to: the end of its last chorus/drop, never into the outro
export function lastExit(an) {
  const secs = an.sections || [], peaks = secs.filter(s => s.type === 'chorus' || s.type === 'drop');
  const outro = an.outroStart ?? an.duration;
  const lastPeak = peaks.length ? peaks[peaks.length - 1].end : outro;
  return Math.min(outro, Math.max(lastPeak, an.firstMainEnd ?? 0));
}

// a lyric line of A still being sung at the switch (its last word must end >= 1 beat before)
export function cutsLine(song, pos) {
  const lines = song.timed?.lines; if (!lines) return false;
  return lines.some(l => l.t < pos - 0.05 && l.end > pos - song.an.beatLen);
}
function vocalsLow(an, fromBeat, toBeat, max) {
  const b0 = Math.max(0, Math.floor(fromBeat / 4)), b1 = Math.min(an.bars.length, Math.ceil(toBeat / 4));
  if (an.vocalSource === 'proxy') {   // audio-only estimate: the overlap must be low on average and never clearly sung
    let sum = 0, peak = 0; for (let b = b0; b < b1; b++) { sum += an.bars[b].vocal; peak = Math.max(peak, an.bars[b].vocal); }
    return b1 <= b0 || (sum / (b1 - b0) < TUNE.vocalMaxProxy && peak < 0.8);
  }
  for (let b = b0; b < b1; b++) if (an.bars[b].vocal >= max) return false;   // timed lyrics: the whole overlap
  return true;
}
function meanLoud(an, fromBeat, toBeat) { const b0 = Math.max(0, Math.floor(fromBeat / 4)), b1 = Math.min(an.bars.length, Math.ceil(toBeat / 4)); let s = 0; for (let b = b0; b < b1; b++) s += an.bars[b].loudPct; return b1 > b0 ? s / (b1 - b0) : 0; }

// ---------------------------------------------------------------- findMoments
// A, B: { id, an, timed? }   ctx: { effA, earliest, target, latest, minStartPos, peak, energyMatch (0..1),
//        idf(key), avoidExplicit, manual, bEntryMax, allow (set of move types) }
export function findMoments(A, B, ctx) {
  const an = A.an, bn = B.an; if (!an || !bn || !an.sections || !bn.sections) return [];
  const { points, fallback, latest } = exitPoints(an, ctx);
  const out = [], allow = t => !ctx.allow || ctx.allow.has(t);
  const t1 = tempoMatch(ctx.effA, bn.bpm, false), tO = tempoMatch(ctx.effA, bn.bpm, true);
  const bpmTxt = `${ctx.effA.toFixed(1)} vs ${(bn.bpm * tO.mult).toFixed(1)} BPM`;
  // groove feel: a swung / 6-8 groove never locks onto a straight 4/4 one, even at the same BPM -> no long overlaps
  const feelClash = (an.feel === 'swung' && bn.feel === 'straight') || (an.feel === 'straight' && bn.feel === 'swung');
  // live-played songs drift off the grid: overlaps stay short (8 beats) and Beat Lock is off
  const drift = Math.max(an.driftMs || 0, bn.driftMs || 0), drifty = drift > TUNE.driftMs;
  // key as heard: both songs pitched by their playback rate (no key lock); weighted by melodic exposure
  const rateA = ctx.effA / an.bpm;
  const keyAdj = (rateB, exposure) => {
    const k = exposure > 0 ? keyFitAt(A, rateA, B, rateB) : null; if (!k) return { d: 0, txt: '' };
    const fit = k.lift && ctx.rising ? Math.max(k.fit, 0.85) : k.fit;   // a key lift is welcome while the energy climbs
    return { d: +(exposure * TUNE.keyWeight * k.trust * (fit - 0.5) * 2).toFixed(2), txt: `; key ${k.label}` };
  };
  const pitchTxt = r => Math.abs(r - 1) > 0.005 ? ` (B pitched ${r > 1 ? '+' : ''}${((r - 1) * 100).toFixed(1)}%)` : '';
  const startsOk = (aPos, leadBeats) => aPos - leadBeats * an.beatLen >= (ctx.minStartPos ?? -Infinity);
  const bCeil = lastExit(bn), entryOk = pos => pos >= 0 && pos < bn.duration - TUNE.minRemainB && pos <= bCeil - 45 && (ctx.bEntryMax == null || pos <= ctx.bEntryMax);   // entering mid-line is fine: that's how DJs mix
  const base = (type, p, extra) => ({ type, songId: B.id, aBeat: p.beat, aTime: p.pos, pointLabel: p.label, ...extra });
  const push = m => { m.score = +m.score.toFixed(2); out.push(m); };

  for (const p of points) {
    const prevBuild = p.prev?.type === 'build';
    const cut = false;   // leaving A mid-line is allowed too (half-sung lines are normal in a mix)
    // ---- Phrase Blend: B can enter on its intro, or mid-song where its beat / vocals are right
    //      (a drums-only section, the start of a chorus or drop), never mid-line
    if (allow('phraseBlend') && !prevBuild && !cut && !feelClash && tO.diff <= TUNE.limits.phraseBlend) {
      const entries = [{ pos: bn.mixIn, bonus: 0, label: 'its intro', melodic: 0.5 }];
      for (const sec of bn.sections) {
        if (sec.start <= bn.mixIn + 1) continue;
        if (sec.drums) entries.push({ pos: sec.start, bonus: 0.4, label: `its drums at ${fmt(sec.start)}`, melodic: 0.35 });
        // a chorus / drop entry brings B's vocal in: only inside the vocal tempo window
        else if ((sec.type === 'chorus' || sec.type === 'drop') && tO.diff <= TUNE.vocalStretch) entries.push({ pos: sec.start, bonus: 0.6, label: `its ${sec.type} at ${fmt(sec.start)}`, melodic: 1 });
      }
      let best = null;
      for (const L of drifty ? [8] : ctx.peak ? [16, 8] : [32, 16, 8]) {
        const h = L / 2;
        if (p.pos + h * an.beatLen > an.duration - 0.3 || !startsOk(p.pos, h) || !vocalsLow(an, p.beat - h, p.beat + h, TUNE.vocalMax)) continue;
        for (const e of entries) {
          if (!entryOk(e.pos)) continue;
          const key = keyAdj(tO.r, L / 16 * e.melodic);
          const score = 3 + closeness(tO.diff, TUNE.limits.phraseBlend) * 2 + (ctx.energyMatch ?? 0.5) + p.bonus + e.bonus + key.d + TUNE.longBlend * Math.log2(L / 8);
          if (!best || score > best.score) best = { e, L, h, score, key };
        }
      }
      if (best) push(base('phraseBlend', p, {
        lead: best.h, tail: best.h, mult: tO.mult, rateB: tO.r, synced: true, bOffset: best.e.pos + best.h * bn.beatLen / tO.mult,
        score: best.score, reason: `${best.L}-beat blend at the ${p.label}; B enters on ${best.e.label}, ${bpmTxt}${pitchTxt(tO.r)}${best.key.txt}${drifty ? `; kept short (beats drift ${drift} ms)` : ''}`, meta: { L: best.L, bEntry: best.e.pos },
      }));
    }
    // ---- Beat Lock
    if (allow('beatLock') && !prevBuild && !cut && !feelClash && !drifty && t1.diff <= TUNE.limits.beatLock) {
      const n = ctx.peak ? 8 : 16, aLoud = meanLoud(an, p.beat - n, p.beat), aSec = sectionAt(an, p.pos - 0.1);
      if (aLoud >= TUNE.peakLoud && aSec && startsOk(p.pos, n) && vocalsLow(an, p.beat - n, p.beat + n / 2, TUNE.vocalMax)) {
        let best = null; const key = keyAdj(t1.r, KEY_EXPOSURE.beatLock);
        bn.sections.forEach((s, i) => {
          if (!s.drums || !entryOk(s.start)) return;
          const sim = cosine(aSec.groove, s.groove); if (sim < TUNE.groove) return;
          let bars = 0; for (let j = i; j < bn.sections.length && bn.sections[j].drums; j++) bars += bn.sections[j].endBar - bn.sections[j].startBar;
          const on16 = ((p.bar - (an.gridPhase || 0)) % 16 + 16) % 16 === 0;
          const score = sim * 4 + aLoud * 2 + (bars >= 8 ? 2 : 0.5) + closeness(t1.diff, TUNE.limits.beatLock) * 2 + (on16 ? 1 : 0) + p.bonus - s.start * 0.002 + key.d;
          if (!best || score > best.score) best = { s, sim, bars, score };
        });
        if (best) push(base('beatLock', p, {
          lead: n, tail: n / 2, mult: 1, rateB: t1.r, synced: true, bOffset: best.s.start + n * bn.beatLen,
          score: best.score, reason: `groove ${pct(best.sim)} alike, B's drums (${best.s.type} at ${fmt(best.s.start)}) slide under A's ${aSec.type} (${pct(aLoud)} loud), ${bpmTxt}${pitchTxt(t1.r)}${key.txt}`,
          meta: { groove: best.sim, aGroove: aSec.groove, bGroove: best.s.groove, bSection: best.s.type },
        }));
      }
    }
    // ---- Drop Swap: A's build ends here, B's drop lands instead of A's
    if (allow('dropSwap') && prevBuild && t1.diff <= TUNE.limits.dropSwap && startsOk(p.pos, 0)) {
      const rise = Math.max(0, Math.min(1, p.prev.rise / 0.3));
      for (const d of bn.sections.filter(s => s.type === 'drop' && entryOk(s.start))) {
        push(base('dropSwap', p, {
          lead: 0, tail: 1, mult: 1, rateB: t1.r, synced: true, bOffset: d.start,
          score: 3 + d.loudPct * 3 + rise * 2 + closeness(t1.diff, TUNE.limits.dropSwap) * 2,
          reason: `A's build ends at ${fmt(p.pos)}; B's drop (${pct(d.loudPct)} loud, from ${fmt(d.start)}) lands on beat 1, ${bpmTxt}`, meta: { drop: d.start },
        }));
      }
    }
    // ---- Echo Out (cheap, always possible) and Filter Cut (tempos too far apart)
    if (!prevBuild && !cut && startsOk(p.pos, 0) && entryOk(bn.mixIn)) {
      const synced = tO.diff <= TUNE.limits.phraseBlend;
      const key = keyAdj(synced ? tO.r : 1, KEY_EXPOSURE.echoOut);
      if (allow('echoOut')) push(base('echoOut', p, { lead: 0, tail: 8, mult: synced ? tO.mult : 1, rateB: synced ? tO.r : 1, synced, bOffset: bn.mixIn, score: 2 + p.bonus + key.d + (feelClash || drifty ? 0.5 : 0), reason: `A echoes out at the ${p.label}; B starts clean on its intro${synced ? '' : ' (tempos ' + pct(tO.diff) + ' apart)'}${feelClash ? ` (grooves differ: ${an.feel} vs ${bn.feel})` : ''}${key.txt}`, meta: {} }));
      if (allow('filterCut') && !synced && startsOk(p.pos, 4)) push(base('filterCut', p, { lead: 0, tail: 8, mult: 1, rateB: 1, synced: false, bOffset: bn.mixIn, score: 1.5 + p.bonus, reason: `tempos ${pct(tO.diff)} apart: high-pass sweep out at the ${p.label}`, meta: {} }));
    }
  }

  // ---- Word Echo: the same word in A (inside the window) and B
  if (allow('wordEcho') && !fallback && t1.diff <= TUNE.limits.wordEcho && A.timed?.words?.length && B.timed?.words?.length) {
    const wKey = keyAdj(t1.r, KEY_EXPOSURE.wordEcho);
    const okWord = w => w.key && w.conf >= TUNE.wordConf && !(ctx.avoidExplicit && w.explicit) && (A.timed.level > 1 || w.first);
    const bBy = new Map();
    for (const w of B.timed.words) if (okWord(w) && (B.timed.level > 1 || w.first)) { if (!bBy.has(w.key)) bBy.set(w.key, []); bBy.get(w.key).push(w); }
    const countA = new Map(); for (const w of A.timed.words) if (w.key) countA.set(w.key, (countA.get(w.key) || 0) + 1);
    const lastA = new Map();
    for (const aw of A.timed.words) {
      if (!okWord(aw) || !bBy.has(aw.key)) continue;
      const aBeat = wordEchoBeat(Math.floor(beatIndex(an, aw.t) + 0.25)), aPos = beatPos(an, aBeat);
      if (aPos < ctx.earliest || aPos > latest || (!ctx.manual && aPos < Math.min(an.firstMainEnd ?? 0, ctx.target ?? Infinity)) || aPos > an.duration - 4) continue;
      if (sectionAt(an, aw.t)?.type === 'build' || !startsOk(aPos, 0)) continue;
      if (!lastA.has(aw.key) || aw.t > lastA.get(aw.key).aw.t) lastA.set(aw.key, { aw, aBeat, aPos });   // A's last repetition
    }
    for (const [key, { aw, aBeat, aPos }] of lastA) {
      let best = null;
      for (const bw of bBy.get(key)) {
        const bBar = barOf(bn, bw.t - 0.03), bOffset = beatPos(bn, bBar * 4);
        if (!entryOk(bOffset)) continue;
        const bBeatInBar = Math.round(beatIndex(bn, bw.t)) - bBar * 4, aBeatInBar = Math.round(beatIndex(an, aw.t)) - (aBeat - 4);
        const same = bBeatInBar === aBeatInBar, bChorus = bw.section === 'chorus' || bw.section === 'drop', bHigh = (bw.sectionLoud ?? 0) >= 0.6;
        const rep = (countA.get(key) || 0) >= 2, idf = Math.min(3, ctx.idf ? ctx.idf(key) : 1);
        const score = idf + (rep ? 1.5 : 0) + (bChorus ? 1 : 0) + (same ? 1.5 : 0.5) + Math.min(aw.conf, bw.conf) * 2 + closeness(t1.diff, TUNE.limits.wordEcho) + (bHigh ? 1 : 0)
          - Math.max(0, t1.diff - TUNE.vocalStretch) / 0.03 * 2 + wKey.d;   // B enters singing: a stretched voice gives it away
        if (!best || score > best.score) best = { bw, bOffset, score, same, bChorus };
      }
      if (best) push({
        type: 'wordEcho', songId: B.id, aBeat, aTime: aPos, pointLabel: `after '${aw.w}'`, lead: 0, tail: 8, mult: 1, rateB: t1.r, synced: true, bOffset: best.bOffset,
        score: best.score, reason: `both sing '${aw.w}' (A x${countA.get(key)}, B ${best.bw.section || 'verse'}), ${best.same ? 'same beat in bar' : 'different beat in bar'}, ${bpmTxt}${pitchTxt(t1.r)}${wKey.txt}`,
        meta: { word: aw.w, key, aWordTime: aw.t, bWordTime: best.bw.t, wordBeat: (aw.t - aPos) / an.beatLen, aLine: aw.line, bLine: best.bw.line },
      });
    }
  }
  return out.sort((a, b) => b.score - a.score || MOVES[b.type].priority - MOVES[a.type].priority);
}

// final score of a (song, moment) pair
export function finalScore(judgeScore, m, targetPos, recentMoves) {
  let cool = 0;
  const n = TUNE.cooldown[m.type];
  if (n && recentMoves.slice(-(n - 1)).includes(m.type)) cool = TUNE.cooldownPenalty;
  return judgeScore + TUNE.momentWeight * m.score - TUNE.latePerSec * Math.max(0, m.aTime - targetPos) - cool;
}
