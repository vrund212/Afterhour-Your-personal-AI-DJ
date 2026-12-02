// VIBE mode: an audio-reactive skin over the DJ booth. Everything here is decoration driven by the live mix:
//  * WebGL background: neon plasma in the playing deck's colour, beat rings, a synthwave floor, a vortex while blending
//  * particles: beat bursts from the playing deck, phrase shockwaves, confetti + a giant move title on each switch,
//    flash + shake on drops, sparkles following the cursor
//  * CSS variables (--beat, --bass, --level, --vibe-a/b) that make glows, the vinyl decks and the cover pulse
// Toggle with the VIBE button (saved in the browser). Respects prefers-reduced-motion.
import { S } from './state.js';
import { MOVES } from './recipes.js';

const KEY = 'dj.vibe', reduce = matchMedia('(prefers-reduced-motion: reduce)').matches;
const COL = { A: [0.83, 1.0, 0.40], B: [0.65, 0.55, 0.98] };   // deck colours (lime, purple) as RGB 0..1
const css = c => `rgb(${c.map(v => Math.round(v * 255)).join(',')})`;
let on = localStorage.getItem(KEY) !== '0';
let gl = null, prog = null, uni = {}, bg, fx, g2, hype, ticker, eq, freq = null;
const V = { bass: 0, mid: 0, high: 0, level: 0, beat: 0, flash: 0, warp: 0, mix: 0, lastBeat: null, lastT: 0, section: null, shake: 0 };
const parts = [], rings = [];

// ---------------------------------------------------------------- setup
export function initVibe() {
  bg = Object.assign(document.createElement('canvas'), { id: 'vibeBg' });
  fx = Object.assign(document.createElement('canvas'), { id: 'vibeFx' });
  hype = Object.assign(document.createElement('div'), { id: 'vibeHype' });
  document.body.prepend(bg); document.body.append(fx, hype);
  g2 = fx.getContext('2d');
  initGL();
  // top bar: ticker + equaliser + toggle
  const top = document.querySelector('.top-actions');
  ticker = Object.assign(document.createElement('div'), { className: 'vibe-ticker', innerHTML: '<span></span>' });
  document.querySelector('.topbar').insertBefore(ticker, top);
  eq = Object.assign(document.createElement('span'), { className: 'vibe-eq', innerHTML: '<i></i><i></i><i></i><i></i><i></i>' });
  document.querySelector('#livePill').prepend(eq);
  const btn = Object.assign(document.createElement('button'), { className: 'vibe-toggle', title: 'Audio-reactive visuals on/off' });
  btn.onclick = () => { on = !on; localStorage.setItem(KEY, on ? '1' : '0'); apply(btn); if (on) burst(innerWidth / 2, innerHeight / 3, 80, [COL.A, COL.B], 9); };
  top.prepend(btn); apply(btn);
  // cursor sparkles
  let lastM = 0;
  addEventListener('pointermove', e => { const n = performance.now(); if (!on || reduce || n - lastM < 30) return; lastM = n; spark(e.clientX, e.clientY); });
  addEventListener('pointerdown', e => { if (on && !reduce) burst(e.clientX, e.clientY, 14, [COL.A, COL.B], 4); });
  // cards rise in as you scroll
  const io = new IntersectionObserver(es => es.forEach(e => e.isIntersecting && e.target.classList.add('in')), { threshold: 0.08 });
  document.querySelectorAll('.card, .deck-card, .transition-card, .blend-stage, .fx-panel, .mix-strip, .welcome').forEach(el => { el.classList.add('reveal'); io.observe(el); });
  addEventListener('resize', size); size();
  requestAnimationFrame(loop);
}
function apply(btn) {
  document.body.classList.toggle('vibe', on);
  btn.innerHTML = on ? '✦ VIBE <b>ON</b>' : '✧ VIBE <b>OFF</b>';
}
function size() {
  const dpr = Math.min(devicePixelRatio || 1, 2), s = reduce ? 0.35 : 0.5;   // the background renders at half resolution
  bg.width = Math.ceil(innerWidth * s); bg.height = Math.ceil(innerHeight * s);
  fx.width = Math.ceil(innerWidth * dpr); fx.height = Math.ceil(innerHeight * dpr);
  g2.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (gl) gl.viewport(0, 0, bg.width, bg.height);
}

// ---------------------------------------------------------------- WebGL background
const FRAG = `precision highp float;
uniform vec2 r; uniform float t, bass, mid, high, beat, flash, warp, mixv; uniform vec3 ca, cb;
float h(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float n(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3. - 2. * f);
  return mix(mix(h(i), h(i + vec2(1., 0.)), f.x), mix(h(i + vec2(0., 1.)), h(i + vec2(1., 1.)), f.x), f.y); }
float fbm(vec2 p){ float v = 0., a = .5; for (int i = 0; i < 5; i++) { v += a * n(p); p = p * 2.03 + vec2(1.7, 9.2); a *= .5; } return v; }
void main(){
  vec2 uv = (gl_FragCoord.xy - .5 * r) / r.y;
  float d0 = length(uv), tt = t * .07;
  float ang = warp * 2.2 * exp(-d0 * 1.4) + .15 * sin(t * .1);            // vortex while two songs blend
  uv = mat2(cos(ang), -sin(ang), sin(ang), cos(ang)) * uv;
  vec2 q = vec2(fbm(uv * 1.5 + tt), fbm(uv * 1.5 - tt + 3.1));
  float f = fbm(uv * 2.1 + q * (1.5 + bass * 1.8) + tt * 2.);
  vec3 col = mix(ca, cb, clamp(mixv + (q.x - .5) * .9, 0., 1.));
  vec3 alt = mix(cb, ca, clamp(mixv + (q.y - .5) * .9, 0., 1.));
  vec3 c = mix(col, alt, smoothstep(.3, .8, f)) * pow(f, 2.) * (.45 + bass * 1.1 + mid * .3);
  float d = length(uv);
  c += col * smoothstep(.025, 0., abs(d - (1. - beat) * 1.3)) * beat * .9;   // ring on every beat
  c += col * smoothstep(.015, 0., abs(d - (1. - beat) * .75)) * beat * .4;
  c += col * .06 / (d * d * 5. + .25) * (.25 + bass * 1.3);                 // core glow
  if (uv.y < -.12) {                                                        // synthwave floor
    float y = -uv.y; vec2 g = vec2(uv.x / y, 1. / y + t * (.5 + bass * 1.2));
    vec2 gl = abs(fract(g * vec2(1.6, .8)) - .5);
    float line = smoothstep(.07, 0., min(gl.x, gl.y) * y * 2.5);
    c += alt * line * .28 * smoothstep(.12, .7, y) * (.6 + beat * .8);
  }
  c += vec3(step(.9965, h(floor(gl_FragCoord.xy / 1.5) + floor(t * 7.)))) * (.15 + high * 1.2);   // sparkle on the hats
  c += flash * mix(col, vec3(1.), .4) * .55;
  c *= 1. - .6 * d * d;
  c += (h(gl_FragCoord.xy + fract(t)) - .5) * .025;
  gl_FragColor = vec4(c, 1.);
}`;
function initGL() {
  gl = bg.getContext('webgl', { antialias: false, alpha: false, preserveDrawingBuffer: false });
  if (!gl) return;
  const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw Error(gl.getShaderInfoLog(s)); return s; };
  try {
    prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, 'attribute vec2 p; void main(){ gl_Position = vec4(p, 0., 1.); }'));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG)); gl.linkProgram(prog); gl.useProgram(prog);
  } catch (e) { console.warn('vibe: WebGL background off', e); gl = null; return; }
  const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
  const loc = gl.getAttribLocation(prog, 'p'); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
  for (const u of ['r', 't', 'bass', 'mid', 'high', 'beat', 'flash', 'warp', 'mixv', 'ca', 'cb']) uni[u] = gl.getUniformLocation(prog, u);
}

// ---------------------------------------------------------------- particles
function burst(x, y, n, cols, speed = 6, kind = 'dot') {
  if (reduce) n = Math.ceil(n / 4);
  for (let i = 0; i < n; i++) {
    const a = Math.random() * Math.PI * 2, v = speed * (0.3 + Math.random());
    parts.push({ x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v - (kind === 'confetti' ? 3 : 0), life: 1, decay: 0.012 + Math.random() * 0.02,
      size: kind === 'confetti' ? 5 + Math.random() * 6 : 1.5 + Math.random() * 3, col: cols[i % cols.length], kind, rot: Math.random() * 6, vr: (Math.random() - 0.5) * 0.4 });
  }
  if (parts.length > 1400) parts.splice(0, parts.length - 1400);
}
function spark(x, y) { parts.push({ x, y, vx: (Math.random() - 0.5) * 1.5, vy: (Math.random() - 0.5) * 1.5 - 0.6, life: 1, decay: 0.035, size: 1.5 + Math.random() * 2.5, col: Math.random() < 0.5 ? COL.A : COL.B, kind: 'dot' }); }
function ring(x, y, col, max = 260, w = 3) { rings.push({ x, y, r: 10, max, col, w, life: 1 }); }
function drawParticles() {
  g2.clearRect(0, 0, innerWidth, innerHeight);
  g2.globalCompositeOperation = 'lighter';
  for (let i = rings.length - 1; i >= 0; i--) {
    const o = rings[i]; o.r += (o.max - o.r) * 0.08 + 2; o.life -= 0.022;
    if (o.life <= 0) { rings.splice(i, 1); continue; }
    g2.strokeStyle = css(o.col); g2.globalAlpha = o.life * 0.8; g2.lineWidth = o.w * o.life + 0.5;
    g2.beginPath(); g2.arc(o.x, o.y, o.r, 0, Math.PI * 2); g2.stroke();
  }
  for (let i = parts.length - 1; i >= 0; i--) {
    const p = parts[i]; p.x += p.vx; p.y += p.vy; p.vx *= 0.975; p.vy = p.vy * 0.975 + (p.kind === 'confetti' ? 0.12 : 0.01); p.life -= p.decay;
    if (p.life <= 0 || p.y > innerHeight + 20) { parts.splice(i, 1); continue; }
    g2.globalAlpha = Math.min(1, p.life * 1.4); g2.fillStyle = css(p.col);
    if (p.kind === 'confetti') { p.rot += p.vr; g2.save(); g2.translate(p.x, p.y); g2.rotate(p.rot); g2.fillRect(-p.size / 2, -p.size / 4, p.size, p.size / 2); g2.restore(); }
    else { g2.beginPath(); g2.arc(p.x, p.y, p.size * (0.5 + p.life * 0.5), 0, Math.PI * 2); g2.fill(); }
  }
  g2.globalAlpha = 1; g2.globalCompositeOperation = 'source-over';
}

// ---------------------------------------------------------------- big moments
function showHype(text, sub, col) {
  hype.innerHTML = `<div class="h-main">${text}</div>${sub ? `<div class="h-sub">${sub}</div>` : ''}`;
  hype.style.setProperty('--hc', css(col));
  hype.classList.remove('go'); void hype.offsetWidth; hype.classList.add('go');
}
function shake(power = 1) {
  if (reduce) return;
  const m = document.querySelector('.main-area'); m.style.setProperty('--shake', power);
  m.classList.remove('vibe-shake'); void m.offsetWidth; m.classList.add('vibe-shake');
}
function center(el) { const r = el?.getBoundingClientRect(); return r && r.width ? [r.left + r.width / 2, r.top + r.height / 2] : [innerWidth / 2, innerHeight / 2]; }

// ---------------------------------------------------------------- frame loop
function loop() {
  requestAnimationFrame(loop);
  if (!on || document.hidden) return;
  const t = performance.now() / 1000, dt = Math.min(0.1, t - (V.lastT || t)); V.lastT = t;
  const ctx = S.ctx, now = ctx?.currentTime ?? 0, A = S.current, tr = S.transition;
  // ---- audio features
  let bass = 0, mid = 0, high = 0;
  if (S.analyser && ctx?.state === 'running') {
    if (!freq) freq = new Uint8Array(S.analyser.frequencyBinCount);
    S.analyser.getByteFrequencyData(freq);
    const avg = (a, b) => { let s = 0; for (let i = a; i < b; i++) s += freq[i]; return s / (b - a) / 255; };
    bass = avg(1, 6); mid = avg(10, 70); high = avg(110, 300);
  }
  const ease = (cur, target, up, down) => cur + (target - cur) * (target > cur ? up : down);
  V.bass = ease(V.bass, Math.pow(bass, 1.6), 0.5, 0.08); V.mid = ease(V.mid, mid, 0.3, 0.06); V.high = ease(V.high, high, 0.5, 0.1);
  V.level = ease(V.level, (bass + mid + high) / 3, 0.3, 0.05);
  // ---- beat from the playing deck's grid
  const an = A?.track?.an, live = A?.live && an;
  const deckKey = A?.name || 'A';
  if (live) {
    const b = (A.pos(now) - an.beatOffset) / an.beatLen, k = Math.floor(b);
    V.beat = Math.exp(-((b % 1 + 1) % 1) * 4.5);
    if (V.lastBeat !== null && k !== V.lastBeat && k >= 0) onBeat(k, A, an);
    V.lastBeat = k;
    const sec = an.sections?.find(s => A.pos(now) >= s.start && A.pos(now) < s.end);
    if (sec && V.section && sec !== V.section && (sec.type === 'drop' || sec.type === 'chorus') && V.section.type !== sec.type) {
      V.flash = 1; shake(sec.type === 'drop' ? 1.4 : 0.8);
      showHype(sec.type === 'drop' ? '⚡ DROP' : '✦ CHORUS', A.track.title, COL[deckKey]);
      burst(innerWidth / 2, innerHeight / 2, 160, [COL[deckKey], [1, 1, 1]], 12);
    }
    V.section = sec || null;
    const sp = Math.max(0.6, 4 * an.beatLen / (A.rate(now) || 1));   // vinyl: one turn every 4 beats
    document.documentElement.style.setProperty('--spin', `${sp.toFixed(2)}s`);
  } else { V.beat *= 0.9; V.lastBeat = null; V.section = null; }
  // ---- transitions: vortex while blending, explosion on the switch beat
  let mixTarget = deckKey === 'B' ? 1 : 0, warp = 0;
  if (tr && now >= tr.startAt && now < tr.end) {
    const p = Math.min(1, Math.max(0, (now - tr.startAt) / Math.max(0.1, tr.end - tr.startAt)));
    warp = Math.sin(p * Math.PI); mixTarget = tr.to.name === 'B' ? p : 1 - p;
  }
  if (tr && V.prevNow != null && V.prevNow < tr.T && now >= tr.T) onSwitch(tr);
  V.prevNow = now;
  V.mix = ease(V.mix, mixTarget, 0.05, 0.05); V.warp = ease(V.warp, warp, 0.08, 0.03);
  V.flash *= Math.pow(0.04, dt);
  // ---- CSS variables for glows, vinyl, cover pulse
  const root = document.documentElement.style;
  root.setProperty('--beat', V.beat.toFixed(3)); root.setProperty('--bass', V.bass.toFixed(3)); root.setProperty('--level', V.level.toFixed(3));
  root.setProperty('--flash', V.flash.toFixed(3));
  const mixCol = COL.A.map((a, i) => a + (COL.B[i] - a) * V.mix);
  root.setProperty('--vibe', css(mixCol));
  if (eq) [...eq.children].forEach((b, i) => { b.style.transform = `scaleY(${(0.15 + [V.bass, V.mid, V.level, V.mid, V.high][i] * 1.6 * (0.7 + 0.3 * V.beat)).toFixed(3)})`; });
  // ---- draw
  if (gl) {
    gl.uniform2f(uni.r, bg.width, bg.height); gl.uniform1f(uni.t, t);
    gl.uniform1f(uni.bass, V.bass); gl.uniform1f(uni.mid, V.mid); gl.uniform1f(uni.high, V.high);
    gl.uniform1f(uni.beat, V.beat * (live ? 1 : 0)); gl.uniform1f(uni.flash, V.flash); gl.uniform1f(uni.warp, V.warp); gl.uniform1f(uni.mixv, V.mix);
    gl.uniform3fv(uni.ca, COL.A); gl.uniform3fv(uni.cb, COL.B);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
  drawParticles();
  if (t - (V.lastTick || 0) > 1) { V.lastTick = t; updateTicker(); }
}
function onBeat(k, A, an) {
  if (reduce) return;
  const col = COL[A.name], [x, y] = center(document.querySelector(`#deck${A.name}Art`)), down = ((k % 4) + 4) % 4 === 0;
  burst(x, y, down ? 26 : 10, [col, [1, 1, 1]], down ? 5 : 3);
  if (down) ring(x, y, col, 120, 2);
  if ((((k - 4 * (an.gridPhase || 0)) % 16) + 16) % 16 === 0) { ring(innerWidth / 2, innerHeight / 2, col, Math.max(innerWidth, innerHeight) * 0.7, 4); }   // phrase line
}
function onSwitch(tr) {
  const mv = MOVES[tr.m.type], col = COL[tr.to.name];
  V.flash = 1; shake(1.2);
  showHype(`${mv.icon} ${mv.label.toUpperCase()}`, `${tr.to.track?.title || ''}${tr.m.meta?.word ? ` · on '${tr.m.meta.word}'` : ''}`, col);
  burst(innerWidth / 2, innerHeight * 0.4, 220, [col, COL.A, COL.B, [1, 0.8, 0.3], [1, 1, 1]], 14, 'confetti');
  for (let i = 0; i < 3; i++) setTimeout(() => ring(innerWidth / 2, innerHeight * 0.4, i % 2 ? COL.A : COL.B, Math.max(innerWidth, innerHeight) * 0.8, 5), i * 140);
}
function updateTicker() {
  const c = S.current?.track, nx = S.next, span = ticker.firstChild;
  const bits = c ? [`NOW ✦ ${c.title} — ${c.artist}`, `${S.current.effBpm()?.toFixed(1) || c.an.bpm.toFixed(1)} BPM`, c.key || c.an.key ? `KEY ${c.key || c.an.key}` : '', nx ? `NEXT ✦ ${nx.title}` : '', S.tentative ? `${MOVES[S.tentative.m.type].icon} ${MOVES[S.tentative.m.type].label} coming` : '']
    : ['AFTERHOURS ✦ AI DJ', 'describe the night', 'Claude picks the songs', 'blends on the beat', 'build a set to start'];
  const text = bits.filter(Boolean).join('   ✦   ');
  if (span.dataset.t !== text) { span.dataset.t = text; span.textContent = `${text}   ✦   ${text}   ✦   `; }
}
