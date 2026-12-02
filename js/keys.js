// Camelot wheel helpers (tagged keys like "F#m" / "A minor", or the detected Camelot code from analysis).
const CAM = { C: ['8B', '5A'], G: ['9B', '6A'], D: ['10B', '7A'], A: ['11B', '8A'], E: ['12B', '9A'], B: ['1B', '10A'], 'F#': ['2B', '11A'], Gb: ['2B', '11A'], Db: ['3B', '12A'], 'C#': ['3B', '12A'], Ab: ['4B', '1A'], 'G#': ['4B', '1A'], Eb: ['5B', '2A'], 'D#': ['5B', '2A'], Bb: ['6B', '3A'], 'A#': ['6B', '3A'], F: ['7B', '4A'] };
export function camelot(k) {
  if (!k) return null;
  const s = String(k).trim();
  if (/^(1[0-2]|[1-9])[AB]$/i.test(s)) return s.toUpperCase();
  const m = s.replace(/\s*sharp/i, '#').replace(/\s*flat/i, 'b').match(/^([A-Ga-g][#b]?)\s*(major|minor|maj|min|m)?/i);
  if (!m) return null; const root = m[1][0].toUpperCase() + m[1].slice(1);
  return CAM[root]?.[/^m(in)?(or)?$/i.test(m[2] || '') ? 1 : 0] || null;
}
export function keyCompat(a, b) {
  if (!a || !b) return null; if (a === b) return 'same key';
  const na = parseInt(a), nb = parseInt(b), la = a.slice(-1), lb = b.slice(-1);
  if (na === nb) return 'relative major/minor'; const d = (na - nb + 12) % 12;
  return la === lb && (d === 1 || d === 11) ? 'adjacent on the wheel' : null;
}
// the key to use for a song: its tag, else the detected key
export const keyOf = c => c?.key || c?.an?.key || null;
// distance on the wheel in steps (0 = same / relative, 1 = adjacent)
export function keyDistance(a, b) {
  if (!a || !b) return null;
  const na = parseInt(a), nb = parseInt(b), d = Math.min((na - nb + 12) % 12, (nb - na + 12) % 12);
  return d + (a.slice(-1) !== b.slice(-1) && d ? 1 : 0);
}

// Without key lock, playing a song faster raises its key: 12 x log2(rate) semitones (~6% = one semitone).
// One semitone up is 7 steps clockwise on the Camelot wheel. detune = how far it sits between two keys.
export function shiftKey(code, rate) {
  if (!code) return { code: null, semis: 0, detune: 0 };
  const semis = 12 * Math.log2(rate || 1), n = Math.round(semis), num = parseInt(code);
  return { code: `${((num - 1 + 7 * n) % 12 + 12) % 12 + 1}${code.slice(-1)}`, semis, detune: Math.abs(semis - n) };
}
// How well key b follows key a (handbook: the Camelot moves). fit 1 = seamless, 0 = clash.
export function harmonicFit(a, b) {
  if (!a || !b) return null;
  const na = parseInt(a), nb = parseInt(b), la = a.slice(-1), lb = b.slice(-1), up = (nb - na + 12) % 12, step = Math.min(up, 12 - up);
  if (a === b) return { fit: 1, label: 'same key' };
  if (na === nb) return { fit: 0.9, label: 'relative major/minor' };
  if (la === lb && step === 1) return { fit: 0.85, label: 'one step on the wheel' };
  if (la !== lb && step === 1) return { fit: 0.55, label: 'diagonal on the wheel' };
  if (la === lb && up === 2) return { fit: 0.6, label: 'energy lift (+1 tone)', lift: true };
  if (la === lb && up === 7) return { fit: 0.5, label: 'energy boost (+1 semitone)', lift: true };
  return { fit: 0, label: 'keys clash' };
}
// keys as they will sound: each song's key moved by its playback rate; trust a detected key by its confidence
export function keyFitAt(A, rateA, B, rateB) {
  const ka = keyOf(A), kb = keyOf(B); if (!ka || !kb) return null;
  const sa = shiftKey(ka, rateA), sb = shiftKey(kb, rateB), h = harmonicFit(sa.code, sb.code);
  const trust = c => c.key ? 1 : Math.max(0, Math.min(1, ((c.an?.keyConf ?? 0.5) - 0.3) / 0.4));
  let detune = Math.abs((sa.semis - Math.round(sa.semis)) - (sb.semis - Math.round(sb.semis))); detune = Math.min(detune, 1 - detune);
  let fit = h.fit, label = h.label;
  if (detune > 0.3) { fit *= 0.5; label += ', pitched between keys'; }
  return { ...h, fit, label: `${sa.code} → ${sb.code}${sb.code !== kb ? ` (${kb} pitched)` : ''}: ${label}`, trust: Math.min(trust(A), trust(B)) };
}
