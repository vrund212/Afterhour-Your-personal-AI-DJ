// Transition lab: replay one transition between two chosen songs and see its automation + beat drift.
import { S, $, fmt, esc, toast, clamp } from './state.js';
import { Deck, scheduleMoment } from './engine.js';
import { setLanguages } from './words.js';
import { analyze, sha1Hex } from './analysis.js';
import { findMoments } from './moments.js';
import { MOVES } from './recipes.js';
import { fetchBytes, fetchLyrics, applyTiming, checkTranscript, loadLibrary, localCandidate, toCandidate, jamendoCandidate, fileCandidate, audius, jamendo, usable } from './crate.js';
import { phaseMs } from './brain.js';
import { SEC_COLORS } from './ui.js';

const L = { A: null, B: null, ctx: null, decks: {}, moments: [], tr: null, maxDrift: 0 };
for (const [k, v] of Object.entries(MOVES)) $('#moveFilter').insertAdjacentHTML('beforeend', `<option value="${k}">${v.icon} ${v.label}</option>`);

function audioCtx() {
  if (L.ctx) return L.ctx;
  const ctx = L.ctx = S.ctx = new AudioContext({ latencyHint: 'playback' }), out = ctx.createGain(), lim = ctx.createDynamicsCompressor();
  lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;   // same limiter as the main mix
  out.connect(lim); lim.connect(ctx.destination);
  L.decks.A = new Deck(ctx, out, 'A'); L.decks.B = new Deck(ctx, out, 'B');
  requestAnimationFrame(draw);
  return ctx;
}

async function loadSong(side, c) {
  const el = $(`#pick${side}`), info = el.querySelector('.song');
  info.textContent = `Loading "${c.title}"…`;
  try {
    const ctx = audioCtx();
    const bytes = await fetchBytes(c);
    if (c.source === 'file') c.cacheKey = `fi-${await sha1Hex(bytes)}`;
    const [{ an }, ly] = await Promise.all([analyze(bytes, { metaBpm: c.metaBpm }, c.cacheKey), fetchLyrics(c)]);
    c.an = an; c.lyrics = ly; applyTiming(c);
    if (S.config.whisper && c.source !== 'file') await checkTranscript(c);
    c.buffer = await ctx.decodeAudioData(bytes.slice(0));
    L[side] = c; L.decks[side].load(c);
    info.innerHTML = `<b>${esc(c.title)}</b> · ${esc(c.artist)}<small>${an.bpm.toFixed(2)} BPM · key ${c.key || an.key}${c.key ? '' : '*'} · ${fmt(an.duration)} · grid conf ${an.confidence.toFixed(1)} · ${an.feel || '?'} feel · drift ${an.driftMs ?? '?'} ms · trim ${an.gainDb != null ? (an.gainDb > 0 ? '+' : '') + an.gainDb + ' dB' : '?'} · first main part ends ${fmt(an.firstMainEnd)} · outro ${fmt(an.outroStart)}${c.timed ? ` · ${c.timed.words.length} timed words (L${c.timed.level})` : ' · no timed lyrics'}</small><small>${an.sections.map(s => `${s.type}${s.drums ? '(drums)' : ''} ${fmt(s.start)}`).join(' · ')}</small>`;
    drawStrip(el.querySelector('.labsec'), an);
  } catch (e) { info.textContent = `Failed: ${e.message}`; }
}

function picker(side) {
  const el = $(`#pick${side}`), [q, file] = [el.querySelector('input'), el.querySelector('input[type=file]')];
  const search = async () => {
    const term = q.value.trim().toLowerCase(); if (!term) return;
    const res = el.querySelector('.results'); res.innerHTML = '<div>Searching…</div>';
    const lib = (await loadLibrary()).filter(t => `${t.title} ${t.artist} ${t.folder}`.toLowerCase().includes(term)).map(localCandidate);
    const [au, ja] = await Promise.all([audius(`tracks/search?query=${encodeURIComponent(term)}&limit=15`).catch(() => []), jamendo(term, 10).catch(() => [])]);
    const list = [...lib, ...ja.map(jamendoCandidate), ...au.filter(usable).map(toCandidate)];
    res.innerHTML = list.map((c, i) => `<div data-i="${i}"><span>${esc(c.title)} · ${esc(c.artist)}</span><span>${c.source}</span></div>`).join('') || '<div>Nothing found</div>';
    res.querySelectorAll('[data-i]').forEach(d => d.onclick = () => loadSong(side, list[+d.dataset.i]));
  };
  el.querySelector('.go').onclick = search; q.onkeydown = e => { if (e.key === 'Enter') search(); };
  el.querySelector('.file').onclick = () => file.click();
  file.onchange = () => { if (file.files[0]) loadSong(side, fileCandidate(file.files[0])); file.value = ''; };
}
picker('A'); picker('B');

$('#find').onclick = () => {
  if (!L.A || !L.B) return toast('Load song A and song B first');
  const an = L.A.an, right = $('#rightOnly').checked, f = $('#moveFilter').value;
  const ctx = { effA: an.bpm, target: right ? an.firstMainEnd : 0, earliest: right ? an.firstMainEnd : 12, latest: right ? an.outroStart : an.duration - 4, manual: !right, minStartPos: 0.5, peak: $('#peak').checked, energyMatch: 0.5, idf: () => 2, allow: f ? new Set([f]) : null };
  L.moments = findMoments(L.A, L.B, ctx).sort((a, b) => a.aTime - b.aTime || b.score - a.score);
  $('#moments').innerHTML = L.moments.map((m, i) => `<tr data-i="${i}"><td>${MOVES[m.type].icon} ${MOVES[m.type].label}</td><td>${fmt(m.aTime)}<br><small>${esc(m.pointLabel || '')}</small></td><td>${fmt(m.bOffset)}</td><td>${m.score.toFixed(1)}</td><td class="reason">${esc(m.reason)}</td><td><button class="act" data-play="${i}">▶ Play</button></td></tr>`).join('')
    || '<tr><td colspan="6" class="muted-note">No legal moment. Try unticking "Only right points" or another move.</td></tr>';
  $('#moments').querySelectorAll('[data-play]').forEach(b => b.onclick = () => play(L.moments[+b.dataset.play], b.closest('tr')));
};

function stop() { L.decks.A?.stop(); L.decks.B?.stop(); L.decks.A?.reset(); L.decks.B?.reset(undefined, 0); L.tr = null; }
$('#stop').onclick = stop;
async function play(m, row) {
  stop();
  const ctx = audioCtx(); await ctx.resume();
  document.querySelectorAll('#moments tr').forEach(r => r.classList.toggle('sel', r === row));
  const A = L.decks.A, B = L.decks.B; A.load(L.A); B.load(L.B);
  const lead = m.lead * L.A.an.beatLen, from = Math.max(0, m.aTime - lead - 10), now = ctx.currentTime;
  A.reset(now, 1); A.start(now + 0.1, from, 1);
  L.tr = scheduleMoment(A, B, m, now + 0.05);
  if (!L.tr) return toast('Could not schedule this moment');
  L.tr.c = L.B; L.maxDrift = 0;
  $('#stepInfo').textContent = `${MOVES[m.type].label} · switch at A ${fmt(m.aTime)} · B from ${fmt(L.tr.startOffset)} at ${(L.tr.rateB * 100 - 100).toFixed(2)}% pitch`;
}

// ---------------------------------------------------------------- drawing
function fit(cv) { const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1, w = Math.round(r.width * dpr), h = Math.round(r.height * dpr); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); return [g, r.width, r.height]; }
function drawStrip(cv, an, pos) {
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h); const X = t => t / an.duration * w;
  for (const s of an.sections) { g.fillStyle = SEC_COLORS[s.type]; g.fillRect(X(s.start), 8, X(s.end) - X(s.start) - 1, h - 8); g.fillStyle = '#ffffffaa'; g.font = '8px DM Mono, monospace'; if (X(s.end) - X(s.start) > 30) g.fillText(s.type, X(s.start) + 2, 7); }
  g.fillStyle = '#0d0d12aa'; g.fillRect(0, 8, X(an.firstMainEnd), h - 8);
  if (pos != null) { g.fillStyle = '#fff'; g.fillRect(X(pos) - 1, 0, 2, h); }
}
function drawWave(cv, d, now, color) {
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h); const an = d?.track?.an; if (!an) return;
  const pos = d.pos(now), span = 12, t0 = pos - 4, X = t => (t - t0) / span * w;
  for (let k = Math.ceil((t0 - an.beatOffset) / an.beatLen); an.beatOffset + k * an.beatLen < t0 + span; k++) { g.fillStyle = k % 4 === 0 ? '#ffffff40' : '#ffffff14'; g.fillRect(X(an.beatOffset + k * an.beatLen), 0, 1, h); }
  for (let x = 0; x < w; x += 2) { const i = Math.floor((t0 + x / w * span) / an.waveBin); if (i < 0 || i >= an.wave.length) continue; const a = an.wave[i] * h * 0.45; g.fillStyle = color; g.globalAlpha = d.live ? d.fader.gain.value * 0.8 + 0.2 : 0.3; g.fillRect(x, h / 2 - a, 1.5, a * 2); }
  g.globalAlpha = 1; g.fillStyle = '#fff'; g.fillRect(X(pos) - 1, 0, 2, h);
}
const LANES = [['A', 'fader', 0, 1], ['A', 'bass', -26, 0], ['A', 'high', -12, 0], ['A', 'hp', 10, 2000, true], ['A', 'echoSend', 0, 1], ['A', 'loop', 0, 1], ['B', 'fader', 0, 1], ['B', 'bass', -26, 0], ['B', 'mid', -8, 0], ['B', 'hp', 10, 2000, true]];
function drawSteps(now) {
  const [g, w, h] = fit($('#steps')); g.clearRect(0, 0, w, h);
  const tr = L.tr; if (!tr) { g.fillStyle = '#55545e'; g.font = '10px DM Mono, monospace'; g.fillText('Play a moment to see its automation', 10, 20); return; }
  const beat = 60 / tr.effA, b0 = -Math.max(16, tr.recipe.leadInBeats) - 4, b1 = Math.max(tr.recipe.endBeat, 4) + 4, X = b => 90 + (b - b0) / (b1 - b0) * (w - 100), lh = (h - 16) / LANES.length;
  g.font = '9px DM Mono, monospace';
  for (let b = Math.ceil(b0); b <= b1; b++) { g.fillStyle = b === 0 ? '#ffcf5c' : b % 4 === 0 ? '#ffffff30' : '#ffffff0c'; g.fillRect(X(b), 0, 1, h - 12); if (b % 4 === 0) { g.fillStyle = '#77768a'; g.fillText(b, X(b) - 4, h - 2); } }
  LANES.forEach(([deck, param, lo, hi, log], i) => {
    const y0 = i * lh + 2, norm = v => log ? Math.log(v / lo) / Math.log(hi / lo) : (v - lo) / (hi - lo), Y = v => y0 + lh - 4 - clamp(norm(v), 0, 1) * (lh - 8);
    g.fillStyle = deck === 'A' ? '#d3ff67' : '#a78bfa'; g.fillText(`${deck} ${param}`, 4, y0 + lh / 2 + 3);
    const evs = tr.events.filter(e => e.deck === deck && e.param === param); if (!evs.length) return;
    let v = param === 'fader' ? (deck === 'B' ? 0 : 1) : param === 'hp' ? 10 : 0, bx = b0;
    g.strokeStyle = g.fillStyle; g.lineWidth = 1.5; g.beginPath(); g.moveTo(X(b0), Y(v));
    for (const e of evs) {
      if (e.kind === 'set') { g.lineTo(X(e.beat), Y(v)); g.lineTo(X(e.beat), Y(e.value)); }
      else if (e.kind === 'curve' || e.kind === 'exp' || e.kind === 'ramp') g.lineTo(X(e.beat), Y(e.value));
      v = e.value; bx = e.beat;
      g.fillRect(X(e.beat) - 1.5, Y(e.value) - 1.5, 3, 3);
    }
    g.lineTo(X(b1), Y(v)); g.stroke();
  });
  const nb = (now - tr.T) / beat; if (nb >= b0 && nb <= b1) { g.fillStyle = '#fff'; g.fillRect(X(nb), 0, 2, h - 12); }
}
function draw() {
  requestAnimationFrame(draw);
  const now = L.ctx.currentTime, tr = L.tr;
  drawWave($('#pickA .labwave'), L.decks.A, now, '#d3ff67'); drawWave($('#pickB .labwave'), L.decks.B, now, '#a78bfa');
  if (L.A) drawStrip($('#pickA .labsec'), L.A.an, L.decks.A.live ? L.decks.A.pos(now) : null);
  if (L.B) drawStrip($('#pickB .labsec'), L.B.an, L.decks.B.live ? L.decks.B.pos(now) : null);
  drawSteps(now);
  if (tr && tr.m.synced && now >= tr.startAt && now < tr.end && L.decks.A.live && L.decks.B.live) {
    const ms = phaseMs(tr, now); L.maxDrift = Math.max(L.maxDrift, Math.abs(ms));
    const cls = v => Math.abs(v) > 40 ? 'bad' : Math.abs(v) > 20 ? 'warn' : '';
    $('#drift').textContent = ms; $('#drift').className = cls(ms); $('#maxDrift').textContent = L.maxDrift; $('#maxDrift').className = cls(L.maxDrift);
  }
}

(async () => {
  try { setLanguages(await (await fetch('languages.json')).json()); } catch { }
  try { S.config = await (await fetch('/api/config')).json(); } catch { }
})();
