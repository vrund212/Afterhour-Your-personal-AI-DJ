// Pure audio analysis: no DOM, no Web Audio. Runs inside the analysis Web Worker and under `node --test`.
// Input: a mono Float32Array (22.05 kHz in the app). Output: tempo, beat grid, downbeat, per-bar features,
// groove fingerprints, labelled sections, key, waveform and mix points.
export const ANALYSIS_VERSION = 8;
export const HOP = 256;
const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export function percentile(values, p) {
  if (!values.length) return 0;
  const s = Float64Array.from(values).sort();
  return s[Math.min(s.length - 1, Math.max(0, Math.round(p * (s.length - 1))))];
}
export function rankPct(values) {           // percentile rank (0..1) of each value within the list
  const idx = values.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]), out = new Array(values.length);
  idx.forEach(([, i], r) => { out[i] = values.length > 1 ? r / (values.length - 1) : 1; });
  return out;
}
export function cosine(a, b) {
  let ab = 0, aa = 0, bb = 0;
  for (let i = 0; i < a.length; i++) { ab += a[i] * b[i]; aa += a[i] * a[i]; bb += b[i] * b[i]; }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

export function analyzeSignal(x, sr, opts = {}) {
  const n = x.length, hop = HOP, frames = Math.floor(n / hop), fps = sr / hop, duration = n / sr;
  if (frames < fps * 20) throw Error('track too short to analyze');

  // ---- per-frame band energies (one-pole filters: <150 Hz, 300 Hz-3 kHz, >5 kHz)
  const full = new Float32Array(frames), low = new Float32Array(frames), mid = new Float32Array(frames), high = new Float32Array(frames);
  const k = f => 1 - Math.exp(-2 * Math.PI * f / sr);
  const a150 = k(150), a300 = k(300), a3k = k(3000), a5k = k(5000);
  let l150 = 0, l300 = 0, l3k = 0, l5k = 0, peak = 0;
  const WB = 0.05, wbins = Math.ceil(duration / WB), wave = new Float32Array(wbins), waveLow = new Float32Array(wbins), wcnt = new Float32Array(wbins);
  for (let f = 0, j = 0; f < frames; f++) {
    let ef = 0, el = 0, em = 0, eh = 0;
    for (let i = 0; i < hop; i++, j++) {
      const s = x[j]; if (s > peak) peak = s; else if (-s > peak) peak = -s;
      l150 += a150 * (s - l150); l300 += a300 * (s - l300); l3k += a3k * (s - l3k); l5k += a5k * (s - l5k);
      const m = l3k - l300, h = s - l5k;
      ef += s * s; el += l150 * l150; em += m * m; eh += h * h;
    }
    full[f] = ef / hop; low[f] = el / hop; mid[f] = em / hop; high[f] = eh / hop;
    const wb = Math.min(wbins - 1, Math.floor(f / fps / WB)); wave[wb] += full[f]; waveLow[wb] += low[f]; wcnt[wb]++;
  }
  let wmax = 1e-9;
  for (let i = 0; i < wbins; i++) { wave[i] = Math.sqrt(wave[i] / (wcnt[i] || 1)); waveLow[i] = Math.sqrt(waveLow[i] / (wcnt[i] || 1)); wmax = Math.max(wmax, wave[i]); }
  for (let i = 0; i < wbins; i++) { wave[i] /= wmax; waveLow[i] /= wmax; }

  // ---- onset envelopes (log-energy rise), local mean removed
  const env = new Float32Array(frames), envLow = new Float32Array(frames), envMid = new Float32Array(frames), envHi = new Float32Array(frames);
  const lg = v => Math.log1p(1e3 * v);
  for (let f = 1; f < frames; f++) {
    const df = lg(full[f]) - lg(full[f - 1]), dl = lg(low[f]) - lg(low[f - 1]), dm = lg(mid[f]) - lg(mid[f - 1]);
    envLow[f] = Math.max(0, dl); envMid[f] = Math.max(0, dm); env[f] = Math.max(0, df) + 1.5 * envLow[f];
    envHi[f] = Math.max(0, lg(high[f]) - lg(high[f - 1])) + 0.5 * envMid[f];   // hats, claps, snares, dhol "tik": where the feel lives
  }
  const W = 24, pre = new Float64Array(frames + 1);
  for (let f = 0; f < frames; f++) pre[f + 1] = pre[f] + env[f];
  for (let f = 0; f < frames; f++) { const a = Math.max(0, f - W), b = Math.min(frames, f + W); env[f] = Math.max(0, env[f] - (pre[b] - pre[a]) / (b - a)); }
  const smooth = new Float32Array(frames);
  for (let f = 1; f < frames - 1; f++) smooth[f] = 0.25 * env[f - 1] + 0.5 * env[f] + 0.25 * env[f + 1];
  const at = (arr, p) => { const i = Math.floor(p), fr = p - i; return i + 1 < arr.length && i >= 0 ? arr[i] * (1 - fr) + arr[i + 1] * fr : 0; };

  // ---- 1) coarse tempo: autocorrelation on a central window, harmonics + log-normal prior around 122 BPM
  const s0 = Math.floor(frames * 0.15), s1 = Math.min(frames - 1, s0 + Math.floor(fps * 120));
  const acf = lag => { let s = 0; for (let i = s0; i < s1 - lag - 1; i++) s += env[i] * at(env, i + lag); return s; };
  let best = 0, bestBpm = 120, total = 0, count = 0;
  for (let bpm = 70; bpm <= 180; bpm += 0.5) {
    const lag = 60 * fps / bpm;
    let s = 0; for (let h = 1; h <= 4; h++) s += acf(lag * h) / h;
    s *= Math.exp(-0.5 * (Math.log2(bpm / 122) / 0.7) ** 2);
    total += s; count++;
    if (s > best) { best = s; bestBpm = bpm; }
  }
  const confidence = best / (total / count || 1);

  // ---- 2) octave decision: prefer the catalog / ID3 tagged BPM when it agrees up to a factor of 2
  const metaBpm = opts.metaBpm;
  if (metaBpm) for (const m of [0.5, 2]) if (Math.abs(bestBpm * m - metaBpm) / metaBpm < 0.05) bestBpm *= m;

  // ---- 3) refine tempo and beat phase with a comb over the whole track (coarse, then fine)
  const comb = (bpm, step = 0.5, from = 0, to = null) => {
    const period = 60 * fps / bpm; let bs = -1, bp = 0;
    for (let ph = from; ph < (to ?? period); ph += step) { let s = 0; for (let p = ph; p < frames - 1; p += period) s += at(smooth, p); if (s > bs) { bs = s; bp = ph; } }
    return { s: bs, ph: bp };
  };
  let ref = { bpm: bestBpm, ...comb(bestBpm) };
  for (let b = bestBpm - 0.6; b <= bestBpm + 0.6; b += 0.02) { const r = comb(b); if (r.s > ref.s) ref = { bpm: b, ...r }; }
  for (let b = ref.bpm - 0.02; b <= ref.bpm + 0.02; b += 0.004) { const r = comb(b, 0.1, ref.ph - 1, ref.ph + 1); if (r.s > ref.s) ref = { bpm: b, ...r }; }
  const bpm = ref.bpm, period = 60 * fps / bpm, beatLen = 60 / bpm;

  // ---- 4) downbeat: which of the 4 beat positions carries the strongest kick onsets
  let dbBest = -1, dbM = 0;
  for (let m = 0; m < 4; m++) { let s = 0; for (let p = ref.ph + m * period; p < frames - 1; p += 4 * period) s += at(envLow, p); if (s > dbBest) { dbBest = s; dbM = m; } }
  // onset frame f measures the rise between frame f-1 and f: the hit sits ~ at the start of frame f (minus a
  // small smoothing lag), so report the frame start time.
  const beatOffset = Math.max(0, (ref.ph + dbM * period) / fps - LATENCY);

  // ---- 5) loudness + energy
  let ms = 0, ml = 0; for (let f = 0; f < frames; f++) { ms += full[f]; ml += low[f]; }
  const rms = Math.sqrt(ms / frames), db = 20 * Math.log10(rms + 1e-9);
  let flux = 0; for (let f = 0; f < frames; f++) flux += env[f]; flux /= frames;
  const loud = clamp((db + 20) / 12, 0, 1);
  const energy = clamp(0.35 * loud + 0.4 * clamp((bpm - 75) / 65, 0, 1) + 0.25 * clamp(flux * 40, 0, 1), 0, 1);

  // ---- 6) per-bar features
  const bar = 4 * beatLen, nb = Math.floor((duration - beatOffset) / bar);
  const raw = [];
  for (let b = 0; b < nb; b++) {
    const t = beatOffset + b * bar, f0 = Math.floor(t * fps), f1 = Math.min(frames, Math.floor((t + bar) * fps));
    let sf = 0, sl = 0, sm = 0, sh = 0, so = 0, sdm = 0; const cnt = Math.max(1, f1 - f0);
    for (let f = f0; f < f1; f++) { sf += full[f]; sl += low[f]; sm += mid[f]; sh += high[f]; so += env[f]; sdm += envMid[f]; }
    const kick = new Array(16).fill(0), step = bar / 16;
    for (let s = 0; s < 16; s++) {
      const g0 = Math.floor((t + s * step - 0.02) * fps), g1 = Math.ceil((t + (s + 0.5) * step) * fps);
      let mx = 0; for (let f = Math.max(0, g0); f < Math.min(frames, g1); f++) mx = Math.max(mx, envLow[f]); kick[s] = mx;
    }
    const km = Math.max(...kick); if (km > 0) for (let s = 0; s < 16; s++) kick[s] = +(kick[s] / km).toFixed(2);
    raw.push({ t, rms: Math.sqrt(sf / cnt), bass: Math.sqrt(sl / cnt), mid: Math.sqrt(sm / cnt), high: Math.sqrt(sh / cnt), onsets: so / cnt, midFlux: sdm / cnt, kick });
  }
  const p95 = key => percentile(raw.map(r => r[key]), 0.95) || 1e-9;
  const nr = p95('rms'), nbass = p95('bass'), nmid = p95('mid'), nhigh = p95('high'), non = p95('onsets');
  const medMidFlux = percentile(raw.map(r => r.midFlux), 0.5) || 1e-9;
  const vocalRaw = raw.map(r => (r.mid / nmid) * (1 - clamp(r.midFlux / (medMidFlux * 2.5), 0, 1)));
  // contrast-normalised: the song's least vocal-like bars -> 0, most -> 1 (pads/synths make the raw proxy high everywhere)
  const v25 = percentile(vocalRaw, 0.25), v95 = percentile(vocalRaw, 0.95), nvoc = Math.max(1e-9, v95 - v25);
  const bars = raw.map((r, i) => ({
    t: +r.t.toFixed(3), rms: clamp(r.rms / nr, 0, 1), bass: clamp(r.bass / nbass, 0, 1), mid: clamp(r.mid / nmid, 0, 1),
    high: clamp(r.high / nhigh, 0, 1), onsets: clamp(r.onsets / non, 0, 1), vocal: clamp((vocalRaw[i] - v25) / nvoc, 0, 1), kick: r.kick,
  }));
  const rp = rankPct(bars.map(b => b.rms)); bars.forEach((b, i) => { b.loudPct = rp[i]; });
  const vs = bars.map((b, i) => (bars[Math.max(0, i - 1)].vocal + b.vocal + bars[Math.min(bars.length - 1, i + 1)].vocal) / 3);
  bars.forEach((b, i) => { b.vocal = vs[i]; });   // the per-bar proxy is noisy: 3-bar average
  for (const b of bars) for (const key of ['rms', 'bass', 'mid', 'high', 'onsets', 'vocal', 'loudPct']) b[key] = +b[key].toFixed(3);

  // ---- 7) mix-in (first non-silent bar) and the legacy 32-beat phrase list
  const med = percentile(raw.map(r => r.rms * r.rms), 0.5);
  const firstLoud = Math.max(0, raw.findIndex(r => r.rms * r.rms > med * 0.08));
  const mixIn = beatOffset + firstLoud * bar;
  const mixOutFallback = beatOffset + Math.floor((Math.max(mixIn, duration - 16 * beatLen - 1) - beatOffset) / bar) * bar;

  const seg = detectSections(bars, { beatOffset, bar, duration, firstLoud });
  const phrases = [];
  for (let b = seg.gridPhase; b < nb; b += 8) { const p = beatOffset + b * bar; if (p >= mixIn + 30 && p + 32 * beatLen <= duration - 0.5) phrases.push(p); }

  const key = detectKey(x, sr);
  const onsetTimes = pickOnsets(smooth, fps);
  const level = loudness(raw, peak);
  const feel = grooveFeel(envHi, ref.ph, period, at);
  const drift = gridDrift(smooth, ref.ph, period, fps, at);
  if (drift.driftMs > 40) feel.feel = 'mixed';   // the grid wanders: the off-beat reading is not reliable
  return {
    version: ANALYSIS_VERSION, bpm, beatLen, beatOffset, duration, confidence, energy, loud, lowShare: ml / (ms || 1),
    ...level, ...feel, ...drift,
    wave, waveLow, waveBin: WB, mixIn, phrases, mixOutFallback, bars, ...seg, key: key.camelot, keyName: key.name, keyConf: key.conf, onsetTimes,
  };
}
export const LATENCY = -0.0025;  // tuned on synthetic click tracks (tests/analysis.test.mjs)

// ---- loudness: how loud the song's main (loud half) bars are, and the trim that levels it with other songs.
// Modern EDM / Punjabi masters are much louder than older recordings; DJs set gain before touching faders.
// A quiet song is raised at most until its peaks sit 2 dB over full scale (the master limiter catches that).
export const TARGET_DB = -11;
export function loudness(raw, peak = 1) {
  const ms = raw.map(r => r.rms * r.rms).sort((a, b) => b - a), top = ms.slice(0, Math.max(1, Math.ceil(ms.length / 2)));
  const loudDb = 10 * Math.log10(top.reduce((s, v) => s + v, 0) / top.length + 1e-12), peakDb = 20 * Math.log10(peak + 1e-9);
  return { loudDb: +loudDb.toFixed(2), peakDb: +peakDb.toFixed(2), gainDb: +clamp(TARGET_DB - loudDb, -8, Math.max(0, Math.min(6, 2 - peakDb))).toFixed(2) };
}

// ---- groove feel: straight (8ths / 16ths) or swung / triplet (6/8, garba, shuffle). Two grooves with different
// feels clash in an overlap even at the same BPM, so long blends between them are avoided.
export function grooveFeel(env, ph, period, at) {
  let str = 0, tri = 0;
  const pk = p => Math.max(at(env, p - 1), at(env, p), at(env, p + 1));
  for (let p = ph; p + period < env.length - 2; p += period) {
    str += (pk(p + period * 0.25) + pk(p + period * 0.5) + pk(p + period * 0.75)) / 3;
    tri += (pk(p + period / 3) + pk(p + period * 2 / 3)) / 2;
  }
  const swing = str + tri > 0 ? tri / (str + tri) : 0.5;
  return { swing: +swing.toFixed(3), feel: swing >= 0.6 ? 'swung' : swing <= 0.45 ? 'straight' : 'mixed' };
}

// ---- tempo drift: live-played songs (older film songs, qawwali, folk) wander off a fixed grid. For every
// 4-bar window, find where the beats really fall relative to the grid; driftMs = how far they stray.
export function gridDrift(smooth, ph, period, fps, at) {
  const win = 16 * period, maxShift = Math.round(0.09 * fps), dev = [], weight = [];
  for (let w0 = ph; w0 + win < smooth.length - maxShift - 1; w0 += win) {
    let best = -1, bestD = 0;
    for (let d = -maxShift; d <= maxShift; d += 0.5) {
      let s = 0; for (let p = w0 + d; p < w0 + win + d; p += period) if (p >= 0) s += at(smooth, p);
      if (s > best) { best = s; bestD = d; }
    }
    dev.push(bestD / fps * 1000); weight.push(best);
  }
  if (!dev.length) return { gridDev: [], driftMs: 0 };
  const strong = percentile(weight, 0.5) * 0.3, used = dev.filter((_, i) => weight[i] > strong);
  const med = percentile(used, 0.5);
  return { gridDev: dev.map(v => Math.round(v - med)), driftMs: driftFromDev(used) };
}
// Real drift is gradual (a live band slowly pushing or dragging). A sudden jump of >= 45 ms between neighbouring
// windows is the grid search slipping onto the hats / off-beat, not the song moving: those steps are ignored.
export function driftFromDev(dev) {
  let path = 0, lo = 0, hi = 0;
  for (let i = 1; i < dev.length; i++) {
    const step = dev[i] - dev[i - 1];
    if (Math.abs(step) < 45) { path += step; lo = Math.min(lo, path); hi = Math.max(hi, path); }
  }
  return Math.round((hi - lo) / 2);
}

// ---- sections: novelty at 8-bar boundaries, labelled by rules
export function detectSections(bars, { beatOffset, bar, duration, firstLoud = 0 }) {
  const nb = bars.length, vec = b => [b.rms, b.bass, b.mid, b.high, b.onsets, b.vocal];
  const meanVec = (i0, i1) => { const v = [0, 0, 0, 0, 0, 0]; for (let i = i0; i < i1; i++) vec(bars[i]).forEach((x, j) => { v[j] += x; }); return v.map(x => x / Math.max(1, i1 - i0)); };
  const nov = new Array(nb + 1).fill(0);
  // novelty uses the solid features only (the vocal proxy is too noisy to place boundaries)
  for (let k = 4; k <= nb - 4; k++) { const a = meanVec(Math.max(0, k - 8), k), b = meanVec(k, Math.min(nb, k + 8)); nov[k] = Math.sqrt(a.slice(0, 5).reduce((s, x, j) => s + (x - b[j]) ** 2, 0)); }
  // phrase phase: the 8-bar grid offset whose lines carry the most novelty (handles pickups / odd intros)
  let gridPhase = 0, bestSum = -1;
  for (let p = 0; p < 8; p++) { let s = 0; for (let k = p; k <= nb; k += 8) s += nov[k] || 0; if (s > bestSum) { bestSum = s; gridPhase = p; } }
  const lines = []; for (let k = gridPhase; k < nb; k += 8) if (k > 0) lines.push(k);
  const lineNov = lines.map(k => nov[k]), maxNov = Math.max(0, ...lineNov);
  const fallback = maxNov < 0.12;
  const thr = percentile(lineNov, 0.7);
  let starts = [0, ...(fallback ? lines : lines.filter(k => nov[k] >= thr && nov[k] >= 0.08))];
  starts = [...new Set(starts)].sort((a, b) => a - b).filter(k => k < nb);
  if (nb === 0) return { sections: [], gridPhase, fallback: true, firstMainEnd: 0, outroStart: duration };

  const rmsVals = bars.map(b => b.rms), medRms = percentile(rmsVals, 0.5), p70 = percentile(rmsVals, 0.7);
  const slope = (i0, i1, key) => { const m = i1 - i0; if (m < 2) return 0; let sx = 0, sy = 0, sxy = 0, sxx = 0; for (let i = i0; i < i1; i++) { const xx = i - i0, y = bars[i][key]; sx += xx; sy += y; sxy += xx * y; sxx += xx * xx; } return (m * sxy - sx * sy) / (m * sxx - sx * sx || 1) * (m - 1); };
  const sections = starts.map((s, i) => {
    const e = i + 1 < starts.length ? starts[i + 1] : nb, mv = meanVec(s, e);
    const groove = new Array(16).fill(0); for (let b = s; b < e; b++) bars[b].kick.forEach((v, j) => { groove[j] += v / (e - s); });
    let lp = 0; for (let b = s; b < e; b++) lp += bars[b].loudPct; lp /= Math.max(1, e - s);
    return {
      startBar: s, endBar: e, start: +(beatOffset + s * bar).toFixed(3), end: +(e >= nb ? duration : beatOffset + e * bar).toFixed(3),
      rms: mv[0], bass: mv[1], mid: mv[2], high: mv[3], onsets: mv[4], vocal: mv[5], loudPct: lp,
      rise: slope(s, e, 'rms'), highRise: slope(s, e, 'high'), groove: groove.map(v => +v.toFixed(3)), type: 'verse', drums: false,
    };
  });
  let seenPeak = false;
  sections.forEach((s, i) => {
    const prev = sections[i - 1], last = i === sections.length - 1, len = s.endBar - s.startBar;
    const high = s.loudPct >= 0.5 && s.rms >= medRms;
    s.drums = s.bass >= 0.5 && s.onsets >= 0.45 && s.mid < 0.75 && s.vocal < 0.35;
    if (i === 0 && s.loudPct < 0.5) s.type = 'intro';
    else if (last && s.loudPct < 0.45 && sections.length > 2) s.type = 'outro';
    else if (!fallback && high && prev && s.bass >= 0.7 && prev.loudPct < 0.4 && (prev.bass < 0.55 || prev.bass < s.bass - 0.25)) s.type = 'drop';
    else if (!fallback && s.rise > 0.08 && s.bass < 0.55 && s.highRise > -0.05 && len <= 16) s.type = 'build';
    else if (s.bass < 0.55 && s.loudPct < 0.3 && seenPeak) s.type = 'breakdown';
    else if (high && s.loudPct >= 0.55) s.type = 'chorus';
    if (s.type === 'drop' || s.type === 'chorus') seenPeak = true;
    for (const key of ['rms', 'bass', 'mid', 'high', 'onsets', 'vocal', 'loudPct', 'rise', 'highRise']) s[key] = +s[key].toFixed(3);
  });
  // a build only counts when something louder follows it
  sections.forEach((s, i) => { if (s.type === 'build' && !(sections[i + 1] && sections[i + 1].rms > s.rms + 0.05)) s.type = 'verse'; });
  const firstMain = sections.find(s => s.type === 'drop' || s.type === 'chorus');
  const mixIn = beatOffset + firstLoud * bar;
  let firstMainEnd = firstMain ? firstMain.end : null;
  if (firstMainEnd == null || firstMainEnd > duration * 0.6) {   // no early main part (flat deep house, late chorus): use a phrase ~30% in
    const goal = Math.max(mixIn + 30, duration * 0.25);
    firstMainEnd = (sections.find(s => s.start >= goal) || sections[sections.length - 1]).start;
  }
  const lastS = sections[sections.length - 1];
  const outroStart = lastS.type === 'outro' && sections.length > 1 ? lastS.start : (() => {
    // last 4-bar line that still leaves 16 beats of song
    let b = gridPhase; while (beatOffset + (b + 4) * bar + 16 * bar / 4 <= duration - 0.5) b += 4;
    return +(beatOffset + b * bar).toFixed(3);
  })();
  return { sections, gridPhase, fallback, firstMainEnd: Math.min(firstMainEnd, outroStart), outroStart, vocalSource: 'proxy' };
}

// ---- onset peaks (used to snap lyric word starts)
function pickOnsets(smooth, fps) {
  const out = [], thr = percentile(Array.from(smooth.filter((_, i) => i % 4 === 0)), 0.85);
  let last = -1;
  for (let f = 2; f < smooth.length - 2; f++) {
    if (smooth[f] > thr && smooth[f] >= smooth[f - 1] && smooth[f] > smooth[f + 1] && f - last > fps * 0.09) { out.push(+(f / fps).toFixed(3)); last = f; }
  }
  return out;
}

// ---- key: chroma from FFT frames + Krumhansl-Kessler profiles -> Camelot code
const MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const CAM_MAJ = [8, 3, 10, 5, 12, 7, 2, 9, 4, 11, 6, 1];
export const camelotOf = (pc, minor) => minor ? `${CAM_MAJ[(pc + 3) % 12]}A` : `${CAM_MAJ[pc]}B`;
function pearson(a, b) {
  const ma = a.reduce((s, v) => s + v, 0) / 12, mb = b.reduce((s, v) => s + v, 0) / 12;
  let num = 0, da = 0, db = 0; for (let i = 0; i < 12; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return da && db ? num / Math.sqrt(da * db) : 0;
}
export function detectKey(x, sr) {
  const N = 4096, re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N), chroma = new Array(12).fill(0);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1));
  const binPc = new Int8Array(N / 2).fill(-1);
  for (let b = 1; b < N / 2; b++) { const f = b * sr / N; if (f >= 60 && f <= 2000) binPc[b] = ((Math.round(12 * Math.log2(f / 440) + 69) % 12) + 12) % 12; }
  const step = Math.max(N, Math.floor(x.length / 900));
  for (let s = 0; s + N <= x.length; s += step) {
    for (let i = 0; i < N; i++) { re[i] = x[s + i] * win[i]; im[i] = 0; }
    fft(re, im);
    const frame = new Array(12).fill(0);
    for (let b = 1; b < N / 2; b++) if (binPc[b] >= 0) frame[binPc[b]] += Math.log1p(10 * Math.hypot(re[b], im[b]));
    const mx = Math.max(...frame); if (mx > 0) for (let p = 0; p < 12; p++) chroma[p] += frame[p] / mx;
  }
  let bestR = -2, second = -2, bk = 0, bm = false;
  for (let pc = 0; pc < 12; pc++) for (const minor of [false, true]) {
    const prof = minor ? MIN : MAJ, rot = chroma.map((_, i) => prof[(i - pc + 12) % 12]), r = pearson(chroma, rot);
    if (r > bestR) { second = bestR; bestR = r; bk = pc; bm = minor; } else if (r > second) second = r;
  }
  return { camelot: camelotOf(bk, bm), name: `${NAMES[bk]} ${bm ? 'minor' : 'major'}`, conf: +Math.max(0, bestR).toFixed(3), margin: +(bestR - second).toFixed(3) };
}
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) { let bit = n >> 1; for (; j & bit; bit >>= 1) j ^= bit; j ^= bit; if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; } }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = -2 * Math.PI / len, wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let j = 0; j < len / 2; j++) {
        const a = i + j, b = a + len / 2, tr = re[b] * cr - im[b] * ci, ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
        const t = cr * wr - ci * wi; ci = cr * wi + ci * wr; cr = t;
      }
    }
  }
}

// ---- serialisation for the /api/analysis cache
export function toJSON(an) {
  return { ...an, wave: Array.from(an.wave, v => +v.toFixed(3)), waveLow: Array.from(an.waveLow, v => +v.toFixed(3)) };
}
export function fromJSON(o) {
  return { ...o, ...(o.gridDev ? { driftMs: driftFromDev(o.gridDev) } : {}), wave: Float32Array.from(o.wave), waveLow: Float32Array.from(o.waveLow) };
}
