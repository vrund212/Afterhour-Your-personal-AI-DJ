// Rendering: deck text, crate, brain card + decision log, set history, requests, and all canvas visuals.
import { S, $, esc, fmt, pct, clamp, DECK_COLORS } from './state.js';
import { MOVES, recipeFor, compileRecipe } from './recipes.js';
import { keyOf, keyCompat } from './keys.js';
import { other, phaseMs, targetFor, liveCtx } from './brain.js';
import { cosine } from './analysis-core.js';
import { FX_LIST, activeFx, upcomingFx } from './fx.js';

export const SEC_COLORS = { intro: '#7d7b88', build: '#ffb84d', drop: '#ff5c5c', chorus: '#ff8fb1', breakdown: '#5ca8ff', verse: '#4a4956', outro: '#62606c' };
const moveLabel = m => `${MOVES[m.type].icon} ${MOVES[m.type].label}${m.type === 'wordEcho' ? ` on '${m.meta.word}'` : ''}`;

// ---------------------------------------------------------------- text panels
function deckLabel(d) {
  const tr = S.transition, now = S.ctx.currentTime;
  if (!d.track) return 'EMPTY';
  if (tr && d === tr.to) return now >= tr.startAt ? 'MIXING IN' : 'CUED · LOCKED';
  if (tr && d === tr.from && now >= tr.startAt) return 'MIXING OUT';
  return d === S.current ? (S.started ? 'ON AIR' : 'LOADED') : 'CUED';
}
export function updateDeckUI() {
  for (const n of ['A', 'B']) {
    const d = S.decks[n], c = d?.track;
    $(`#deck${n}Title`).textContent = c?.title || 'No track loaded';
    $(`#deck${n}Artist`).textContent = c ? `${c.artist}${c.genre ? ' · ' + c.genre : ''}` : '—';
    const art = $(`#deck${n}Art`); art.style.backgroundImage = c?.art ? `url("${c.art}")` : ''; art.textContent = c?.art ? '' : '♫';
    const k = keyOf(c); $(`#deck${n}Key`).textContent = `KEY ${k || '—'}${k && !c.key ? '*' : ''}`; $(`#deck${n}Key`).title = k && !c.key ? 'detected from the audio' : '';
    $(`#deck${n}Energy`).textContent = c ? `NRG ${pct(c.an.energy)}` : 'NRG —';
  }
  const cur = S.current?.track, nx = S.next;
  $('#nowTitle').textContent = cur?.title || 'Your next favorite';
  $('#nowArtist').textContent = cur ? cur.artist : 'Build a set to begin';
  const srcName = { jamendo: 'Jamendo', archive: 'Internet Archive', audius: 'Audius' }[cur?.source];
  $('#nowLicense').innerHTML = cur?.license && /^https?:/.test(cur.license) ? `${srcName || ''} · <a href="${esc(cur.license)}" target="_blank" rel="noopener">licence</a>` : srcName || (cur ? 'Your music' : '');
  const cover = $('#coverArt'); cover.style.backgroundImage = cur?.art ? `url("${cur.art}")` : ''; cover.classList.toggle('has-art', !!cur?.art);
  $('#upNextTitle').textContent = nx?.title || (S.started ? 'DJ is choosing…' : 'Nothing queued');
  $('#upNextArtist').textContent = nx ? `${nx.artist} · ${nx.an.bpm.toFixed(1)} BPM` : 'The DJ picks the next track live';
  const ua = $('#upNextArt'); ua.style.background = nx?.art ? `center/cover url("${nx.art}")` : ''; ua.textContent = nx?.art ? '' : '♫';
  $('#mixNow').disabled = !S.next || !S.started;
  if (S.waitingForNext) setMix('Waiting for the next track', 'Still analyzing candidates…');
  else if (S.started && cur) setMix(`Now playing: ${cur.title}`, `${cur.artist} · ${cur.an.bpm.toFixed(1)} BPM native · slot ${S.playedLog.length} of ${S.plan.energyCurve.length}${nx ? ` · next: ${nx.title}` : ''}`);
  else if (cur && !S.started) setMix('Ready on Deck A', `"${cur.title}". Press PLAY MIX to start the set.`);
  $('#startMix').disabled = !S.current;
  renderCrate(); drawEnergy(); renderRequests(); renderBrainNext();
}
export function setMix(title, desc) { $('#mixTitle').textContent = title; $('#mixDesc').textContent = desc; }
export function setBuild(label) { $('#createSetLabel').textContent = label || (S.started ? 'Update the set' : 'Build my set'); }
const setDetail = (id, text, cls) => { const el = $(id); el.textContent = text; el.className = cls || ''; };

function lyricLine(c, pos) {
  const ly = c.lyrics;
  if (!ly?.found) return c.tx === 'running' || c.tx === 'queued' ? 'Transcribing lyrics (Whisper)…' : 'No lyrics found (LRCLIB)';
  if (ly.instrumental) return 'Instrumental';
  const lines = c.timed?.lines;
  if (lines?.length) { let line = ''; for (const l of lines) { if (l.t <= pos) line = l.text; else break; } return line ? `♪ ${line}` : '♪ …'; }
  return `♪ ${ly.first || ''}`;
}

let lastBrain = 0;
export function updateText() {
  if (!S.ctx) return;
  const now = S.ctx.currentTime, tr = S.transition, cur = S.current, t = S.tentative;
  for (const n of ['A', 'B']) {
    const d = S.decks[n], c = d.track, card = $(`#card${n}`);
    $(`#deck${n}State`).textContent = deckLabel(d);
    card.classList.toggle('onair', !!c && d === S.current && S.started);
    card.classList.toggle('cue', !!c && d !== S.current);
    card.classList.toggle('blending', !!tr && !!c && (d === tr.from || d === tr.to) && now >= tr.startAt && now < tr.end);
    if (c) {
      const r = d.anchor ? d.rate(now) : (tr?.to === d ? tr.rateB : 1);
      $(`#deck${n}Bpm`).textContent = (c.an.bpm * r).toFixed(1);
      $(`#deck${n}Pitch`).textContent = `${r >= 1 ? '+' : '−'}${Math.abs((r - 1) * 100).toFixed(1)}%`;
      $(`#meter${n}`).style.width = d.live ? `${clamp(d.level() * 260, 0, 100)}%` : '0%';
      $(`#lyric${n}`).textContent = lyricLine(c, d.pos(now));
    } else { $(`#deck${n}Bpm`).textContent = '—'; $(`#deck${n}Pitch`).textContent = '±0.0%'; $(`#meter${n}`).style.width = '0%'; $(`#lyric${n}`).textContent = '—'; }
  }
  const eff = cur?.live ? cur.effBpm() : null;
  $('#masterBpm').textContent = eff ? eff.toFixed(1) : '—';
  if (cur?.track && cur.live) {
    const p = cur.pos(now), dur = cur.track.an.duration;
    $('#elapsed').textContent = fmt(p); $('#remaining').textContent = '-' + fmt(dur - p);
    if (document.activeElement !== $('#seek')) $('#seek').value = Math.round(p / dur * 1000);
  }
  const B = cur && other(cur), tb = B?.track;
  const gA = cur?.live ? cur.fader.gain.value : 0, gB = B?.live ? B.fader.gain.value : 0;
  $('#xfaderKnob').style.left = `${(cur === S.decks.A ? gB / (gA + gB || 1) : 1 - gB / (gA + gB || 1)) * 100}%`;
  updateGroove(now); updateLyricLane(now); updateFx(now);
  if (now - lastBrain > 0.5) { lastBrain = now; renderBrainNext(); }
  if (!tb) {
    $('#transitionMatch').textContent = S.started ? (S.nextLoading ? 'Loading next track…' : 'Choosing the next song + moment…') : 'Waiting';
    for (const id of ['#beatMatch', '#phaseMatch', '#keyMatch', '#lyricMatch']) $(id).textContent = '—';
    $('#blendProgress').style.width = '0%'; $('#nextIn').textContent = ''; return;
  }
  const m = tr?.m || (t?.c === tb ? t.m : null);
  if (tr) {
    const left = tr.T - now;
    $('#transitionMatch').textContent = now < tr.startAt ? `🔒 ${moveLabel(tr.m)} in ${fmt(left)}` : now < tr.T ? `${moveLabel(tr.m)} · switch in ${fmt(left)}` : `${moveLabel(tr.m)} · ${now < tr.end ? 'handing over' : 'done'}`;
    $('#nextIn').textContent = left > 0 ? `IN ${fmt(left)}` : 'MIXING';
    $('#blendProgress').style.width = `${clamp((now - tr.startAt) / (tr.end - tr.startAt), 0, 1) * 100}%`;
    setDetail('#beatMatch', `Tempo ${tb.an.bpm.toFixed(1)}${tr.m.mult !== 1 ? (tr.m.mult > 1 ? '×2' : '÷2') : ''} → ${tr.effA.toFixed(1)} (${tr.rateB >= 1 ? '+' : '−'}${Math.abs((tr.rateB - 1) * 100).toFixed(1)}%)`, tr.m.synced ? 'good' : 'warn');
    if (now >= tr.startAt && tr.m.synced && cur.live && B.live) { const ms = phaseMs(tr, now); setDetail('#phaseMatch', `Beat grids ${ms > 0 ? '+' : ''}${ms} ms apart ${Math.abs(ms) < 20 ? '· locked' : Math.abs(ms) < 40 ? '· flamming' : '· drifting'}`, Math.abs(ms) < 20 ? 'good' : 'warn'); }
    else setDetail('#phaseMatch', `B enters at ${fmt(tr.startOffset)} of its song`, '');
  } else if (m) {
    const left = cur.timeAt(m.aTime) - now;
    $('#transitionMatch').textContent = `${moveLabel(m)} in ${fmt(left)} (tentative)`;
    $('#nextIn').textContent = `IN ${fmt(left)}`; $('#blendProgress').style.width = '0%';
    setDetail('#beatMatch', `Tempo ${tb.an.bpm.toFixed(1)} BPM → ${(cur.effBpm() || 0).toFixed(1)}`, m.synced ? 'good' : 'warn'); setDetail('#phaseMatch', `Exit: ${m.pointLabel || 'phrase'} at ${fmt(m.aTime)}`, '');
  } else {
    $('#transitionMatch').textContent = 'Next track cued'; $('#nextIn').textContent = ''; $('#blendProgress').style.width = '0%';
    setDetail('#beatMatch', `Tempo ${tb.an.bpm.toFixed(1)} BPM`, ''); setDetail('#phaseMatch', 'Phase —', '');
  }
  const ka = keyOf(cur?.track), kb = keyOf(tb), kc = keyCompat(ka, kb);
  setDetail('#keyMatch', ka && kb ? `Key ${ka} → ${kb} ${kc ? '· ' + kc : '· clash'}` : 'Key: unknown', kc ? 'good' : '');
  const ly = tb.lyrics;
  setDetail('#lyricMatch', !ly?.found ? 'Lyrics: none found' : ly.instrumental ? 'Lyrics: instrumental' : `Lyrics: ${ly.mood}${tb.timed ? ` · ${tb.timed.words.length} timed words (L${tb.timed.level})` : ''}${ly.explicit ? ' · explicit' : ''}`, tb.timed ? 'good' : '');
}

// ---------------------------------------------------------------- Groove Lock panel
const grooveRows = () => { for (const id of ['#grooveA', '#grooveB']) if (!$(id).children.length) $(id).innerHTML = '<i></i>'.repeat(16); };
function updateGroove(now) {
  grooveRows();
  const tr = S.transition, t = S.tentative, m = tr?.m || t?.m, A = S.current, B = A && other(A);
  let ga = null, gb = null, sim = null, lit = 16;
  if (A?.track?.an && B?.track?.an) {
    const aSec = A.track.an.sections?.find(s => { const p = m ? m.aTime - 0.1 : A.pos(now); return p >= s.start && p < s.end; });
    const bPos = m ? m.bOffset - (m.lead || 0) * B.track.an.beatLen : B.track.an.mixIn;
    const bSec = B.track.an.sections?.find(s => bPos + 0.05 >= s.start && bPos + 0.05 < s.end);
    ga = m?.meta?.aGroove || aSec?.groove; gb = m?.meta?.bGroove || bSec?.groove;
    if (ga && gb) sim = m?.meta?.groove ?? cosine(ga, gb);
    if (tr && tr.m.type === 'beatLock' && now < tr.T) lit = Math.floor(clamp((now - tr.startAt) / (tr.T - tr.startAt), 0, 1) * 16);
  }
  [...$('#grooveA').children].forEach((el, i) => { el.style.opacity = ga ? 0.15 + 0.85 * ga[i] : 0.1; });
  [...$('#grooveB').children].forEach((el, i) => { el.style.opacity = gb ? (i < lit ? 0.15 + 0.85 * gb[i] : 0.08) : 0.1; });
  $('#grooveSim').textContent = sim == null ? 'GROOVE —' : `GROOVE ${pct(sim)}${m?.type === 'beatLock' ? ' · LOCK' : ''}`;
  $('#groovePanel').classList.toggle('lock', m?.type === 'beatLock');
  const ms = tr && now >= tr.startAt && tr.m.synced && tr.from.live && tr.to.live ? phaseMs(tr, now) : 0;
  $('#needle').style.left = `${50 + clamp(ms / 50, -1, 1) * 48}%`;
  $('#needle').className = Math.abs(ms) < 20 ? 'ok' : 'off';
}

// ---------------------------------------------------------------- lyric handoff lane (Word Echo)
let laneKey = '';
function updateLyricLane(now) {
  const tr = S.transition, m = tr?.m || S.tentative?.m, lane = $('#lyricLane');
  const A = tr ? tr.from : S.current, Bc = tr ? tr.c : S.tentative?.c;
  if (!m || m.type !== 'wordEcho' || !A?.track?.timed || !Bc?.timed || (tr && now > tr.end + 2)) { lane.classList.remove('active', 'handoff'); laneKey = ''; return; }
  const key = `${m.songId}|${m.aTime}`;
  if (key !== laneKey) {
    laneKey = key;
    const hl = (text, word) => esc(text).replace(new RegExp(`(${word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i'), '<mark>$1</mark>');
    const aLine = A.track.timed.lines[m.meta.aLine]?.text || m.meta.word, bLine = Bc.timed.lines[m.meta.bLine]?.text || m.meta.word;
    $('#laneA').innerHTML = `<small>DECK ${A.name} · ${esc(A.track.title)}</small><span>${hl(aLine, m.meta.word)}</span><em class="echo">${esc(m.meta.word)} · ${esc(m.meta.word)}</em>`;
    $('#laneB').innerHTML = `<small>NEXT · ${esc(Bc.title)}</small><span>${hl(bLine, m.meta.word)}</span>`;
    lane.classList.remove('handoff');
  }
  lane.classList.add('active');
  const T = tr ? tr.T : A.timeAt(m.aTime);
  lane.classList.toggle('handoff', now >= T - (m.meta.wordBeat < 0 ? -m.meta.wordBeat : 1) * 60 / (A.effBpm() || 120));
}

// ---------------------------------------------------------------- DJ Brain card + decision log
export function renderBrainNext() {
  const el = $('#brainNext'); if (!el || !S.ctx) return;
  const tr = S.transition, t = S.tentative, now = S.ctx.currentTime;
  const x = tr ? { c: tr.c, m: tr.m, f: tr.info?.f, runner: tr.info?.runner } : t;
  if (!x) { el.innerHTML = `<div class="muted-note">${S.started ? 'Looking for the next song and switch moment…' : 'The next switch moment appears here, updated every 2 s until it locks.'}</div>`; return; }
  const A = tr ? tr.from : S.current, left = tr ? tr.T - now : (A?.anchor ? A.timeAt(x.m.aTime) - now : 0);
  el.innerHTML = `<div class="bn-head">${tr ? '🔒' : '◌'} <b>Next: ${esc(x.c.title)}</b> · ${moveLabel(x.m)} · in ${fmt(left)} · score ${x.m.score.toFixed(1)}${x.f ? ` (final ${x.f.toFixed(1)})` : ''}</div>
    <div class="bn-why">${esc(x.m.reason)}</div>
    ${x.runner ? `<div class="bn-run">Runner-up: ${moveLabel(x.runner.m)} with "${esc(x.runner.c.title)}", ${x.runner.m.score.toFixed(1)}${x.runner.f ? ` (final ${x.runner.f.toFixed(1)})` : ''}</div>` : ''}
    <div class="bn-state">${tr ? 'LOCKED · automation scheduled on the audio clock' : 'TENTATIVE · re-checked every 2 s, locks 15 s before it starts'}</div>`;
}
export function logDecision(c, j, kind, m, runner, bridgeWhy) {
  const log = $('#brainLog'); if (log.querySelector('.muted-note')) log.innerHTML = '';
  const el = document.createElement('div'); el.className = 'decision' + (c.request ? ' request' : '') + (/^Bridge/.test(kind) ? ' bridge' : '');
  const why = [...(m ? [`${moveLabel(m)}: ${m.reason}`] : []), ...(bridgeWhy || []).map(w => `Bridge: ${w}`), ...j.why];
  el.innerHTML = `<strong>${esc(kind)}: ${esc(c.title)} <span style="color:#8d8b96;font-weight:400">· ${esc(c.artist)}</span></strong><small>SLOT ${j.slot + 1} · TARGET ${pct(j.e)} NRG / ${j.T.toFixed(0)} BPM · DETECTED ${c.an.bpm.toFixed(1)} BPM (grid conf ${c.an.confidence.toFixed(1)}) · SONG ${j.s.toFixed(1)}${m ? ` · MOMENT ${m.score.toFixed(1)}` : ''}</small><ul>${why.map(w => `<li>${esc(w)}</li>`).join('')}</ul>${runner ? `<small class="runner">Runner-up: ${esc(MOVES[runner.m.type].label)} with "${esc(runner.c.title)}" (${runner.m.score.toFixed(1)})</small>` : ''}`;
  log.prepend(el);
  while (log.children.length > 40) log.lastChild.remove();
}

// ---------------------------------------------------------------- crate, plan, library, requests, history
export function renderPlan() {
  const p = S.plan;
  $('#planBox').innerHTML = `<b>${esc(p.summary)}</b><br>${p.genres.map(g => `<span class="tag">${esc(g)}</span>`).join('')}${p.moods.map(g => `<span class="tag">${esc(g)}</span>`).join('')}<br>Tempo ${p.bpm[0]}–${p.bpm[1]} BPM<br>${p.avoidExplicit ? 'Clean lyrics only<br>' : ''}${p.crowdPleasers ? 'Crowd-pleasers: famous hits first<br>' : ''}Planner: ${p.source === 'claude' ? 'Claude' : 'built-in rules'}`;
  renderSources();
}
export function renderSources() {
  const rsv = S.config.reserve ? `RESERVE ${S.config.reserve.toLocaleString()}` : null;
  $('#sourceStatus').textContent = [S.plan?.source === 'claude' ? 'CLAUDE' : null, rsv, 'AUDIUS', 'ARCHIVE', S.config.jamendo ? 'JAMENDO' : null, 'LRCLIB', S.config.whisper ? 'WHISPER' : null].filter(Boolean).join(' · ');
  $('#buildHint').textContent = `Song reserve: ${(S.config.reserve || 0).toLocaleString()} songs (grows in the background) · Catalogs: Audius + Internet Archive${S.config.jamendo ? ' + Jamendo' : ''} · Lyrics: LRCLIB${S.config.whisper ? ' + Whisper' : ''}`;
}
export function renderCrate() {
  clearTimeout(renderCrate.h);
  renderCrate.h = setTimeout(() => {
    const order = { deck: 0, ready: 1, loading: 2, new: 3, played: 4, failed: 5 };
    const list = [...S.pool.values()].sort((a, b) => order[a.status] - order[b.status] || b.textScore - a.textScore).slice(0, 40);
    $('#crateCount').textContent = [...S.pool.values()].filter(c => c.status === 'ready').length;
    $('#crateStatus').textContent = `${S.analyzing} analyzing`;
    if (!list.length) return;
    const secs = an => { const t = new Set(an.sections.map(s => s.type)); return ['drop', 'build', 'chorus'].filter(x => t.has(x)).join('/') + (an.sections.some(s => s.drums) ? ' · drums' : ''); };
    $('#crate').innerHTML = list.map(c => `<div class="crate-row"><div><strong>${c.famous ? '★ ' : ''}${c.claudeFit != null ? `<b title="${esc(c.claudeWhy)}">✦${c.claudeFit}</b> ` : ''}${esc(c.title)}</strong><span>${esc(c.artist)} · ${c.an ? `${c.an.bpm.toFixed(1)} BPM · ${keyOf(c) || '?'} · NRG ${pct(c.an.energy)}${c.an.feel === 'swung' ? ' · swung' : ''}${c.an.driftMs > 30 ? ' · live tempo' : ''} · ${secs(c.an) || 'phrases'}` : c.metaBpm ? '~' + c.metaBpm + ' BPM (tag)' : 'BPM ?'}${c.timed ? ` · ${c.timed.words.length} words L${c.timed.level}` : c.lyrics?.found ? (c.lyrics.instrumental ? ' · instr.' : ' · lyrics') : ''}${c.tx === 'running' || c.tx === 'queued' ? ' · transcribing…' : ''}${c.cached ? ' · cached' : ''}</span></div><em class="${c.status}">${{ local: 'MINE · ', file: 'MINE · ', jamendo: 'JAMENDO · ', archive: 'ARCHIVE · ' }[c.source] || ''}${c.request ? 'REQ · ' : ''}${c.role === 'bridge' ? 'BRIDGE · ' : ''}${{ deck: 'ON DECK', ready: 'READY', loading: 'ANALYZING…', new: 'queued', played: 'played', failed: 'failed' }[c.status]}</em></div>`).join('');
  }, 120);
}
export function renderLibraryInfo() {
  const n = S.library.length, f = S.files.length, done = S.library.filter(t => t.analyzed).length, langs = [...new Set(S.library.map(t => t.lang).filter(Boolean))];
  const pl = S.prepLib;
  $('#libraryInfo').innerHTML = `<b>My music:</b> ${n} song${n === 1 ? '' : 's'} in <code>${esc(S.libraryFolder || 'music')}</code>${n ? ` · ${done} analysed` : ''}${langs.length ? ` · ${langs.join(', ')}` : ''}${f ? ` · ${f} added this session` : ''}${pl?.running ? ` · preparing ${pl.done}/${pl.total}…` : ''}`;
  $('#prepLibrary').textContent = pl?.running ? '■ Stop preparing' : '⟳ Prepare library';
}
export function renderRequests() {
  const el = $('#requestQueue'); if (!el) return;
  const open = S.requests.filter(r => r.status !== 'done');
  el.innerHTML = open.map(r => {
    const rw = S.runway?.req === r ? S.runway : null, now = S.ctx?.currentTime || 0;
    const steps = r.status === 'analyzing' ? '<b>Analyzing…</b>' : !rw?.path ? '<b>Queued</b> (after the request before it)' : `<b>Queued</b>${rw.path.map(x => ` → Bridge: ${esc(x.title)} (${x.an.bpm.toFixed(0)})`).join('')} → <b>your song</b>${rw.eta ? ` · arriving in ~${fmt(Math.max(0, rw.eta.at - now))}` : ''}`;
    return `<div class="req-card"><small>REQUEST</small><strong>${esc(r.c.title)}</strong><span>${steps}</span></div>`;
  }).join('');
}
const RATINGS_KEY = 'afterhours.listeningLog';
export function renderHistory() {
  const el = $('#history'); $('#historyCount').textContent = S.setHistory.length;
  if (!S.setHistory.length) return;
  el.innerHTML = [...S.setHistory].reverse().map(h => `<div class="hist-row"><span class="hist-move">${MOVES[h.move].icon}</span><div><strong>${esc(h.from || '—')} → ${esc(h.to)}</strong><small>${h.at} · ${MOVES[h.move].label}${h.word ? ` on '${esc(h.word)}'` : ''}${h.groove != null ? ` · groove ${pct(h.groove)}` : ''} · score ${h.score.toFixed(1)}${h.drift != null ? ` · max drift ${h.drift} ms${h.drift > 40 ? ' (trainwreck)' : h.drift > 20 ? ' (flam)' : ''}` : ''}</small></div><span class="stars" data-id="${h.id}">${[1, 2, 3, 4, 5].map(n => `<button class="${h.rating >= n ? 'on' : ''}" data-r="${n}">★</button>`).join('')}</span></div>`).join('');
  el.querySelectorAll('.stars button').forEach(b => b.onclick = () => {
    const id = +b.parentElement.dataset.id, h = S.setHistory.find(x => x.id === id); h.rating = +b.dataset.r;
    const log = JSON.parse(localStorage.getItem(RATINGS_KEY) || '[]').filter(x => x.id !== id);
    log.push({ id, move: h.move, score: h.score, final: h.final, drift: h.drift, rating: h.rating, word: h.word, groove: h.groove });
    localStorage.setItem(RATINGS_KEY, JSON.stringify(log)); renderHistory();
  });
}
export function exportSet() {
  const lines = S.setHistory.map((h, i) => `${i + 1}. ${h.at}  ${h.from} → ${h.to}  [${MOVES[h.move].label}${h.word ? ` '${h.word}'` : ''}${h.groove != null ? ` groove ${pct(h.groove)}` : ''}]  score ${h.score.toFixed(1)}${h.drift != null ? `  drift ${h.drift} ms` : ''}${h.rating ? `  rated ${h.rating}/5` : ''}`);
  const played = S.playedLog.map((p, i) => `${i + 1}. ${p.c.artist} - ${p.c.title} (${p.c.an.bpm.toFixed(1)} BPM${keyOf(p.c) ? ', ' + keyOf(p.c) : ''})${p.c.license ? '  ' + p.c.license : ''}`);
  const text = `Afterhours set · ${new Date().toLocaleString()}\n${S.brief}\n\nSETLIST\n${played.join('\n')}\n\nTRANSITIONS\n${lines.join('\n')}\n`;
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' })); a.download = `afterhours-set-${Date.now()}.txt`; a.click();
  const b = document.createElement('a'); b.href = URL.createObjectURL(new Blob([JSON.stringify({ brief: S.brief, plan: S.plan, transitions: S.setHistory, listeningLog: JSON.parse(localStorage.getItem(RATINGS_KEY) || '[]') }, null, 2)], { type: 'application/json' })); b.download = `afterhours-set-${Date.now()}.json`; b.click();
}

// ---------------------------------------------------------------- canvas visuals
function fit(cv) { const r = cv.getBoundingClientRect(), dpr = devicePixelRatio || 1, w = Math.round(r.width * dpr), h = Math.round(r.height * dpr); if (cv.width !== w || cv.height !== h) { cv.width = w; cv.height = h; } const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0); return [g, r.width, r.height]; }
let stripe = null;
function stripes(g) { if (stripe) return stripe; const c = document.createElement('canvas'); c.width = c.height = 6; const x = c.getContext('2d'); x.strokeStyle = '#ffffff55'; x.lineWidth = 1.5; x.beginPath(); x.moveTo(0, 6); x.lineTo(6, 0); x.stroke(); stripe = g.createPattern(c, 'repeat'); return stripe; }
function drawSectionsBand(g, an, X, y, h, w) {
  for (const s of an.sections || []) {
    const x0 = Math.max(0, X(s.start)), x1 = Math.min(w, X(s.end)); if (x1 <= 0 || x0 >= w) continue;
    g.fillStyle = SEC_COLORS[s.type] || '#444'; g.fillRect(x0, y, x1 - x0 - 1, h);
    if (s.drums) { g.fillStyle = stripes(g); g.fillRect(x0, y, x1 - x0 - 1, h); }
  }
}
export function draw() {
  requestAnimationFrame(draw);
  if (!S.ctx) return;
  const now = S.ctx.currentTime;
  for (const n of ['A', 'B']) { drawDeck(S.decks[n], $(`#wave${n}`), now, DECK_COLORS[n]); drawSecmap(S.decks[n], $(`#sec${n}`), now); }
  drawTimeline(now); drawSpectrum(now); drawBlendStage(now);
  for (const n of ['A', 'B']) {
    const d = S.decks[n], dots = $(`#dots${n}`).children, an = d.track?.an, fl = S.flash && S.flash.deck === n && now >= S.flash.t && now < S.flash.t + (an?.beatLen || 0.5);
    let on = -1;
    if (an && d.live) { const b = (d.pos(now) - an.beatOffset) / an.beatLen; if (b >= 0 && b % 1 < 0.3) on = Math.floor(b) % 4; }
    for (let i = 0; i < 4; i++) { dots[i].classList.toggle('on', i === on || fl); dots[i].classList.toggle('flash', !!fl); }
  }
}
function momentsFor(d) {
  if (d !== S.current || !d.track) return [];
  const out = [], seen = new Set(), chosen = S.transition?.m || S.tentative?.m;
  if (chosen) { out.push({ m: chosen, chosen: true }); seen.add(`${chosen.type}${chosen.aTime.toFixed(2)}`); }
  for (const x of S.candidates) { const k = `${x.m.type}${x.m.aTime.toFixed(2)}`; if (!seen.has(k) && out.length < 7) { seen.add(k); out.push({ m: x.m, chosen: false }); } }
  return out;
}
function drawDeck(d, cv, now, color) {
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const an = d?.track?.an;
  if (!an) { g.fillStyle = '#55545e'; g.font = '10px DM Mono, monospace'; g.fillText('EMPTY DECK', 10, h / 2 + 3); return; }
  const pos = d.pos(now), before = 5, span = 14, t0 = pos - before, X = t => (t - t0) / span * w, band = 5, mid = (h - band) / 2;
  const tr = S.transition;
  if (tr && tr.from === d) { const sB = tr.m.aTime - tr.recipe.leadInBeats * an.beatLen, eB = tr.m.aTime + tr.recipe.endBeat * an.beatLen; g.fillStyle = '#ffffff0d'; g.fillRect(X(sB), 0, X(eB) - X(sB), h); }
  const k0 = Math.ceil((t0 - an.beatOffset) / an.beatLen), k1 = Math.floor((t0 + span - an.beatOffset) / an.beatLen);
  for (let k = k0; k <= k1; k++) {
    const x = X(an.beatOffset + k * an.beatLen), down = ((k % 4) + 4) % 4 === 0, phrase = (((k - 4 * (an.gridPhase || 0)) % 16) + 16) % 16 === 0;
    g.fillStyle = phrase ? '#ffffff70' : down ? '#ffffff38' : '#ffffff14'; g.fillRect(x, 0, phrase ? 2 : 1, h - band);
  }
  const bin = an.waveBin;
  for (let x = 0; x < w; x += 2) {
    const t = t0 + x / w * span, i = Math.floor(t / bin); if (i < 0 || i >= an.wave.length) continue;
    const a = an.wave[i], lo = an.waveLow[i], hgt = a * (mid * 0.92);
    g.fillStyle = t < pos ? '#ffffff30' : color; g.globalAlpha = t < pos ? 1 : 0.45 + 0.55 * clamp(lo / (a + 1e-6) * 1.6, 0, 1);
    g.fillRect(x, mid - hgt, 1.5, hgt * 2);
  }
  g.globalAlpha = 1;
  drawSectionsBand(g, an, X, h - band, band, w);
  const mark = (t, label, c) => { const x = X(t); if (x < 0 || x > w) return; g.fillStyle = c; g.fillRect(x, 0, 2, h - band); g.font = '8px DM Mono, monospace'; g.fillText(label, x + 3, 9); };
  mark(an.mixIn, 'IN', '#a78bfa');
  for (const { m, chosen } of momentsFor(d)) { const x = X(m.aTime); if (x < 0 || x > w) continue; g.globalAlpha = chosen ? 1 : 0.4; mark(m.aTime, `${MOVES[m.type].icon} ${chosen ? MOVES[m.type].label.toUpperCase() : ''}`, chosen ? '#ffcf5c' : '#ffffff'); g.globalAlpha = 1; }
  if (tr && tr.to === d) mark(tr.startOffset, 'ENTRY', '#a78bfa');
  for (const f of S.fx?.log || []) if (f.deck === d.name && f.pos != null && f.t1 > now - 4) { const x = X(f.pos); if (x < 0 || x > w) continue; const on = now >= f.t0 && now <= f.t1; g.fillStyle = on ? '#5cf2ff' : '#5cf2ff88'; g.fillRect(x - 1, 12, 2, h - band - 12); g.font = '8px DM Mono, monospace'; g.fillText(`${FX_LIST[f.name].icon} ${FX_LIST[f.name].label.toUpperCase()}`, x + 3, 20); }
  g.fillStyle = '#fff'; g.fillRect(X(pos) - 1, 0, 2, h);
  g.fillStyle = '#ffffffaa'; g.font = '8px DM Mono, monospace'; g.fillText(`${fmt(pos)} / ${fmt(an.duration)}`, w - 70, h - band - 3);
}
// whole-song strip: sections, no-exit shading, moment markers with countdown
function drawSecmap(d, cv, now) {
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const an = d?.track?.an; if (!an?.sections) return;
  const X = t => t / an.duration * w, bandY = h - 11, bandH = 9;
  drawSectionsBand(g, an, X, bandY, bandH, w);
  const isCur = d === S.current && S.started;
  if (isCur) {   // grey: leaving is not allowed (before the first chorus/drop, inside builds)
    g.fillStyle = '#0d0d12bb';
    g.fillRect(0, bandY, X(an.firstMainEnd), bandH);
    for (const s of an.sections) if (s.type === 'build') g.fillRect(X(s.start), bandY, X(s.end) - X(s.start), bandH);
    const win = S.window; if (win && !S.transition) { g.strokeStyle = '#ffffff55'; g.setLineDash([2, 2]); g.strokeRect(X(win.earliest), bandY - 1, Math.max(2, X(win.latest) - X(win.earliest)), bandH + 2); g.setLineDash([]); }
  }
  const pos = d.pos(now); g.fillStyle = '#fff'; g.fillRect(X(pos) - 1, bandY - 2, 2, bandH + 4);
  if (isCur) {
    g.font = '11px system-ui, sans-serif'; g.textAlign = 'center';
    for (const { m, chosen } of momentsFor(d).reverse()) {
      const x = X(m.aTime), left = d.timeAt(m.aTime) - now, beat = 60 / (d.effBpm() || 120);
      let scale = 1;
      if (chosen && left > 0 && left < 16 * beat) { const ph = (left / beat) % 1; scale = 1 + 0.35 * Math.max(0, 1 - ph * 4); }   // pulse on each beat, last 4 bars
      g.globalAlpha = chosen ? 1 : 0.35;
      if (chosen) { g.shadowColor = '#ffcf5c'; g.shadowBlur = 10; }
      g.font = `${Math.round(11 * scale)}px system-ui, sans-serif`; g.fillText(MOVES[m.type].icon, x, bandY - 3);
      g.shadowBlur = 0;
      if (chosen && left > 0) { g.font = '8px DM Mono, monospace'; g.fillStyle = '#ffcf5c'; g.fillText(fmt(left), clamp(x, 14, w - 14), 8); g.fillStyle = '#fff'; }
    }
    g.globalAlpha = 1; g.textAlign = 'left';
  }
  const tr = S.transition, t = S.tentative;
  const incoming = tr?.to === d ? tr.m : (t && d.track === t.c ? t.m : null);
  if (incoming) { const x = X(incoming.bOffset); g.fillStyle = '#a78bfa'; g.fillRect(x - 1, bandY - 4, 2, bandH + 6); g.font = '8px DM Mono, monospace'; g.fillText('IN', x + 3, bandY - 3); }
}
function drawTimeline(now) {
  const [g, w, h] = fit($('#timeline')); g.clearRect(0, 0, w, h);
  const H = S.history, rw = S.runway?.eta && S.runway.path ? S.runway : null, past = 180, future = rw ? Math.max(60, Math.min(420, rw.eta.at - now + 30)) : 0;
  const span = past + future, X = t => (t - (now - past)) / span * w, pad = 14;
  $('#runwayLabel').textContent = rw ? ' · REQUEST RUNWAY AHEAD' : '';
  if (!H.length) { g.fillStyle = '#55545e'; g.font = '10px DM Mono, monospace'; g.fillText('Tempo and crossfade appear here once the mix is playing', 10, h / 2); return; }
  for (const [key, col] of [['ga', '#d3ff6730'], ['gb', '#a78bfa30']]) {
    g.beginPath(); g.moveTo(X(H[0].t), h);
    for (const s of H) g.lineTo(X(s.t), h - s[key] * (h - pad));
    g.lineTo(X(H[H.length - 1].t), h); g.closePath(); g.fillStyle = col; g.fill();
  }
  const vals = H.flatMap(s => [s.a, s.b]).filter(Boolean).concat(rw ? rw.eta.steps.map(s => s.bpm) : []);
  let lo = vals.length ? Math.min(...vals) : 100, hi = vals.length ? Math.max(...vals) : 130;
  const c = (lo + hi) / 2, r = Math.max(3, (hi - lo) / 2 + 1); lo = c - r; hi = c + r;
  const Y = b => pad + (1 - (b - lo) / (hi - lo)) * (h - 2 * pad);
  g.font = '9px DM Mono, monospace'; g.fillStyle = '#77768088';
  for (const b of [lo + r * 0.2, c, hi - r * 0.2]) { g.fillRect(0, Y(b), w, 1); g.fillText(b.toFixed(1), 4, Y(b) - 3); }
  for (const [key, col] of [['a', '#d3ff67'], ['b', '#a78bfa']]) {
    g.beginPath(); let pen = false;
    for (const s of H) { if (s[key] == null) { pen = false; continue; } const x = X(s.t), y = Y(s[key]); pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
    g.strokeStyle = col; g.lineWidth = 2; g.stroke();
  }
  for (const e of S.events) { const x = X(e.t); if (x < 0 || x > w) continue; g.fillStyle = '#ffcf5c'; g.fillRect(x, 0, 1, h); g.fillText(e.label, x + 3, 10); }
  if (rw) {   // dotted runway: tempo steps from now to the request's arrival
    const steps = rw.eta.steps, n = steps.length, t1 = rw.eta.at;
    g.strokeStyle = '#ffcf5c'; g.setLineDash([3, 4]); g.lineWidth = 1.5; g.beginPath();
    steps.forEach((s, i) => { const ta = now + (t1 - now) * (i / Math.max(1, n - 1)), x = X(ta), y = Y(s.bpm); i ? (g.lineTo(x, g._y), g.lineTo(x, y)) : g.moveTo(X(now), y); g._y = y; });
    g.lineTo(X(t1 + 20), g._y); g.stroke(); g.setLineDash([]);
    g.fillStyle = '#ffcf5c'; g.fillText(`request ~${fmt(t1 - now)}`, Math.min(w - 90, X(t1) + 3), Y(steps[n - 1].bpm) - 4);
    g.fillStyle = '#ffffff22'; g.fillRect(X(now), 0, 1, h);
  }
}
export function drawEnergy() {
  const cv = $('#energyChart'); if (!S.plan) return;
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const cur = S.plan.energyCurve, n = cur.length, X = i => 10 + i / (n - 1) * (w - 20), Y = e => h - 12 - e * (h - 24);
  g.strokeStyle = '#ffffff55'; g.setLineDash([4, 4]); g.beginPath(); cur.forEach((e, i) => i ? g.lineTo(X(i), Y(e)) : g.moveTo(X(i), Y(e))); g.stroke(); g.setLineDash([]);
  g.fillStyle = '#d3ff67'; g.strokeStyle = '#d3ff67'; g.beginPath();
  S.playedLog.forEach((p, i) => { const x = X(Math.min(i, n - 1)), y = Y(p.energy); i ? g.lineTo(x, y) : g.moveTo(x, y); }); g.stroke();
  S.playedLog.forEach((p, i) => { g.beginPath(); g.arc(X(Math.min(i, n - 1)), Y(p.energy), 3.5, 0, 7); g.fill(); });
  g.fillStyle = '#77768088'; g.font = '9px DM Mono, monospace'; g.fillText('slot 1', 8, h - 1); g.fillText(`slot ${n}`, w - 40, h - 1);
}
function drawSpectrum(now) {
  const cv = $('#spectrum'); if (!cv.offsetParent) return;
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const data = new Uint8Array(S.analyser.frequencyBinCount); S.analyser.getByteFrequencyData(data);
  const pulse = S.flash && now >= S.flash.t ? Math.max(0, 1 - (now - S.flash.t) / 0.45) : 0;
  const N = 96, cx = w / 2, cy = h / 2, r0 = 102 + pulse * 12;
  for (let i = 0; i < N; i++) {
    const v = data[Math.floor(Math.pow(i / N, 1.7) * data.length * 0.7)] / 255, a = i / N * Math.PI * 2 - Math.PI / 2, len = 3 + v * 30 + pulse * 10;
    g.strokeStyle = pulse > 0 ? `rgba(167,139,250,${0.4 + 0.6 * pulse})` : `hsla(${80 + i / N * 180},90%,70%,${0.25 + v * 0.75})`; g.lineWidth = 2.5;
    g.beginPath(); g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0); g.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len)); g.stroke();
  }
}
export { targetFor, liveCtx };

// ---------------------------------------------------------------- Blend Stage: the next / current transition, drawn big
function faderAt(events, deck, t, start) {
  let v = deck === 'A' ? 1 : 0, pt = start, pv = v;
  for (const e of events) {
    if (e.deck !== deck || e.param !== 'fader') continue;
    if (e.t <= t) { v = pv = e.value; pt = e.t; continue; }
    if (e.kind === 'set') break;
    const x = Math.max(0, Math.min(1, (t - pt) / Math.max(1e-3, e.t - pt)));
    if (e.kind === 'curve') return e.value > pv ? pv + (e.value - pv) * Math.sin(x * Math.PI / 2) : e.value + (pv - e.value) * Math.cos(x * Math.PI / 2);
    return pv + (e.value - pv) * x;
  }
  return v;
}
function plannedBlend(now) {
  const tr = S.transition;
  if (tr) return { m: tr.m, events: tr.events, T: tr.T, startAt: tr.startAt, end: tr.end, A: tr.from, Bc: tr.c, locked: true };
  const t = S.tentative, A = S.current;
  if (!t || !A?.anchor || !A.track) return null;
  const effA = A.effBpm(now) || A.track.an.bpm, T = A.timeAt(t.m.aTime), rec = recipeFor(t.m);
  return { m: t.m, events: compileRecipe(rec, T, effA), T, startAt: T - rec.leadInBeats * 60 / effA, end: T + rec.endBeat * 60 / effA, A, Bc: t.c, locked: false };
}
function drawBlendStage(now) {
  const cv = $('#blendCanvas'); if (!cv) return;
  const [g, w, h] = fit(cv); g.clearRect(0, 0, w, h);
  const p = S.started ? plannedBlend(now) : null, stage = $('#blendStage');
  if (!p) {
    $('#bsTitle').textContent = 'NEXT BLEND'; $('#bsMove').textContent = S.started ? 'choosing the next song and the moment…' : 'press PLAY MIX';
    $('#bsCount').textContent = '—'; $('#bsA').textContent = S.current?.track?.title || '—'; $('#bsB').textContent = S.next?.title || '—';
    stage.className = 'blend-stage';
    g.fillStyle = '#55545e'; g.font = '11px DM Mono, monospace'; g.fillText('The blend shows here: song A fading out, song B fading in, the switch beat in the middle.', 12, h / 2 + 4);
    return;
  }
  const blending = now >= p.startAt && now < p.end, done = now >= p.end;
  stage.className = `blend-stage ${p.locked ? 'locked' : 'tentative'}${blending ? ' live' : ''}`;
  $('#bsTitle').textContent = blending ? 'BLENDING NOW' : p.locked ? 'BLEND LOCKED' : 'NEXT BLEND';
  $('#bsMove').textContent = `${MOVES[p.m.type].icon} ${MOVES[p.m.type].label}${p.m.type === 'wordEcho' ? ` on '${p.m.meta.word}'` : ''} · ${p.m.pointLabel || ''}`;
  $('#bsCount').textContent = now < p.startAt ? `starts in ${fmt(p.startAt - now)}` : now < p.T ? `switch in ${fmt(p.T - now)}` : done ? 'done' : 'handing over…';
  $('#bsA').textContent = p.A.track?.title || '—'; $('#bsB').textContent = p.Bc.title;
  const pad = Math.max(2, (p.end - p.startAt) * 0.12), t0 = p.startAt - pad, t1 = p.end + pad, X = t => (t - t0) / (t1 - t0) * w;
  const top = 16, bot = h - 14, Y = v => bot - v * (bot - top);
  const beat = 60 / ((p.A.effBpm && p.A.effBpm(now)) || 120);
  for (let k = Math.ceil((t0 - p.T) / beat); p.T + k * beat <= t1; k++) { g.fillStyle = k % 4 === 0 ? '#ffffff22' : '#ffffff0a'; g.fillRect(X(p.T + k * beat), top, 1, bot - top); }
  const vol = (deck, t) => deck === 'B' && t < p.startAt ? 0 : faderAt(p.events, deck, t, p.startAt);
  for (const [deck, col] of [['A', '#d3ff67'], ['B', '#a78bfa']]) {
    g.beginPath(); g.moveTo(0, bot);
    for (let x = 0; x <= w; x += 2) g.lineTo(x, Y(vol(deck, t0 + x / w * (t1 - t0))));
    g.lineTo(w, bot); g.closePath(); g.fillStyle = col + (deck === 'A' ? '33' : '40'); g.fill();
    g.beginPath();
    for (let x = 0; x <= w; x += 2) { const y = Y(vol(deck, t0 + x / w * (t1 - t0))); x ? g.lineTo(x, y) : g.moveTo(x, y); }
    g.strokeStyle = col; g.lineWidth = 2.5; g.stroke();
  }
  g.font = '9px DM Mono, monospace';
  const tick = (t, label, col) => { const x = X(t); g.fillStyle = col; g.fillRect(x - 1, top - 4, 2, bot - top + 4); g.fillText(label, Math.min(w - 70, x + 4), top + 6); };
  tick(p.startAt, 'B IN', '#a78bfa'); tick(p.T, '★ SWITCH', '#ffcf5c'); tick(p.end, 'DONE', '#8d8b96');
  g.fillStyle = '#d3ff67'; g.fillText('A volume', 6, bot + 11); g.fillStyle = '#a78bfa'; g.fillText('B volume', 70, bot + 11);
  if (now >= t0 && now <= t1) {
    const x = X(now); g.fillStyle = '#fff'; g.fillRect(x - 1, 0, 2, h);
    g.beginPath(); g.arc(x, Y(vol('A', now)), 4, 0, 7); g.fillStyle = '#d3ff67'; g.fill();
    if (now >= p.startAt) { g.beginPath(); g.arc(x, Y(vol('B', now)), 4, 0, 7); g.fillStyle = '#a78bfa'; g.fill(); }
  } else if (now < t0) { g.fillStyle = '#ffffffaa'; g.font = '10px DM Mono, monospace'; g.fillText(`now ▸ blend starts in ${fmt(p.startAt - now)}`, w - 220, bot + 11); }
}

// ---------------------------------------------------------------- live FX panel
function updateFx(now) {
  const on = new Set(activeFx(now).map(f => f.name));
  document.querySelectorAll('[data-fx]').forEach(b => b.classList.toggle('on', on.has(b.dataset.fx)));
  const nx = upcomingFx(now), el = $('#fxNext');
  if (on.size) el.textContent = `FX now: ${[...on].map(n => FX_LIST[n].label).join(' + ')}`;
  else if (nx) el.textContent = `Next FX: ${FX_LIST[nx.name].label} in ${fmt(nx.t0 - now)}`;
  else el.textContent = S.fx?.auto ? 'Auto FX: waiting for the next musical moment…' : 'Auto FX off: plain song (buttons still work)';
  $('#fxPanel').classList.toggle('live', on.size > 0);
}
