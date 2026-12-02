import test from 'node:test';
import assert from 'node:assert/strict';
import { posAt, timeAt, rateAt, bStart, wordEchoBeat, recipeBeatTime, tempoMatch, nextGridPos } from '../js/timing.js';
import { compileRecipe, RECIPES } from '../js/recipes.js';

const near = (a, b, eps = 1e-6, msg) => assert.ok(Math.abs(a - b) <= eps, `${msg || ''} ${a} vs ${b}`);

test('blueprint worked example: B 124 BPM under A at 126, Beat Lock 16-beat lead-in', () => {
  const effA = 126, r = 126 / 124, T = 100;
  assert.equal(+r.toFixed(4), 1.0161);
  const L = 16 * 60 / effA; near(L, 7.619, 1e-3);
  const bOffset = 30.97 + L * r; near(bOffset, 38.71, 0.01);
  const s = bStart({ T, leadInBeats: 16, effA, r, bOffset });
  near(s.startOffset, 30.97, 1e-9); near(s.startAt, T - L, 1e-9);
  // B's 17th beat (16 beats after the start of its drums at 30.97 s) lands exactly on T
  const bBeatLen = 60 / 124, t17 = s.startAt + 16 * bBeatLen / r;
  near(t17, T, 1e-9);
});

test('bStart never asks for a negative buffer offset', () => {
  const s = bStart({ T: 50, leadInBeats: 16, effA: 120, r: 1, bOffset: 3 });
  assert.equal(s.startOffset, 0); near(s.startAt + (3 - 0) / 1, 50, 1e-9);
});

test('Word Echo lands on the downbeat one bar after the word', () => {
  assert.equal(wordEchoBeat(212), 216); assert.equal(wordEchoBeat(215), 216); assert.equal(wordEchoBeat(216), 220); assert.equal(wordEchoBeat(-1), 0);
});

test('anchor math: position <-> time with a tempo ride', () => {
  const a = { t: 10, pos: 30, r0: 1.04, r1: 1, dur: 20 };
  for (const t of [10, 12.5, 20, 29.9, 30, 45]) near(timeAt(a, posAt(a, t)), t, 1e-6, `t=${t}`);
  near(rateAt(a, 20), 1.02, 1e-9); near(posAt(a, 30), 30 + 1.02 * 20, 1e-9);
  const c = { t: 5, pos: 0, r0: 1.1, r1: 1.1, dur: 0 }; near(timeAt(c, 11), 15, 1e-9);
});

test('recipe beats convert to clock time on A\'s grid at its effective tempo', () => {
  near(recipeBeatTime(100, -16, 120), 92); near(recipeBeatTime(100, 8, 128), 103.75);
  const ev = compileRecipe(RECIPES.beatLock({ lead: 16 }), 100, 120);
  assert.equal(ev[0].t, 92); assert.ok(ev.every((e, i) => i === 0 || e.t >= ev[i - 1].t), 'events sorted');
  const swap = ev.filter(e => e.param === 'bass' && e.beat === 0);
  assert.equal(swap.length, 2); assert.ok(swap.every(e => e.t === 100), 'bass swap exactly on beat 0');
});

test('every recipe starts B no earlier than its lead-in and has only valid kinds', () => {
  for (const [name, fn] of Object.entries(RECIPES)) {
    const r = fn({ lead: 16, L: 32, wordBeat: -2 });
    for (const [beat, deck, , , kind] of r.steps) {
      assert.ok(['set', 'ramp', 'exp', 'curve'].includes(kind), `${name} kind ${kind}`);
      if (deck === 'B') assert.ok(beat >= -r.leadInBeats, `${name}: B step at ${beat} before its lead-in ${r.leadInBeats}`);
    }
  }
});

test('tempo match picks half/double time', () => {
  const m = tempoMatch(124, 63); assert.equal(m.mult, 2); near(m.r, 124 / 126, 1e-9);
  assert.equal(tempoMatch(124, 63, false).mult, 1);
  near(nextGridPos({ beatOffset: 0.5, beatLen: 0.5 }, 3.2, 4), 4.5);
});

test('keys: pitch moves the key (+6% = one semitone = 7 steps on the wheel); handbook Camelot moves', async () => {
  const { shiftKey, harmonicFit } = await import('../js/keys.js');
  assert.equal(shiftKey('8A', 1.06).code, '3A');
  assert.equal(shiftKey('8A', 1 / 1.06).code, '1A');
  assert.equal(shiftKey('12B', 1).code, '12B');
  assert.equal(harmonicFit('8A', '8B').label, 'relative major/minor');
  assert.equal(harmonicFit('8A', '9A').fit, 0.85);
  assert.ok(harmonicFit('8A', '10A').lift && harmonicFit('8A', '3A').lift);
  assert.equal(harmonicFit('8A', '2B').fit, 0);
});
