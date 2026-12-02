// Afterhours AI DJ: wiring.
//  1. PLAN     brief -> /api/plan (Claude or rules)
//  2. CRATE    Audius + Jamendo + your music -> download, analyse in a Web Worker (cached), lyrics + word timing
//  3. BRAIN    best (song, moment) pair: judge() + Moment Finder; tentative every 2 s, locked 15 s ahead
//  4. ENGINE   Recipe Engine plays the move (Beat Lock, Word Echo, Drop Swap, Phrase Blend, Echo Out, Filter Cut)
//  5. VISUALS  sections, moment markers, groove lock, lyric handoff, brain card, set history
import { S, $, toast, clamp, pct } from './state.js';
import { Deck } from './engine.js';
import { setLanguages } from './words.js';
import { initFx, fireNow } from './fx.js';
import * as hooks from './hooks.js';
import { initVibe } from './vibe.js';
import { curate, recentArtists, reserveSearch, archiveSearch, rowCandidate, searchCatalogs, pump, loadLibrary, localCandidate, fileCandidate, toCandidate, jamendoCandidate, audius, jamendo, usable, textScore, prepareLibrary } from './crate.js';
import { tick, loadOpener, blendNow, replan, addRequest, onRequestReady, onSongReady, cancelTransition, onDeckEnded, unloadNext, startedPlaying, targetFor, planRunway } from './brain.js';
import { updateDeckUI, updateText, renderPlan, renderCrate, renderLibraryInfo, renderRequests, renderHistory, logDecision, exportSet, draw, setMix, setBuild, renderSources } from './ui.js';

hooks.register({
  libraryChanged: renderLibraryInfo, crateChanged: renderCrate, decksChanged: updateDeckUI, historyChanged: renderHistory,
  requestsChanged: renderRequests, text: updateText, logDecision,
  targetBpm: () => targetFor(S.playedLog.length).bpm,
  candidateReady: c => {
    if (c.status !== 'ready') return;
    if (c.request) onRequestReady(c); else onSongReady(c);
    if (!S.current && !S.started && !S.nextLoading) loadOpener();
  },
});

function initAudio() {
  if (S.ctx) return;
  const ctx = S.ctx = new AudioContext({ latencyHint: 'playback' });
  S.masterGain = ctx.createGain(); S.masterGain.gain.value = S.volume;
  S.analyser = ctx.createAnalyser(); S.analyser.fftSize = 1024; S.analyser.smoothingTimeConstant = 0.75;
  const lim = ctx.createDynamicsCompressor();   // brick-wall-ish limiter: overlaps and levelled songs never clip
  lim.threshold.value = -2; lim.knee.value = 0; lim.ratio.value = 20; lim.attack.value = 0.002; lim.release.value = 0.12;
  S.masterGain.connect(lim); lim.connect(S.analyser); S.analyser.connect(ctx.destination);
  S.decks.A = new Deck(ctx, S.masterGain, 'A'); S.decks.B = new Deck(ctx, S.masterGain, 'B');
  S.decks.A.onEnded = S.decks.B.onEnded = onDeckEnded;
  initFx(ctx, S.masterGain, [S.decks.A, S.decks.B]);
  setInterval(tick, 100);
  requestAnimationFrame(draw);
}

async function buildSet() {
  if (S.building) return;
  const brief = $('#prompt').value.trim();
  if (!brief) { toast('Describe the vibe first.'); $('#prompt').focus(); return; }
  initAudio(); S.ctx.resume();
  S.building = true; setBuild('Planning the set…');
  try {
    const minutes = +$('#duration').value;
    const plan = await (await fetch('/api/plan', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ brief, language: $('#language').value, energy: $('#energy').value, minutes, avoid: recentArtists(), seed: Math.floor(Math.random() * 1e6) }) })).json();
    plan.targetPlay = minutes * 60 / plan.energyCurve.length;
    S.plan = plan; S.brief = brief;
    renderPlan();
    $('#setHeading').textContent = brief.length > 48 ? brief.slice(0, 47) + '…' : brief;
    setBuild('Searching the catalogs…');
    // new brief mid-set: keep what is on the decks (and your analysed songs), refresh the crate
    const src = $('#source').value;
    for (const [id, c] of S.pool) {
      const idle = ['new', 'ready', 'failed'].includes(c.status);
      if (idle && !c.request && ((c.source === 'audius' || c.source === 'jamendo' || c.source === 'archive') || c.status === 'failed' || (c.source === 'local' && src === 'audius'))) { S.pool.delete(id); S.wordIndex.remove(id); }
    }
    if (S.next && !S.transition) unloadNext();
    S.tentative = null;
    await searchCatalogs(plan, src);
    S.curated = false;
    try { S.config.reserve = (await (await fetch('/api/reserve/stats')).json()).total; renderSources(); } catch { }
    if (S.config.claude) {   // Claude reads the crate and picks the songs that fit the prompt
      setBuild('Claude is choosing songs for your prompt…');
      const cur = await curate(plan, brief);
      if (cur) toast(`Claude picked ${cur.picks.length} songs (${cur.fresh} new to you)${cur.reject.length ? `, dropped ${cur.reject.length}` : ''}`);
    }
    const avail = [...S.pool.values()].filter(c => c.status === 'new' || c.status === 'ready');
    if (!avail.length) throw Error(src === 'local' ? `No songs in your music folder yet. Copy songs into ${S.libraryFolder} (or use "Add songs") and build again.` : 'No streamable tracks matched. Try broader genres (e.g. "house", "lofi", "afrobeats").');
    const mine = avail.filter(c => c.source === 'local' || c.source === 'file').length, ja = avail.filter(c => c.source === 'jamendo').length, langHits = avail.filter(c => c.langMatch).length;
    setMix(`${avail.length} candidates (${mine} yours, ${avail.length - mine - ja} Audius${S.config.jamendo ? `, ${ja} Jamendo` : ''})${plan.langTerms?.length ? ` · ${langHits} match ${plan.language}` : ''}`, 'Downloading + analysing beats, sections, key, energy and lyrics…');
    setBuild('Analysing first tracks…');
    pump();
    toast(`Plan ready (${plan.source === 'claude' ? (plan.via === 'subscription' ? 'Claude, your subscription' : 'Claude API') : 'rule'} planner, ${plan.queries.length} searches). Analysing tracks…`);
    $('#setSection').scrollIntoView({ behavior: 'smooth' });
  } catch (e) {
    setMix('Could not build this set', e.message); toast(e.message);
  } finally { S.building = false; setBuild(null); }
}

async function togglePlay() {
  if (!S.current) return toast(S.pool.size ? 'Still analysing the first track…' : 'Build a set first.');
  initAudio();
  if (!S.started) {
    await S.ctx.resume();
    const A = S.current; A.reset(S.ctx.currentTime, 1); A.start(S.ctx.currentTime + 0.08, 0, 1);
    S.started = true; S.currentEntry = A.track.an.mixIn; startedPlaying(A.track);
    if (S.runway?.req?.c === A.track) S.runway.req.status = 'done';
    planRunway(); updateDeckUI();
  } else if (S.ctx.state === 'running') await S.ctx.suspend();
  else await S.ctx.resume();
  updatePlayButtons();
}
function updatePlayButtons() {
  const playing = S.started && S.ctx?.state === 'running';
  $('#playButton').textContent = playing ? '❚❚' : '▶';
  $('#startMix').textContent = playing ? '❚❚ PAUSE' : '▶ PLAY MIX';
  $('#livePill').classList.toggle('on', playing); $('#livePillText').textContent = playing ? 'LIVE' : S.started ? 'PAUSED' : 'IDLE';
}

// ---------------------------------------------------------------- requests
async function searchRequest() {
  const q = $('#requestSearch').value.trim(); if (!q) return;
  $('#searchResults').innerHTML = '<p>Searching…</p>';
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  const mine = [...S.library.map(t => S.pool.get(t.id) || localCandidate(t)), ...S.files]
    .filter(c => words.every(w => `${c.title} ${c.artist} ${c.genre} ${c.tags}`.toLowerCase().includes(w))).slice(0, 15);   // local files first
  // every source at once: your music, the reserve, Audius (by relevance and by popularity), Internet Archive, Jamendo
  const enc = encodeURIComponent(q);
  const [au, auPop, rs, ia, ja] = await Promise.all([
    audius(`tracks/search?query=${enc}&limit=50`).catch(() => []),
    audius(`tracks/search?query=${enc}&limit=50&sort_method=popular`).catch(() => []),
    reserveSearch(q, 60).catch(() => []), archiveSearch(q, 4).catch(() => []), jamendo(q, 30).catch(() => []),
  ]);
  const seen = new Set(), list = [];
  const push = c => { if (c && !seen.has(c.id)) { seen.add(c.id); list.push(c); } };
  mine.forEach(push);
  // words of the query in title/artist first, then the rest
  const hit = c => words.filter(w => `${c.title} ${c.artist}`.toLowerCase().includes(w)).length;
  [...au.filter(usable).map(toCandidate), ...auPop.filter(usable).map(toCandidate), ...rs.filter(r => r.duration >= 90 && r.duration <= 480).map(rowCandidate),
   ...ia.filter(r => r.duration >= 90 && r.duration <= 480).map(rowCandidate), ...ja.map(jamendoCandidate)]
    .map((c, i) => [c, hit(c) * 1000 - i]).sort((a, b) => b[1] - a[1]).forEach(([c]) => push(c));
  list.splice(150);
  const tag = c => c.source === 'local' || c.source === 'file' ? '<span class="mine">MY MUSIC</span> ' : c.source === 'jamendo' ? '<span class="mine ja">JAMENDO</span> ' : c.source === 'archive' ? '<span class="mine ja">ARCHIVE</span> ' : '';
  const e = s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  $('#searchResults').innerHTML = list.map((c, i) => `<div class="search-result"><img src="${e(c.art)}" alt=""><div><strong>${tag(c)}${e(c.title)}</strong><span>${e(c.artist)}${c.genre ? ' · ' + e(c.genre) : ''}${c.metaBpm ? ' · ' + Math.round(c.metaBpm) + ' BPM' : ''}${c.duration ? ' · ' + Math.floor(c.duration / 60) + ':' + String(Math.floor(c.duration % 60)).padStart(2, '0') : ''}</span></div><button data-i="${i}">+ Add</button></div>`).join('')
    || '<p>Nothing found in your music or the catalogs.</p>';
  if (list.length) $('#searchResults').insertAdjacentHTML('afterbegin', `<p class="search-count">${list.length} songs found across your music, the reserve (${(S.config.reserve || 0).toLocaleString()}), Audius and the Internet Archive${S.config.jamendo ? ' and Jamendo' : ''}</p>`);
  $('#searchResults').querySelectorAll('[data-i]').forEach(btn => btn.onclick = () => {
    let c = list[+btn.dataset.i]; c = S.pool.get(c.id) || c; S.pool.set(c.id, c);
    if (c.status === 'played' || c.status === 'deck' || S.current?.track === c) return toast('Already played or on deck');
    if (S.requests.some(r => r.c === c && r.status !== 'done')) return toast('Already requested');
    c.textScore = S.plan ? textScore(c) : 0;
    $('#modal').classList.remove('open');
    addRequest(c);
    toast(`"${c.title}" requested: the DJ will walk the set toward it`);
  });
}

// ---------------------------------------------------------------- wiring
$('#createSet').onclick = buildSet;
document.querySelectorAll('.chip[data-prompt]').forEach(x => x.onclick = () => { $('#prompt').value = x.dataset.prompt; if (x.dataset.energy) $('#energy').value = x.dataset.energy; });
document.querySelectorAll('[data-scroll]').forEach(x => x.onclick = () => $(x.dataset.scroll).scrollIntoView({ behavior: 'smooth' }));
for (const s of ['#requestButton', '#requestButton2']) $(s).onclick = () => { $('#modal').classList.add('open'); $('#requestSearch').focus(); loadLibrary(); };
$('#closeModal').onclick = () => $('#modal').classList.remove('open');
$('#modal').onclick = e => { if (e.target.id === 'modal') $('#modal').classList.remove('open'); };
$('#searchRequest').onclick = searchRequest;
$('#requestSearch').onkeydown = e => { if (e.key === 'Enter') searchRequest(); };
$('#startMix').onclick = togglePlay; $('#playButton').onclick = togglePlay;
// Blend now: click = next right point within 16 beats; hold (0.6 s) = instant switch on the next bar
for (const id of ['#mixNow', '#nextTrack']) {
  const el = $(id); let timer = null, held = false;
  el.addEventListener('pointerdown', () => { held = false; timer = setTimeout(() => { held = true; blendNow(true); }, 600); });
  el.addEventListener('pointerup', () => { clearTimeout(timer); if (!held) blendNow(false); });
  el.addEventListener('pointerleave', () => clearTimeout(timer));
}
const setVol = v => { S.volume = clamp(v, 0, 1.2); if (S.masterGain) S.masterGain.gain.value = S.volume; toast(`Volume ${pct(S.volume)}`); };
$('#volUp').onclick = () => setVol(S.volume + 0.1); $('#volDown').onclick = () => setVol(S.volume - 0.1);
$('#seek').onchange = () => {
  const d = S.current; if (!d?.live || !d.track) return;
  if (S.transition) { if (S.ctx.currentTime >= S.transition.startAt - 0.5) return toast('Can’t seek during a blend'); cancelTransition(); }
  const p = +$('#seek').value / 1000 * d.track.an.duration;
  d.start(S.ctx.currentTime + 0.03, p, d.rate()); S.tentative = null; S.lastDecide = 0;
};
window.addEventListener('resize', () => updateDeckUI());
$('#autoBlend').onchange = e => {
  S.auto = e.target.checked; $('#playLen').disabled = !S.auto; replan();
  toast(S.auto ? 'Auto blend on' : 'Auto blend off: songs play to the outro, or press BLEND NOW');
};
$('#playLen').onchange = e => { S.playLen = +e.target.value; replan(); toast(S.playLen ? `Looking for a moment from ~${S.playLen / 60} min` : 'Each song plays until its last chorus/drop, then blends'); };
$('#addFiles').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = e => {
  const files = [...e.target.files].filter(f => /^audio\//.test(f.type) || /\.(mp3|m4a|aac|wav|ogg|flac|opus|webm)$/i.test(f.name));
  for (const f of files) { const c = fileCandidate(f); if (S.plan) c.textScore = textScore(c); S.files.push(c); S.pool.set(c.id, c); }
  e.target.value = ''; renderLibraryInfo(); pump();
  toast(files.length ? `Added ${files.length} song${files.length > 1 ? 's' : ''}: analysing…` : 'No audio files selected');
};
$('#prepLibrary').onclick = () => { prepareLibrary(renderLibraryInfo); renderLibraryInfo(); };
document.querySelectorAll('[data-fx]').forEach(b => b.onclick = () => fireNow(b.dataset.fx));
$('#fxAuto').onchange = e => { S.fx.auto = e.target.checked; toast(S.fx.auto ? 'Auto FX on' : 'Auto FX off: plain songs between blends'); };
$('#fxLevel').onchange = e => { S.fx.level = e.target.value; toast(`FX intensity: ${S.fx.level}`); };
$('#exportSet').onclick = () => S.setHistory.length ? exportSet() : toast('No transitions yet');

window.__dj = S;   // debug handle (console: __dj.tentative, __dj.transition, __dj.setHistory)
(async () => {
  try { setLanguages(await (await fetch('languages.json')).json()); } catch { }
  try { S.config = await (await fetch('/api/config')).json(); } catch { }
  renderSources(); loadLibrary(); initVibe();
})();
