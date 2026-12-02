// Recipe Engine: every transition is data, a list of automation steps measured in A's beats from the switch
// point (beat 0). One generic player turns the list into Web Audio automation on the decks.
// step = [beat, deck ('A'|'B'), param, value, kind ('set'|'ramp'|'exp'|'curve')]
// 'ramp' / 'exp' / 'curve' run from the previous step on the same deck+param (or from the reset at "now").
// 'curve' is an equal-power fade. param 'loop' starts (value = beats) a loop roll on that deck.

export const MOVES = {
  wordEcho: { label: 'Word Echo', icon: '💬', priority: 6 },
  dropSwap: { label: 'Drop Swap', icon: '⚡', priority: 5 },
  beatLock: { label: 'Beat Lock', icon: '🔒', priority: 4 },
  phraseBlend: { label: 'Phrase Blend', icon: '≋', priority: 3 },
  echoOut: { label: 'Echo Out', icon: '◌', priority: 2 },
  filterCut: { label: 'Filter Cut', icon: '⌁', priority: 1 },
};

export const RECIPES = {
  beatLock: ({ lead = 16 }) => {
    const n = lead, h = n / 2;
    return {
      leadInBeats: n, endBeat: h, echoBeats: 1, steps: [
        [-n, 'B', 'fader', 0, 'set'], [-n, 'B', 'bass', -26, 'set'], [-n, 'B', 'mid', -8, 'set'],
        [-h, 'B', 'fader', 0.9, 'ramp'],                                   // B drums rise under A
        [0, 'A', 'bass', -26, 'set'], [0, 'B', 'bass', 0, 'set'],          // hard bass swap ON the one
        [0, 'A', 'hp', 300, 'set'], [h, 'A', 'hp', 1200, 'exp'],           // A's melody filters away
        [h, 'B', 'mid', 0, 'ramp'], [h, 'B', 'fader', 1, 'ramp'],
        [0, 'A', 'fader', 1, 'set'], [h, 'A', 'fader', 0, 'ramp'],
      ],
    };
  },
  wordEcho: ({ wordBeat = -2 }) => {
    const wb = Math.min(-0.5, wordBeat), fadeFrom = Math.min(wb + 1, -0.25);
    return {
      leadInBeats: 0, endBeat: 8, echoBeats: 1, steps: [
        [wb - 0.25, 'A', 'echoSend', 0.8, 'set'],                           // the word A sings goes into the echo
        [fadeFrom, 'A', 'fader', 1, 'set'], [0, 'A', 'fader', 0, 'ramp'],   // A gone by the bar line
        [0, 'B', 'fader', 0.3, 'set'], [0.5, 'B', 'fader', 1, 'curve'],                   // B blooms in (its word stays clear)
        [0, 'B', 'hp', 400, 'set'], [4, 'B', 'hp', 20, 'exp'],                            // thin first, full by the next bar
        [8, 'A', 'echoSend', 0, 'set'],                                    // tail rings ~2 bars
      ],
    };
  },
  dropSwap: () => ({
    leadInBeats: 0, endBeat: 1, echoBeats: 1, steps: [
      [-1, 'A', 'hp', 10, 'set'], [0, 'A', 'hp', 2000, 'exp'],             // last beat of the build thins out
      [0, 'A', 'fader', 0, 'set'], [0, 'B', 'fader', 1, 'set'],            // B's drop on the one
    ],
  }),
  echoOut: () => ({
    leadInBeats: 0, endBeat: 8, echoBeats: 1, steps: [
      [-4, 'A', 'echoSend', 0, 'set'], [-2, 'A', 'echoSend', 0.9, 'ramp'],               // the echo swells in, no jump
      [-4, 'A', 'fader', 1, 'set'], [0, 'A', 'fader', 0, 'curve'],                       // A melts into its echo
      [-4, 'A', 'hp', 10, 'set'], [0, 'A', 'hp', 400, 'exp'],                            // ...thinning out
      [-1, 'A', 'loop', 1, 'set'],                                                       // last beat repeats as a roll
      [0, 'B', 'fader', 0, 'set'], [2, 'B', 'fader', 1, 'curve'],                        // B rises over 2 beats
      [0, 'B', 'hp', 300, 'set'], [4, 'B', 'hp', 20, 'exp'],                             // and opens from thin to full
      [8, 'A', 'echoSend', 0, 'set'],
    ],
  }),
  phraseBlend: ({ L = 32 }) => {
    const h = L / 2;
    return {
      leadInBeats: h, endBeat: h, echoBeats: 1, steps: [
        [-h, 'B', 'fader', 0, 'set'], [-h, 'B', 'bass', -26, 'set'], [0, 'B', 'fader', 1, 'curve'], [0, 'B', 'bass', 0, 'set'],
        [-h, 'B', 'mid', -10, 'set'], [-h / 2, 'B', 'mid', -10, 'set'], [0, 'B', 'mid', 0, 'ramp'],   // hats first, then melody
        [0, 'A', 'bass', -26, 'set'],                                                                // bass swap on the one
        [0, 'A', 'mid', 0, 'set'], [h / 2, 'A', 'mid', -9, 'ramp'],                                  // A's vocal tucks under B's
        [0, 'A', 'high', 0, 'set'], [h, 'A', 'high', -12, 'ramp'],
        [-h, 'A', 'fader', 1, 'set'], [0, 'A', 'fader', 0.8, 'ramp'], [h, 'A', 'fader', 0, 'curve'],   // headroom: no bump at the swap
      ],
    };
  },
  filterCut: () => ({
    leadInBeats: 0, endBeat: 8, echoBeats: 1, steps: [
      [-8, 'A', 'hp', 10, 'set'], [0, 'A', 'hp', 1800, 'exp'], [-8, 'A', 'fader', 1, 'set'], [0, 'A', 'fader', 0, 'curve'],
      [-2, 'A', 'echoSend', 0, 'set'], [-1, 'A', 'echoSend', 0.8, 'ramp'], [8, 'A', 'echoSend', 0, 'set'],   // tail covers the change
      [0, 'B', 'fader', 0, 'set'], [2, 'B', 'fader', 1, 'curve'], [0, 'B', 'hp', 300, 'set'], [4, 'B', 'hp', 20, 'exp'],
    ],
  }),
};
export const recipeFor = m => RECIPES[m.type]({ lead: m.lead, L: m.meta?.L, wordBeat: m.meta?.wordBeat });

// steps -> timed events. T = context time of beat 0, effA = A's effective BPM (beat -> clock with A's grid)
export function compileRecipe(recipe, T, effA) {
  return recipe.steps.map(([beat, deck, param, value, kind]) => ({ t: T + beat * 60 / effA, beat, deck, param, value, kind }))
    .sort((a, b) => a.t - b.t || a.beat - b.beat);
}
const equalPower = (from, to, n = 64) => {
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) { const x = i / (n - 1); a[i] = to > from ? from + (to - from) * Math.sin(x * Math.PI / 2) : to + (from - to) * Math.cos(x * Math.PI / 2); }
  return a;
};
// decks: { A, B } objects exposing param(name) -> AudioParam, neutral(name, deckKey) and loopRoll(t, beats, until)
export function applyRecipe(events, decks, now, endTime) {
  const groups = new Map();
  for (const e of events) { const k = `${e.deck}.${e.param}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(e); }
  for (const [k, evs] of groups) {
    const [dn, name] = k.split('.'), deck = decks[dn];
    if (name === 'loop') { for (const e of evs) if (e.value > 0) deck.loopRoll(Math.max(e.t, now + 0.005), e.value, endTime); continue; }
    const p = deck.param(name);
    let prevT = now, prevV = deck.neutral(name, dn);
    for (const e of evs) {
      const t = Math.max(e.t, now + 0.002);
      if (e.kind === 'set') p.setValueAtTime(e.value, t);
      else if (e.kind === 'ramp') p.linearRampToValueAtTime(e.value, t);
      else if (e.kind === 'exp') p.exponentialRampToValueAtTime(Math.max(1e-3, e.value), t);
      else if (e.kind === 'curve') {
        const dur = t - prevT;
        if (dur > 0.02) { try { p.setValueCurveAtTime(equalPower(prevV, e.value), prevT, dur); } catch { p.linearRampToValueAtTime(e.value, t); } }
        else p.setValueAtTime(e.value, t);
      }
      prevT = t; prevV = e.value;
    }
  }
}
