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
