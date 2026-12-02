import test from 'node:test';
import assert from 'node:assert/strict';
import { findMoments, exitPoints, finalScore } from '../js/moments.js';

// A hand-built analysis: 124 BPM, sections like the blueprint's house track
function song(id, { bpm = 124, layout, vocal = 0.1, words = null }) {
  const beatLen = 60 / bpm, bar = 4 * beatLen, beatOffset = 0;
  const sections = []; let b = 0;
  for (const [type, bars, extra = {}] of layout) {
    sections.push({ type, startBar: b, endBar: b + bars, start: b * bar, end: (b + bars) * bar, loudPct: type === 'drop' ? 0.9 : type === 'build' ? 0.5 : 0.3, rise: type === 'build' ? 0.3 : 0, drums: type === 'intro', groove: [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], ...extra });
    b += bars;
  }
  const nb = b, bars = Array.from({ length: nb }, (_, i) => { const s = sections.find(x => i >= x.startBar && i < x.endBar); return { loudPct: s.loudPct, vocal }; });
  const an = { bpm, beatLen, beatOffset, duration: nb * bar, sections, bars, gridPhase: 0, mixIn: 0, firstMainEnd: sections.find(s => s.type === 'drop').end, outroStart: sections[sections.length - 1].start };
  return { id, an, timed: words };
}
const layout = [['intro', 16], ['build', 8], ['drop', 16], ['breakdown', 16], ['build', 8], ['drop', 32], ['outro', 16]];
// 124 BPM: bar = 1.935 s.  drop1 ends bar 40 (77.4 s), build2 ends bar 64 (123.9 s), outro at bar 96 (185.8 s)

test('right points: never before the target / first drop; window extends to the next right point', () => {
  const A = song('A', { layout }), bar = 4 * A.an.beatLen;
  const r = exitPoints(A.an, { earliest: 30, latest: 75 });
  assert.equal(r.points.length, 1); assert.ok(r.extended); assert.equal(r.points[0].bar, 40, 'end of the first drop');
  const r2 = exitPoints(A.an, { earliest: 120, latest: 165 });
  assert.deepEqual(r2.points.map(p => p.bar), [64]);
  assert.ok(r2.points.every(p => p.pos >= 120));
  const r3 = exitPoints(A.an, { earliest: 125, latest: 170 });
  assert.ok(r3.points.length && r3.points.every(p => p.kind === 'phrase' && p.pos >= 125 && p.pos <= 170), 'no section line inside: hands over on a 16-beat phrase line inside the window');
  assert.ok(r3.points.every(p => p.bar % 4 === 0));
  const r4 = exitPoints(A.an, { earliest: 40, target: 40, latest: 85 });
  assert.ok(r4.points.some(p => p.pos < 77.4), 'play length reached before the first drop ends: may leave mid-song');
});

test('Drop Swap is offered at the end of a build when B has a drop; nothing earlier than the window', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 125, layout });
  const ms = findMoments(A, B, { effA: 124, earliest: 120, latest: 165, minStartPos: 100, energyMatch: 0.5 });
  assert.ok(ms.length > 0);
  assert.ok(ms.every(m => m.aTime >= 120), 'no early moments');
  const ds = ms.find(m => m.type === 'dropSwap');
  assert.ok(ds, 'drop swap found'); assert.equal(ds.aBeat, 64 * 4);
  assert.ok(Math.abs(ds.bOffset - B.an.sections[2].start) < 1e-9, 'B enters on its drop');
  assert.equal(ms[0].type, 'dropSwap', 'it is the best move here');
  assert.ok(!ms.some(m => m.type === 'phraseBlend' && m.aBeat === 256), 'no ordinary blend inside a build');
});

test('Beat Lock needs a loud bar in A, a drums section in B and close tempos', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 125, layout });
  const ms = findMoments(A, B, { effA: 124, earliest: 75, latest: 80, minStartPos: 0, energyMatch: 0.5 });
  const bl = ms.find(m => m.type === 'beatLock');
  assert.ok(bl, `beat lock at the end of drop 1: ${ms.map(m => m.type)}`);
  assert.equal(bl.aBeat, 160); assert.equal(bl.lead, 16);
  assert.ok(Math.abs(bl.bOffset - (0 + 16 * B.an.beatLen)) < 1e-9, 'B is 16 beats into its drums at the switch');
  const far = song('C', { bpm: 135, layout });
  assert.ok(!findMoments(A, far, { effA: 124, earliest: 75, latest: 80, minStartPos: 0 }).some(m => m.type === 'beatLock'));
  const vocal = song('V', { layout, vocal: 0.9 });
  assert.ok(!findMoments(vocal, B, { effA: 124, earliest: 75, latest: 80, minStartPos: 0 }).some(m => ['beatLock', 'phraseBlend'].includes(m.type)), 'no overlap while A sings');
});

test('Word Echo: B enters one bar after A\'s last "tonight", on its own word bar', () => {
  const beatLen = 60 / 124;
  const w = (t, key, extra = {}) => ({ w: key, key, t, beat: Math.round(t / beatLen), conf: 0.9, first: true, line: 0, section: 'chorus', sectionLoud: 0.8, ...extra });
  const aWords = { level: 2, lines: [{ t: 0, end: 1 }], words: [w(170 * beatLen, 'tonight'), w(190 * beatLen + 0.01, 'tonight'), w(210 * beatLen, 'tonight')] };
  const bWords = { level: 2, lines: [{ t: 41 * beatLen, end: 41 * beatLen + 2 }], words: [w(41 * beatLen, 'tonight')] };
  const A = song('A', { layout, words: aWords }), B = song('B', { bpm: 125, layout, words: bWords });
  const ms = findMoments(A, B, { effA: 124, earliest: 77, latest: 122, minStartPos: 0, idf: () => 2 });
  const we = ms.find(m => m.type === 'wordEcho');
  assert.ok(we, 'word echo found');
  assert.equal(we.aBeat, 212, 'bar after the LAST repetition inside the window (beat 210 -> 212)');
  assert.ok(Math.abs(we.bOffset - 40 * B.an.beatLen) < 1e-9, 'B starts at the start of its word bar');
  assert.ok(we.meta.wordBeat < 0 && we.meta.wordBeat >= -4);
});

test('cooldown: a second Word Echo within 3 transitions is penalised', () => {
  const m = { type: 'wordEcho', score: 8, aTime: 100 };
  assert.equal(finalScore(10, m, 100, ['wordEcho', 'phraseBlend']) + 4, finalScore(10, m, 100, ['phraseBlend', 'beatLock']));
  assert.equal(finalScore(10, m, 80, []), 10 + 0.8 * 8 - 0.05 * 20);
});

test('Phrase Blend can bring B in mid-song on its drop (not only its intro), never in the last 90 s', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 125, layout });
  const pb = findMoments(A, B, { effA: 124, earliest: 75, latest: 80, minStartPos: 0, energyMatch: 0.5, allow: new Set(['phraseBlend']) })[0];
  assert.ok(pb, 'phrase blend found');
  const drop1 = B.an.sections.find(s => s.type === 'drop');
  assert.equal(pb.meta.bEntry, drop1.start, `B enters on its drop: ${pb.reason}`);
  assert.ok(Math.abs(pb.bOffset - (drop1.start + pb.lead * B.an.beatLen)) < 1e-9);
  assert.ok(pb.meta.bEntry < B.an.duration - 90);
});

test('never plays into the outro: exits stop at the last chorus/drop, low-energy points are skipped', async () => {
  const { lastExit } = await import('../js/moments.js');
  const A = song('A', { layout });
  const ceil = lastExit(A.an);
  assert.ok(Math.abs(ceil - A.an.sections.find(s => s.startBar === 64).end) < 1e-9, 'end of the last drop');
  const r = exitPoints(A.an, { earliest: 150, target: 150, latest: 400 });
  assert.ok(r.points.length && r.points.every(p => p.pos <= ceil + 0.01), `no exit inside the outro: ${r.points.map(p => p.pos.toFixed(1))}`);
  const r2 = exitPoints(A.an, { earliest: 60, target: 60, latest: 110 });   // end of drop (loud) and end of breakdown (quiet)
  assert.deepEqual(r2.points.map(p => p.bar), [40], 'the quiet end of the breakdown is skipped while a high point exists');
});

// ---- handbook rules: groove feel, tempo drift, key as heard, vocal tempo window
const ctx0 = { effA: 124, earliest: 75, latest: 80, minStartPos: 0, energyMatch: 0.5 };

test('a swung / 6-8 groove never long-blends into a straight one: echo out instead', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 125, layout });
  A.an.feel = 'straight'; B.an.feel = 'swung';
  const ms = findMoments(A, B, ctx0);
  assert.ok(!ms.some(m => m.type === 'phraseBlend' || m.type === 'beatLock'), ms.map(m => m.type).join());
  assert.ok(ms.some(m => m.type === 'echoOut'));
  B.an.feel = 'mixed';   // unknown feel: no restriction
  assert.ok(findMoments(A, B, ctx0).some(m => m.type === 'phraseBlend'));
});

test('a drifting (live-played) song gets only short 8-beat overlaps and no Beat Lock', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 125, layout });
  B.an.driftMs = 55;
  const ms = findMoments(A, B, ctx0);
  assert.ok(!ms.some(m => m.type === 'beatLock'));
  const pb = ms.find(m => m.type === 'phraseBlend');
  assert.ok(pb && pb.meta.L === 8, `blend length ${pb?.meta.L}`);
});

test('key as heard: a clash lowers a long blend, a matching key raises it; pitching moves the key', () => {
  const mk = (ka, kb, bpmB = 124) => {
    const A = song('A', { layout }), B = song('B', { bpm: bpmB, layout });
    A.key = ka; B.key = kb;
    return findMoments(A, B, { ...ctx0, allow: new Set(['phraseBlend']) })[0];
  };
  const same = mk('8A', '8A'), clash = mk('8A', '2B'), none = mk(null, null);
  assert.ok(same.score > none.score && none.score > clash.score, `${same.score} ${none.score} ${clash.score}`);
  assert.match(clash.reason, /keys clash/);
  // B at 117 BPM is pitched +6% to 124: its 1A sounds as 8A (one semitone up) -> same key
  const pitched = mk('8A', '1A', 117);
  assert.match(pitched.reason, /8A → 8A \(1A pitched\): same key/);
});

test('B entering on its chorus (vocals) needs the tempo inside the 5% vocal window', () => {
  const A = song('A', { layout }), B = song('B', { bpm: 117.5, layout });   // 5.5% apart
  for (const s of B.an.sections) s.drums = false;
  const pb = findMoments(A, B, { ...ctx0, allow: new Set(['phraseBlend']) })[0];
  assert.ok(pb, 'still blends');
  assert.equal(pb.meta.bEntry, B.an.mixIn, `enters on the intro, not mid-chorus: ${pb.reason}`);
});
