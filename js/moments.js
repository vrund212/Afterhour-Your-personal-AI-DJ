// Moment Finder: every legal switch moment between the playing song A and a candidate B, each with a score,
// a time and a recipe. Pure (no DOM / audio) so it can be tested with node.
import { tempoMatch, closeness, beatPos, beatIndex, wordEchoBeat } from './timing.js';
import { cosine } from './analysis-core.js';
import { MOVES } from './recipes.js';

export const TUNE = {
  limits: { beatLock: 0.04, dropSwap: 0.06, wordEcho: 0.08, phraseBlend: 0.08 },
  vocalMax: 0.4, vocalMaxProxy: 0.5, wordConf: 0.6, groove: 0.7, peakLoud: 0.6,
  windowLatest: 45, minLead: 20, lockAhead: 15, minRemainB: 90,
  momentWeight: 0.8, latePerSec: 0.05, cooldownPenalty: 4, cooldown: { wordEcho: 3, dropSwap: 4 },
};
const pct = x => `${Math.round(x * 100)}%`;
const fmt = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const sectionAt = (an, t) => an.sections?.find(s => t >= s.start && t < s.end) || null;
const barOf = (an, pos) => Math.floor(beatIndex(an, pos) / 4 + 1e-6);

// ---------------------------------------------------------------- right exit points in A
export function exitPoints(an, ctx) {
  const bar = 4 * an.beatLen, secs = an.sections || [], all = [];
  const add = (b, prev, next, kind) => {
    const pos = an.beatOffset + b * bar;
    if (all.some(p => p.bar === b)) return;
    const bonus = prev && (prev.type === 'chorus' || prev.type === 'drop') ? 1.5 : next?.type === 'outro' || kind === 'outro' ? 1 : 0;
    all.push({ bar: b, beat: b * 4, pos, prev, next, bonus, kind, label: prev ? `end of ${prev.type}` : kind });
  };
  for (let i = 1; i < secs.length; i++) add(secs[i].startBar, secs[i - 1], secs[i], 'section');
  const ob = Math.round((an.outroStart - an.beatOffset) / bar);
  if (an.outroStart && !all.some(p => p.bar === ob)) add(ob, sectionAt(an, an.outroStart - 0.1), sectionAt(an, an.outroStart + 0.1), 'outro');
  if (ctx.manual) {   // Blend now: any 16-beat phrase line also counts
    const g = ((an.gridPhase || 0) % 4 + 4) % 4;
    for (let b = g; an.beatOffset + b * bar < an.duration; b += 4) add(b, sectionAt(an, an.beatOffset + b * bar - 0.1), sectionAt(an, an.beatOffset + b * bar + 0.1), 'phrase');
  }
  all.sort((a, b) => a.pos - b.pos);
  // a song may leave once its first main part is over OR once its play length is reached (whichever is first):
  // the DJ mixes mid-song instead of waiting for a late chorus
  const minPos = Math.min(an.firstMainEnd ?? 0, ctx.target ?? Infinity);
  const legal = all.filter(p => p.pos <= an.duration - 2 && (ctx.manual || p.pos >= minPos - 0.01) && p.pos <= (an.outroStart ?? an.duration) + 0.01);
  let pts = legal.filter(p => p.pos >= ctx.earliest && p.pos <= ctx.latest), extended = false, fallback = false;
  if (!pts.length && !ctx.manual) {
    // no section boundary inside the window: use the 16-beat phrase lines inside it (never wait for the outro)
    const g = ((an.gridPhase || 0) % 4 + 4) % 4;
    for (let b = g; an.beatOffset + b * bar <= ctx.latest; b += 4) {
      const pos = an.beatOffset + b * bar;
      if (pos >= ctx.earliest && pos >= minPos - 0.01 && pos <= an.duration - 8 * an.beatLen) pts.push({ bar: b, beat: b * 4, pos, prev: sectionAt(an, pos - 0.1), next: sectionAt(an, pos + 0.1), bonus: 0, kind: 'phrase', label: 'phrase line' });
    }
  }
  if (!pts.length) { const nx = legal.find(p => p.pos >= Math.max(ctx.earliest, ctx.latest)); if (nx) { pts = [nx]; extended = true; } }
  if (!pts.length && !ctx.manual) {
    // nothing legal left (A entered late / very short song): next 16-beat line that still fits a short blend
    const g = ((an.gridPhase || 0) % 4 + 4) % 4;
    for (let b = g; an.beatOffset + b * bar < an.duration - 8 * an.beatLen; b += 4) {
      const pos = an.beatOffset + b * bar; if (pos >= ctx.earliest) { pts = [{ bar: b, beat: b * 4, pos, prev: sectionAt(an, pos - 0.1), next: sectionAt(an, pos + 0.1), bonus: 0, kind: 'fallback', label: 'last phrase' }]; fallback = true; break; }
    }
  }
  return { points: pts, extended, fallback, latest: pts.length ? Math.max(ctx.latest, pts[pts.length - 1].pos) : ctx.latest };
}

// a lyric line of A still being sung at the switch (its last word must end >= 1 beat before)
export function cutsLine(song, pos) {
  const lines = song.timed?.lines; if (!lines) return false;
  return lines.some(l => l.t < pos - 0.05 && l.end > pos - song.an.beatLen);
}
const midLine = (song, pos) => (song.timed?.lines || []).some(l => l.t < pos - 0.05 && l.end > pos + 0.1);
function vocalsLow(an, fromBeat, toBeat, max) {
  const b0 = Math.max(0, Math.floor(fromBeat / 4)), b1 = Math.min(an.bars.length, Math.ceil(toBeat / 4));
  if (an.vocalSource === 'proxy') {   // audio-only estimate: the overlap must be low on average and never clearly sung
    let sum = 0, peak = 0; for (let b = b0; b < b1; b++) { sum += an.bars[b].vocal; peak = Math.max(peak, an.bars[b].vocal); }
    return b1 <= b0 || (sum / (b1 - b0) < TUNE.vocalMaxProxy && peak < 0.8);
  }
  for (let b = b0; b < b1; b++) if (an.bars[b].vocal >= max) return false;   // timed lyrics: the whole overlap
  return true;
}
const meanLoud = (an, fromBeat, toBeat) => { const b0 = Math.max(0, Math.floor(fromBeat / 4)), b1 = Math.min(an.bars.length, Math.ceil(toBeat / 4)); let s = 0; for (let b = b0; b < b1; b++) s += an.bars[b].loudPct; return b1 > b0 ? s / (b1 - b0) : 0; };

// ---------------------------------------------------------------- findMoments
// A, B: { id, an, timed? }   ctx: { effA, earliest, target, latest, minStartPos, peak, energyMatch (0..1),
//        idf(key), avoidExplicit, manual, bEntryMax, allow (set of move types) }
export function findMoments(A, B, ctx) {
  const an = A.an, bn = B.an; if (!an || !bn || !an.sections || !bn.sections) return [];
  const { points, fallback, latest } = exitPoints(an, ctx);
  const out = [], allow = t => !ctx.allow || ctx.allow.has(t);
  const t1 = tempoMatch(ctx.effA, bn.bpm, false), tO = tempoMatch(ctx.effA, bn.bpm, true);
  const bpmTxt = `${ctx.effA.toFixed(1)} vs ${(bn.bpm * tO.mult).toFixed(1)} BPM`;
  const startsOk = (aPos, leadBeats) => aPos - leadBeats * an.beatLen >= (ctx.minStartPos ?? -Infinity);
  const entryOk = pos => pos >= 0 && pos < bn.duration - TUNE.minRemainB && (ctx.bEntryMax == null || pos <= ctx.bEntryMax) && !midLine(B, pos);
  const base = (type, p, extra) => ({ type, songId: B.id, aBeat: p.beat, aTime: p.pos, pointLabel: p.label, ...extra });
  const push = m => { m.score = +m.score.toFixed(2); out.push(m); };

  for (const p of points) {
    const prevBuild = p.prev?.type === 'build';
    const cut = cutsLine(A, p.pos);
    // ---- Phrase Blend: B can enter on its intro, or mid-song where its beat / vocals are right
    //      (a drums-only section, the start of a chorus or drop), never mid-line
    if (allow('phraseBlend') && !prevBuild && !cut && tO.diff <= TUNE.limits.phraseBlend) {
      const entries = [{ pos: bn.mixIn, bonus: 0, label: 'its intro' }];
      for (const sec of bn.sections) {
        if (sec.start <= bn.mixIn + 1) continue;
        if (sec.drums) entries.push({ pos: sec.start, bonus: 0.4, label: `its drums at ${fmt(sec.start)}` });
        else if (sec.type === 'chorus' || sec.type === 'drop') entries.push({ pos: sec.start, bonus: 0.6, label: `its ${sec.type} at ${fmt(sec.start)}` });
      }
      let best = null;
      for (const L of ctx.peak ? [16, 8] : [32, 16, 8]) {
        const h = L / 2;
        if (p.pos + h * an.beatLen > an.duration - 0.3 || !startsOk(p.pos, h) || !vocalsLow(an, p.beat - h, p.beat + h, TUNE.vocalMax)) continue;
        for (const e of entries) {
          if (!entryOk(e.pos)) continue;
          const score = 3 + closeness(tO.diff, TUNE.limits.phraseBlend) * 2 + (ctx.energyMatch ?? 0.5) + p.bonus + e.bonus;
          if (!best || score > best.score) best = { e, L, h, score };
        }
        if (best) break;
      }
      if (best) push(base('phraseBlend', p, {
        lead: best.h, tail: best.h, mult: tO.mult, rateB: tO.r, synced: true, bOffset: best.e.pos + best.h * bn.beatLen / tO.mult,
        score: best.score, reason: `${best.L}-beat blend at the ${p.label}; B enters on ${best.e.label}, ${bpmTxt}`, meta: { L: best.L, bEntry: best.e.pos },
      }));
    }
    // ---- Beat Lock
    if (allow('beatLock') && !prevBuild && !cut && t1.diff <= TUNE.limits.beatLock) {
      const n = ctx.peak ? 8 : 16, aLoud = meanLoud(an, p.beat - n, p.beat), aSec = sectionAt(an, p.pos - 0.1);
      if (aLoud >= TUNE.peakLoud && aSec && startsOk(p.pos, n) && vocalsLow(an, p.beat - n, p.beat + n / 2, TUNE.vocalMax)) {
        let best = null;
        bn.sections.forEach((s, i) => {
          if (!s.drums || !entryOk(s.start)) return;
          const sim = cosine(aSec.groove, s.groove); if (sim < TUNE.groove) return;
          let bars = 0; for (let j = i; j < bn.sections.length && bn.sections[j].drums; j++) bars += bn.sections[j].endBar - bn.sections[j].startBar;
          const on16 = ((p.bar - (an.gridPhase || 0)) % 16 + 16) % 16 === 0;
          const score = sim * 4 + aLoud * 2 + (bars >= 8 ? 2 : 0.5) + closeness(t1.diff, TUNE.limits.beatLock) * 2 + (on16 ? 1 : 0) + p.bonus - s.start * 0.002;
          if (!best || score > best.score) best = { s, sim, bars, score };
        });
        if (best) push(base('beatLock', p, {
          lead: n, tail: n / 2, mult: 1, rateB: t1.r, synced: true, bOffset: best.s.start + n * bn.beatLen,
          score: best.score, reason: `groove ${pct(best.sim)} alike, B's drums (${best.s.type} at ${fmt(best.s.start)}) slide under A's ${aSec.type} (${pct(aLoud)} loud), ${bpmTxt}`,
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
      if (allow('echoOut')) push(base('echoOut', p, { lead: 0, tail: 8, mult: synced ? tO.mult : 1, rateB: synced ? tO.r : 1, synced, bOffset: bn.mixIn, score: 2 + p.bonus, reason: `A echoes out at the ${p.label}; B starts clean on its intro${synced ? '' : ' (tempos ' + pct(tO.diff) + ' apart)'}`, meta: {} }));
      if (allow('filterCut') && !synced && startsOk(p.pos, 4)) push(base('filterCut', p, { lead: 4, tail: 0.5, mult: 1, rateB: 1, synced: false, bOffset: bn.mixIn + 4 * 60 / ctx.effA, score: 1.5 + p.bonus, reason: `tempos ${pct(tO.diff)} apart: high-pass sweep out at the ${p.label}`, meta: {} }));
    }
  }

  // ---- Word Echo: the same word in A (inside the window) and B
  if (allow('wordEcho') && !fallback && t1.diff <= TUNE.limits.wordEcho && A.timed?.words?.length && B.timed?.words?.length) {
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
        if (!entryOk(bOffset) || (B.timed.lines[bw.line] && B.timed.lines[bw.line].t < bOffset - 0.05)) continue;
        const bBeatInBar = Math.round(beatIndex(bn, bw.t)) - bBar * 4, aBeatInBar = Math.round(beatIndex(an, aw.t)) - (aBeat - 4);
        const same = bBeatInBar === aBeatInBar, bChorus = bw.section === 'chorus' || bw.section === 'drop', bHigh = (bw.sectionLoud ?? 0) >= 0.6;
        const rep = (countA.get(key) || 0) >= 2, idf = Math.min(3, ctx.idf ? ctx.idf(key) : 1);
        const score = idf + (rep ? 1.5 : 0) + (bChorus ? 1 : 0) + (same ? 1.5 : 0.5) + Math.min(aw.conf, bw.conf) * 2 + closeness(t1.diff, TUNE.limits.wordEcho) + (bHigh ? 1 : 0);
        if (!best || score > best.score) best = { bw, bOffset, score, same, bChorus };
      }
      if (best) push({
        type: 'wordEcho', songId: B.id, aBeat, aTime: aPos, pointLabel: `after '${aw.w}'`, lead: 0, tail: 8, mult: 1, rateB: t1.r, synced: true, bOffset: best.bOffset,
        score: best.score, reason: `both sing '${aw.w}' (A x${countA.get(key)}, B ${best.bw.section || 'verse'}), ${best.same ? 'same beat in bar' : 'different beat in bar'}, ${bpmTxt}`,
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
