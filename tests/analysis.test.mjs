import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeSignal, detectKey, cosine } from '../js/analysis-core.js';
import { makeTrack, SR } from './synth.mjs';

test('124.00 BPM click track: tempo within 0.05 BPM, first beat within 10 ms', () => {
  const an = analyzeSignal(makeTrack({ bpm: 124, firstBeat: 0.37 }), SR);
  assert.ok(Math.abs(an.bpm - 124) <= 0.05, `bpm ${an.bpm}`);
  const err = Math.abs(an.beatOffset - 0.37);
  assert.ok(err <= 0.010, `first downbeat ${an.beatOffset} (err ${(err * 1000).toFixed(1)} ms)`);
});

test('128 BPM with a different first beat', () => {
  const an = analyzeSignal(makeTrack({ bpm: 128, firstBeat: 1.113, seed: 5 }), SR);
  assert.ok(Math.abs(an.bpm - 128) <= 0.05, `bpm ${an.bpm}`);
  assert.ok(Math.abs(an.beatOffset - 1.113) <= 0.010, `first downbeat ${an.beatOffset}`);
});

test('87 BPM: half/double time resolves with a tagged BPM, octave-equivalent without', () => {
  const x = makeTrack({ bpm: 87, firstBeat: 0.2, seed: 3 });
  const tagged = analyzeSignal(x, SR, { metaBpm: 87 });
  assert.ok(Math.abs(tagged.bpm - 87) <= 0.05, `tagged bpm ${tagged.bpm}`);
  const free = analyzeSignal(x, SR);
  const oct = [87, 174, 43.5].some(b => Math.abs(free.bpm - b) / b < 0.002);
  assert.ok(oct, `untagged bpm ${free.bpm} is not 87 or an octave of it`);
});

test('sections: intro, build and drop found; drop starts within 1 bar of the truth', () => {
  const sections = [
    { bars: 16, kick: 1, bass: 0, hats: 0.3, noise: 0, pad: 0 },          // intro: drums, no bass
    { bars: 32, kick: 1, bass: 0.7, hats: 0.5, noise: 0, pad: 0.4 },      // groove
    { bars: 16, kick: 0, bass: 0, hats: 0.2, noise: 0, pad: 0.5 },         // breakdown
    { bars: 8, kick: 0.5, bass: 0, hats: 0.6, noise: 1, pad: 0.3 },        // build (riser)
    { bars: 32, kick: 1.3, bass: 1.2, hats: 0.8, noise: 0, pad: 0.6 },    // drop
    { bars: 16, kick: 0.8, bass: 0.2, hats: 0.3, noise: 0, pad: 0 },       // outro
  ];
  const bpm = 124, fb = 0.25, bar = 4 * 60 / bpm, seconds = fb + 120 * bar + 1;
  const an = analyzeSignal(makeTrack({ bpm, firstBeat: fb, seconds, sections, seed: 9 }), SR);
  const types = an.sections.map(s => `${s.type}@${s.startBar}`).join(' ');
  const drop = an.sections.find(s => s.type === 'drop');
  assert.ok(drop, `no drop detected: ${types}`);
  assert.ok(Math.abs(drop.startBar - 72) <= 1, `drop at bar ${drop.startBar}, expected 72: ${types}`);
  assert.equal(an.sections[0].type, 'intro', types);
  assert.ok(an.sections.some(s => s.type === 'build' && Math.abs(s.startBar - 64) <= 1), `no build at bar 64: ${types}`);
  assert.ok(an.firstMainEnd > an.sections[0].end, 'firstMainEnd after the intro');
});

test('groove fingerprint: four-on-the-floor vs itself is similar', () => {
  const a = analyzeSignal(makeTrack({ bpm: 124, seconds: 60 }), SR), b = analyzeSignal(makeTrack({ bpm: 125, seconds: 60, seed: 4 }), SR);
  assert.ok(cosine(a.sections[0].groove, b.sections[0].groove) > 0.85);
});

test('key detection: A minor triad pad scores as 8A or its relative 8B', () => {
  const n = SR * 20, x = new Float32Array(n);
  for (let i = 0; i < n; i++) { const t = i / SR; x[i] = 0.2 * (Math.sin(2 * Math.PI * 220 * t) + Math.sin(2 * Math.PI * 261.63 * t) + Math.sin(2 * Math.PI * 329.63 * t) + 0.5 * Math.sin(2 * Math.PI * 110 * t)); }
  const k = detectKey(x, SR);
  assert.ok(['8A', '8B'].includes(k.camelot), `key ${k.camelot} ${k.name}`);
});

test('groove feel: straight 8th hats vs triplet (6/8, swung) hats', () => {
  const s = analyzeSignal(makeTrack({ bpm: 124, seconds: 90 }), SR), t = analyzeSignal(makeTrack({ bpm: 124, seconds: 90, triplet: true }), SR);
  assert.equal(s.feel, 'straight', `swing ${s.swing}`); assert.equal(t.feel, 'swung', `swing ${t.swing}`);
});

test('tempo drift: a steady grid reads ~0 ms, a live-played wander is caught', () => {
  const steady = analyzeSignal(makeTrack({ bpm: 124, seconds: 120 }), SR), live = analyzeSignal(makeTrack({ bpm: 124, seconds: 120, driftSec: 0.05 }), SR);
  assert.ok(steady.driftMs <= 10, `steady ${steady.driftMs} ms`);
  assert.ok(live.driftMs >= 30, `live ${live.driftMs} ms`);
});

test('loudness: a quiet master is raised, a loud one is not, peaks are respected', () => {
  const loud = analyzeSignal(makeTrack({ seconds: 60, gain: 2 }), SR), quiet = analyzeSignal(makeTrack({ seconds: 60, gain: 0.9 }), SR);
  assert.ok(loud.gainDb < 0 && quiet.gainDb > loud.gainDb + 4, `${quiet.gainDb} vs ${loud.gainDb}`);
  assert.ok(Math.abs(loud.loudDb + loud.gainDb - (-11)) < 0.1, 'a loud master is turned down to the target');
  assert.ok(quiet.peakDb + quiet.gainDb <= 2.01, 'a quiet one is raised only until its peaks sit 2 dB over full scale');
});
