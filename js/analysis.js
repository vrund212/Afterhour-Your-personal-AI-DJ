// Main-thread side of analysis: decode (Web Audio), analyse in the worker, cache results on the server.
import { ANALYSIS_VERSION, toJSON, fromJSON } from './analysis-core.js';

const SR = 22050;
let worker = null, seq = 0;
const pending = new Map();
function getWorker() {
  if (worker) return worker;
  worker = new Worker(new URL('./analysis-worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = e => { const { id, an, error } = e.data, p = pending.get(id); pending.delete(id); if (!p) return; error ? p.reject(Error(error)) : p.resolve(an); };
  worker.onerror = e => { for (const p of pending.values()) p.reject(Error(e.message || 'analysis worker failed')); pending.clear(); worker = null; };
  return worker;
}

export async function decodeMono(bytes) {
  const buf = await new OfflineAudioContext(1, 1, SR).decodeAudioData(bytes.slice(0));
  const c0 = buf.getChannelData(0), mono = new Float32Array(c0.length);
  if (buf.numberOfChannels > 1) { const c1 = buf.getChannelData(1); for (let i = 0; i < mono.length; i++) mono[i] = (c0[i] + c1[i]) * 0.5; }
  else mono.set(c0);
  return { mono, sr: buf.sampleRate };
}
export function analyzeInWorker(mono, sr, opts) {
  const id = ++seq;
  return new Promise((resolve, reject) => { pending.set(id, { resolve, reject }); getWorker().postMessage({ id, mono, sr, opts }, [mono.buffer]); });
}
export async function loadCached(key) {
  if (!key) return null;
  try {
    const r = await fetch(`/api/analysis/${key}`); if (!r.ok) return null;
    const o = await r.json(); return o.version === ANALYSIS_VERSION ? fromJSON(o) : null;
  } catch { return null; }
}
export function saveCached(key, an) {
  if (!key) return;
  fetch(`/api/analysis/${key}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(toJSON(an)) }).catch(() => { });
}
// analyse once: the cache is keyed by song id (catalogs) or file hash (your own files)
export async function analyze(bytes, opts, key) {
  const hit = await loadCached(key);
  if (hit) return { an: hit, cached: true };
  const { mono, sr } = await decodeMono(bytes);
  const an = await analyzeInWorker(mono, sr, opts);
  saveCached(key, an);
  return { an, cached: false };
}
export async function sha1Hex(bytes) {
  const d = await crypto.subtle.digest('SHA-1', bytes);
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('').slice(0, 20);
}
