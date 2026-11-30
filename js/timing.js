// Timing math: pure functions, unit tested in tests/timing.test.mjs.
// An "anchor" describes a playing deck: at AudioContext time t it was at song position pos, with playbackRate
// ramping linearly from r0 to r1 over dur seconds (dur 0 = constant rate r1).

export function posAt(a, t) {
  const dt = t - a.t; if (dt <= 0) return a.pos;
  if (a.dur > 0 && dt < a.dur) return a.pos + a.r0 * dt + (a.r1 - a.r0) * dt * dt / (2 * a.dur);
  return a.pos + (a.dur > 0 ? (a.r0 + a.r1) / 2 * a.dur : 0) + a.r1 * (dt - a.dur);
}
export function rateAt(a, t) {
  const dt = t - a.t; if (dt <= 0) return a.r0;
  if (a.dur > 0 && dt < a.dur) return a.r0 + (a.r1 - a.r0) * dt / a.dur; return a.r1;
}
// context time at which the song reaches position p
export function timeAt(a, p) {
  if (p <= a.pos) return a.t - (a.pos - p) / a.r0;
  const d = p - a.pos;
  if (a.dur > 0) {
    const rampDist = (a.r0 + a.r1) / 2 * a.dur;
    if (d <= rampDist) { const k = (a.r1 - a.r0) / a.dur; return Math.abs(k) < 1e-9 ? a.t + d / a.r0 : a.t + (-a.r0 + Math.sqrt(a.r0 * a.r0 + 2 * k * d)) / k; }
    return a.t + a.dur + (d - rampDist) / a.r1;
  }
  return a.t + d / a.r1;
}

// beat grid (song seconds)
export const beatPos = (an, k) => an.beatOffset + k * an.beatLen;
export const beatIndex = (an, pos) => (pos - an.beatOffset) / an.beatLen;
export const nextGridPos = (an, pos, beats) => { const g = beats * an.beatLen; return an.beatOffset + Math.ceil((pos - an.beatOffset - 1e-6) / g) * g; };

// a recipe step at `beat` (A's beats from the switch point) happens at this context time
export const recipeBeatTime = (T, beat, effA) => T + beat * 60 / effA;

// Start B so that its song position bOffset plays exactly at context time T (A's switch beat).
// B plays at rate r and is audible for leadInBeats of A before T.
export function bStart({ T, leadInBeats, effA, r, bOffset }) {
  const L = leadInBeats * 60 / effA;
  let startAt = T - L, startOffset = bOffset - L * r;
  if (startOffset < 0) { startAt += -startOffset / r; startOffset = 0; }
  return { startAt, startOffset, L };
}
// Word Echo: the switch lands on the downbeat one bar after the bar holding A's word
export const wordEchoBeat = wordBeat => (Math.floor(wordBeat / 4) + 1) * 4;
// tempo match: interpret B at half / normal / double time, whichever is closest to A's effective tempo
export function tempoMatch(effA, bpmB, allowOctave = true) {
  const mults = allowOctave ? [0.5, 1, 2] : [1];
  const mult = mults.reduce((a, m) => Math.abs(bpmB * m - effA) < Math.abs(bpmB * a - effA) ? m : a, 1);
  const diff = Math.abs(bpmB * mult - effA) / effA;
  return { mult, diff, r: effA / (bpmB * mult) };
}
export const closeness = (diff, limit) => Math.max(0, 1 - diff / limit);
