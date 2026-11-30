// Late-bound callbacks so data modules (crate, brain) can poke the UI without import cycles.
const h = {};
export const register = o => Object.assign(h, o);
const call = (name, ...a) => h[name]?.(...a);
export const libraryChanged = () => call('libraryChanged');
export const crateChanged = () => call('crateChanged');
export const candidateReady = c => call('candidateReady', c);
export const targetBpm = () => call('targetBpm') ?? null;
export const decksChanged = () => call('decksChanged');
export const logDecision = (...a) => call('logDecision', ...a);
export const historyChanged = () => call('historyChanged');
export const requestsChanged = () => call('requestsChanged');
export const text = () => call('text');
