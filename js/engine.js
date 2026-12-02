// Audio engine: two decks. Chain per deck:
//   source -> main gain -> trim (loudness levelling) -> bass EQ -> mid EQ -> treble EQ -> high-pass -> fader -> out
//   fader -> echo send -> delay (+ feedback 0.45) -> low-pass 3 kHz -> out   (tail rings after the fader closes)
//   loop-roll source -> bass EQ (the main source keeps its position, muted)
import { posAt, rateAt, timeAt, beatPos, bStart } from './timing.js';
import { applyRecipe, compileRecipe, recipeFor } from './recipes.js';

export class Deck {
  constructor(ctx, out, name) {
    this.ctx = ctx; this.name = name;
    const c = ctx;
    this.main = c.createGain(); this.trim = c.createGain();
    this.low = c.createBiquadFilter(); this.low.type = 'lowshelf'; this.low.frequency.value = 220;
    this.mid = c.createBiquadFilter(); this.mid.type = 'peaking'; this.mid.frequency.value = 1200; this.mid.Q.value = 0.8;
    this.high = c.createBiquadFilter(); this.high.type = 'highshelf'; this.high.frequency.value = 3500;
    this.hp = c.createBiquadFilter(); this.hp.type = 'highpass'; this.hp.frequency.value = 10; this.hp.Q.value = 0.7;
    this.fader = c.createGain();
    this.meter = c.createAnalyser(); this.meter.fftSize = 512;
    this.send = c.createGain(); this.send.gain.value = 0;
    this.delay = c.createDelay(4); this.delay.delayTime.value = 0.5;
    this.fb = c.createGain(); this.fb.gain.value = 0.45;
    this.echoLp = c.createBiquadFilter(); this.echoLp.type = 'lowpass'; this.echoLp.frequency.value = 3000;
    this.main.connect(this.trim); this.trim.connect(this.low); this.low.connect(this.mid); this.mid.connect(this.high); this.high.connect(this.hp); this.hp.connect(this.fader);
    this.fader.connect(out); this.fader.connect(this.meter);
    this.fader.connect(this.send); this.send.connect(this.delay); this.delay.connect(this.fb); this.fb.connect(this.delay); this.delay.connect(this.echoLp); this.echoLp.connect(out);
    this.track = null; this.src = null; this.loopSrc = null; this.anchor = null; this.onEnded = null;
  }
  param(name) { return { fader: this.fader.gain, bass: this.low.gain, mid: this.mid.gain, high: this.high.gain, hp: this.hp.frequency, echoSend: this.send.gain }[name]; }
  neutral(name, deckKey) { return name === 'fader' ? (deckKey === 'B' ? 0 : 1) : name === 'hp' ? 10 : 0; }
  // optional reverb send (post-fader) into a shared reverb bus
  attachReverb(input) { this.rsend = this.ctx.createGain(); this.rsend.gain.value = 0; this.fader.connect(this.rsend); this.rsend.connect(input); }
  reset(t = this.ctx.currentTime, fader = 1) {
    for (const [p, v] of [[this.low.gain, 0], [this.mid.gain, 0], [this.high.gain, 0], [this.hp.frequency, 10], [this.fader.gain, fader], [this.send.gain, 0], [this.main.gain, 1], ...(this.rsend ? [[this.rsend.gain, 0]] : [])]) {
      p.cancelScheduledValues(t); p.setValueAtTime(v, t);
    }
    this.stopLoop();
  }
  setEcho(sec) { this.delay.delayTime.setValueAtTime(Math.min(3.9, Math.max(0.05, sec)), this.ctx.currentTime); }
  load(track) {
    this.stop(); this.track = track; this.anchor = null;
    const g = Math.pow(10, (track?.an?.gainDb || 0) / 20), t = this.ctx.currentTime;
    this.trim.gain.cancelScheduledValues(t); this.trim.gain.setValueAtTime(g, t);
  }
  start(when, offset, rate) {
    this.stop();
    const s = this.ctx.createBufferSource();
    s.buffer = this.track.buffer; s.playbackRate.value = rate; s.connect(this.main);
    s.start(when, Math.max(0, offset));
    s.onended = () => { if (this.src === s) { this.src = null; this.onEnded?.(this); } };
    this.src = s;
    this.anchor = { t: when, pos: offset, r0: rate, r1: rate, dur: 0 };
  }
  stop() {
    if (this.src) { const s = this.src; this.src = null; s.onended = null; try { s.stop(); } catch { } }
    this.stopLoop();
  }
  // loop roll: repeat `beats` of the song from the beat at context time t until `until`
  loopRoll(t, beats, until) {
    if (!this.track?.buffer || !this.anchor) return;
    const an = this.track.an, p = this.pos(t), len = beats * an.beatLen, s = this.ctx.createBufferSource();
    s.buffer = this.track.buffer; s.loop = true; s.loopStart = p; s.loopEnd = Math.min(this.track.buffer.duration, p + len);
    s.playbackRate.value = this.rate(t); s.connect(this.trim);
    s.start(t, p); s.stop(Math.max(t + len, until));
    this.main.gain.setValueAtTime(0, t); this.main.gain.setValueAtTime(1, Math.max(t + len, until));
    this.stopLoop(); this.loopSrc = s;
  }
  stopLoop() { if (this.loopSrc) { try { this.loopSrc.stop(); } catch { } this.loopSrc = null; } }
  get live() { return !!this.src && this.anchor && this.ctx.currentTime >= this.anchor.t; }
  pos(t = this.ctx.currentTime) { return this.anchor ? posAt(this.anchor, t) : (this.track?.an?.mixIn ?? 0); }
  rate(t = this.ctx.currentTime) { return this.anchor ? rateAt(this.anchor, t) : 1; }
  timeAt(p) { return timeAt(this.anchor, p); }
  audioTimeOfBeat(k) { return this.timeAt(beatPos(this.track.an, k)); }
  setRate(target, dur) {
    if (!this.src) return;
    const now = this.ctx.currentTime, p = this.pos(now), r = this.rate(now), pr = this.src.playbackRate;
    pr.cancelScheduledValues(now); pr.setValueAtTime(r, now);
    if (dur > 0) pr.linearRampToValueAtTime(target, now + dur); else pr.setValueAtTime(target, now);
    this.anchor = { t: now, pos: p, r0: r, r1: target, dur: Math.max(0, dur) };
  }
  effBpm(t) { return this.track?.an ? this.track.an.bpm * this.rate(t) : null; }
  level() { const b = new Float32Array(this.meter.fftSize); this.meter.getFloatTimeDomainData(b); let s = 0; for (const x of b) s += x * x; return Math.sqrt(s / b.length); }
}

// Schedule moment m: A (playing) hands over to B (loaded) on the Web Audio clock. Returns the transition record.
export function scheduleMoment(A, B, m, now = A.ctx.currentTime) {
  const ta = A.track.an, tb = B.track.an;
  if (A.anchor.dur > 0 && now < A.anchor.t + A.anchor.dur) A.setRate(A.rate(now), 0);   // freeze any tempo ride
  const rA = A.rate(now), effA = ta.bpm * rA;
  const T = A.timeAt(m.aTime);
  const r = m.synced ? effA / (tb.bpm * (m.mult || 1)) : 1;
  const recipe = recipeFor(m);
  const { startAt, startOffset } = bStart({ T, leadInBeats: recipe.leadInBeats, effA, r, bOffset: m.bOffset });
  if (startAt < now + 0.03) return null;
  const end = Math.max(T + recipe.endBeat * 60 / effA, startAt + 0.3);
  A.reset(now, 1); B.reset(now, 0);
  A.setEcho(recipe.echoBeats * 60 / effA); B.setEcho(60 / effA);
  B.start(startAt, startOffset, r);
  const events = compileRecipe(recipe, T, effA);
  applyRecipe(events, { A, B }, now, end);
  return { m, T, startAt, startOffset, end, effA, rateA: rA, rateB: r, from: A, to: B, recipe, events, maxDrift: 0, mid: T };
}
