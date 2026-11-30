// Analysis Web Worker: keeps the heavy DSP off the UI thread.
import { analyzeSignal } from './analysis-core.js';

self.onmessage = e => {
  const { id, mono, sr, opts } = e.data;
  try {
    const an = analyzeSignal(mono, sr, opts || {});
    self.postMessage({ id, an }, [an.wave.buffer, an.waveLow.buffer]);
  } catch (error) {
    self.postMessage({ id, error: error.message || String(error) });
  }
};
