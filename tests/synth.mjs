// Synthetic test tracks: kicks on every beat (accented downbeats), hats on off-beats, optional song structure.
export const SR = 22050;

function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }

// triplet: hats on the triplet off-beats (6/8 / swung feel); driftSec: live-played tempo wander (beats move by
// up to +-driftSec); gain: overall level.
// sections: [{bars, kick: 0..1, bass: 0..1, hats: 0..1, noise: 0..1 (riser), pad: 0..1}]
export function makeTrack({ bpm = 124, firstBeat = 0.37, seconds = 240, sections = null, seed = 1, triplet = false, driftSec = 0, gain = 1 } = {}) {
  const n = Math.floor(seconds * SR), x = new Float32Array(n), beat = 60 / bpm, rand = rng(seed);
  const secs = sections || [{ bars: 1e9, kick: 1, bass: 0.6, hats: 0.5, noise: 0, pad: 0.2 }];
  const sectionAt = bar => { let b = 0; for (const s of secs) { if (bar < b + s.bars) return { s, pos: (bar - b) / s.bars }; b += s.bars; } return { s: secs[secs.length - 1], pos: 1 }; };
  const add = (t0, len, fn) => { const i0 = Math.floor(t0 * SR); for (let i = 0; i < len * SR && i0 + i < n; i++) if (i0 + i >= 0) x[i0 + i] += fn(i / SR); };
  for (let k = 0; ; k++) {
    const t = firstBeat + k * beat + driftSec * Math.sin(2 * Math.PI * k / 256); if (t >= seconds) break;
    const { s, pos } = sectionAt(Math.floor(k / 4)), down = k % 4 === 0;
    if (s.kick) add(t, 0.25, u => s.kick * (down ? 0.9 : 0.7) * Math.sin(2 * Math.PI * (50 + 90 * Math.exp(-u * 30)) * u) * Math.exp(-u * 14));
    if (s.bass) add(t + beat / 2, beat / 2, u => s.bass * 0.35 * Math.sin(2 * Math.PI * 55 * u) * Math.min(1, u * 80) * Math.exp(-u * 3));
    if (s.hats) for (const f of triplet ? [1 / 3, 2 / 3] : [0.5]) add(t + beat * f, 0.04, () => s.hats * 0.12 * (rand() * 2 - 1));
    if (s.noise) add(t, beat, () => s.noise * pos * 0.25 * (rand() * 2 - 1));
    if (s.pad) add(t, beat, u => s.pad * 0.08 * (Math.sin(2 * Math.PI * 440 * (t + u)) + Math.sin(2 * Math.PI * 554.4 * (t + u)) + Math.sin(2 * Math.PI * 659.3 * (t + u))));
  }
  if (gain !== 1) for (let i = 0; i < n; i++) x[i] *= gain;
  return x;
}
