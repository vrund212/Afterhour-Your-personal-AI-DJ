// Live FX while a song plays: echo throws, build-ups with noise risers and filter sweeps into drops, loop rolls,
// bass kills, reverb throws, filter dips. Everything is timed on the song's beat grid and sections.
// Auto FX picks them from the song structure (intensity: subtle / normal / party); buttons fire them by hand.
import { S, toast } from './state.js';

export const FX_LIST = {
  echo: { icon: '◌', label: 'Echo throw' }, build: { icon: '⤴', label: 'Build & drop' }, roll: { icon: '⟳', label: 'Loop roll' },
  bass: { icon: '▁', label: 'Bass kill' }, reverb: { icon: '≈', label: 'Reverb throw' }, riser: { icon: '✦', label: 'Noise riser' }, dip: { icon: '◐', label: 'Filter dip' },
};

let bus = null;
// shared reverb (generated impulse) + noise buffer for risers
export function initFx(ctx, out, decks) {
  const len = Math.floor(ctx.sampleRate * 2.6), ir = ctx.createBuffer(2, len, ctx.sampleRate);
  for (let c = 0; c < 2; c++) { const d = ir.getChannelData(c); for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 2.6); }
  const reverb = ctx.createConvolver(); reverb.buffer = ir;
  const wet = ctx.createGain(); wet.gain.value = 0.9; reverb.connect(wet); wet.connect(out);
  const noise = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate), nd = noise.getChannelData(0);
  for (let i = 0; i < nd.length; i++) nd[i] = Math.random() * 2 - 1;
  bus = { ctx, out, reverb, noise };
  for (const d of decks) d.attachReverb(reverb);
}

// ---------------------------------------------------------------- the effects (t = context time, beat = seconds per beat)
function echoThrow(d, t, beat) {
  d.delay.delayTime.setValueAtTime(beat * 0.75, t);                 // dotted-eighth echo
  d.send.gain.setValueAtTime(0.85, t); d.send.gain.setValueAtTime(0, t + beat * 0.9);
  return t + beat * 4;
}
function reverbThrow(d, t, beat) {
  if (!d.rsend) return t;
  d.rsend.gain.setValueAtTime(0.9, t); d.rsend.gain.linearRampToValueAtTime(0, t + beat * 2);
  return t + beat * 6;
}
function bassKill(d, t, beat, beats = 4) {
  d.low.gain.setValueAtTime(-26, t); d.low.gain.setValueAtTime(0, t + beat * beats);
  return t + beat * beats;
}
function loopRoll(d, t, beat, until, size = 0.5) { d.loopRoll(t, size, until); return until; }
function filterDip(d, t, beat, beats = 4) {
  d.high.gain.setValueAtTime(0, t); d.high.gain.linearRampToValueAtTime(-18, t + beat); d.high.gain.setValueAtTime(-18, t + beat * (beats - 1)); d.high.gain.linearRampToValueAtTime(0, t + beat * beats);
  d.hp.frequency.setValueAtTime(10, t); d.hp.frequency.exponentialRampToValueAtTime(250, t + beat); d.hp.frequency.setValueAtTime(250, t + beat * (beats - 1)); d.hp.frequency.exponentialRampToValueAtTime(10, t + beat * beats);
  return t + beat * beats;
}
function riser(t0, t1, level = 0.12) {
  if (!bus) return t1;
  const { ctx, out, noise } = bus, src = ctx.createBufferSource(), bp = ctx.createBiquadFilter(), g = ctx.createGain();
  src.buffer = noise; src.loop = true; bp.type = 'bandpass'; bp.Q.value = 1.4;
  bp.frequency.setValueAtTime(300, t0); bp.frequency.exponentialRampToValueAtTime(7000, t1);
  g.gain.setValueAtTime(0, t0); g.gain.linearRampToValueAtTime(level, t1 - 0.02); g.gain.setValueAtTime(0, t1);
  src.connect(bp); bp.connect(g); g.connect(out); src.start(t0); src.stop(t1 + 0.05);
  return t1;
}
// build-up into a boundary at tb: riser over 4 bars, high-pass sweep over the last 2, roll on the last beat, slam on the one
function buildAndDrop(d, tb, beat, roll = true) {
  riser(tb - 16 * beat, tb);
  d.hp.frequency.setValueAtTime(10, tb - 8 * beat); d.hp.frequency.exponentialRampToValueAtTime(900, tb - 0.03); d.hp.frequency.setValueAtTime(10, tb);
  if (roll) d.loopRoll(tb - beat, 0.25, tb);
  return tb;
}

// ---------------------------------------------------------------- planning
const fxState = () => (S.fx ||= { auto: true, level: 'normal', planned: new Set(), log: [] });
function add(name, d, t0, t1, pos) {
  const f = fxState(); f.log.push({ name, deck: d.name, t0, t1, pos });
  while (f.log.length > 60) f.log.shift();
}
// automatic FX on the playing deck, decided ~12 s ahead, never overlapping a (planned) transition
export function fxTick(now) {
  const f = fxState(), A = S.current;
  if (!f.auto || !S.started || S.ctx.state !== 'running' || !A?.live || !A.track?.an || S.transition) return;
  const an = A.track.an, rate = A.rate(now), beat = an.beatLen / rate, bar = 4 * an.beatLen, pos = A.pos(now);
  if (pos < (S.currentEntry || 0) + 6) return;                                     // let a fresh song breathe
  const t = S.tentative, blendAt = t ? A.timeAt(t.m.aTime) - (t.m.lead || 0) * beat : Infinity;
  const free = (t0, t1) => t0 > now + 0.25 && t1 < blendAt - 1.5 && !f.log.some(x => x.deck === A.name && x.t1 > t0 - 2 * beat && x.t0 < t1 + 2 * beat);
  const lvl = { subtle: 1, normal: 2, party: 3 }[f.level] || 2;
  const secs = an.sections || [];
  for (let i = 1; i < secs.length; i++) {
    const s = secs[i], prev = secs[i - 1], key = `${A.track.id}:${s.startBar}`;
    if (f.planned.has(key)) continue;
    const tb = A.timeAt(s.start); if (tb < now || tb > now + 12) continue;
    f.planned.add(key);
    if ((s.type === 'drop' || s.type === 'chorus') && prev.type !== 'drop' && prev.type !== 'chorus') {
      if (free(tb - 16 * beat, tb)) { buildAndDrop(A, tb, beat, lvl >= 2); add('build', A, tb - 16 * beat, tb, s.start); }
    } else if ((s.type === 'breakdown' || s.type === 'outro') && (prev.type === 'drop' || prev.type === 'chorus')) {
      if (free(tb - beat, tb + 6 * beat)) { echoThrow(A, tb - beat, beat); reverbThrow(A, tb - beat, beat); add('echo', A, tb - beat, tb + 4 * beat, s.start - an.beatLen); }
    } else if (lvl >= 2) {
      const pick = ['echo', 'bass', 'roll', 'dip'][s.startBar % (lvl >= 3 ? 4 : 2)];
      fire(pick, A, tb, beat, free, s.start);
    }
  }
  if (lvl >= 3) {   // party: something on every 8-bar line inside long sections
    const g = ((an.gridPhase || 0) % 8 + 8) % 8;
    for (let b = g; an.beatOffset + b * bar < an.duration - bar; b += 8) {
      const p = an.beatOffset + b * bar, key = `${A.track.id}:p${b}`;
      if (f.planned.has(key) || secs.some(s => s.startBar === b)) continue;
      const tb = A.timeAt(p); if (tb < now || tb > now + 12) continue;
      f.planned.add(key);
      fire(['roll', 'echo', 'dip', 'bass'][(b / 8) % 4 | 0], A, tb, beat, free, p);
    }
  }
}
// one effect landing on the bar line tb
function fire(name, d, tb, beat, free, pos) {
  const plan = { echo: [tb - beat, tb + 3 * beat], bass: [tb - beat, tb], roll: [tb - beat, tb], dip: [tb - 4 * beat, tb], reverb: [tb - beat, tb + 5 * beat], riser: [tb - 16 * beat, tb], build: [tb - 16 * beat, tb] }[name];
  if (!plan || (free && !free(plan[0], plan[1]))) return false;
  if (name === 'echo') echoThrow(d, plan[0], beat);
  else if (name === 'bass') bassKill(d, plan[0], beat, 1);
  else if (name === 'roll') loopRoll(d, plan[0], beat, tb, 0.5);
  else if (name === 'dip') filterDip(d, plan[0], beat, 4);
  else if (name === 'reverb') reverbThrow(d, plan[0], beat);
  else if (name === 'riser') riser(plan[0], tb);
  else if (name === 'build') buildAndDrop(d, tb, beat, true);
  add(name, d, plan[0], plan[1], pos);
  return true;
}
// manual buttons: land on the next bar that leaves room for the effect
export function fireNow(name) {
  const A = S.current, now = S.ctx?.currentTime;
  if (!S.started || !A?.live) return toast('Press play first');
  if (S.transition && now > S.transition.startAt - 4) return toast('Blending right now: FX waits');
  const an = A.track.an, beat = an.beatLen / A.rate(now), bar = 4 * an.beatLen;
  const need = { build: 4, riser: 4, dip: 1, echo: 0.5, bass: 0.5, roll: 0.5, reverb: 0.5 }[name] * 4 * beat + 0.3;
  let p = an.beatOffset + Math.ceil((A.pos(now) - an.beatOffset) / bar) * bar;
  while (A.timeAt(p) < now + need) p += bar;
  fire(name, A, A.timeAt(p), beat, null, p);
  toast(`${FX_LIST[name].label} on the bar at ${Math.floor(p / 60)}:${String(Math.floor(p % 60)).padStart(2, '0')}`);
}
export const activeFx = now => (S.fx?.log || []).filter(x => now >= x.t0 && now <= x.t1);
export const upcomingFx = now => (S.fx?.log || []).filter(x => x.t0 > now).sort((a, b) => a.t0 - b.t0)[0] || null;
