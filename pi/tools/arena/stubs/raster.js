const UNITS = Math.max(6, Math.min(3200, Number(process.env.LOTUS_BLE_INTERVAL_UNITS) || 12));
export const NOMINAL_PERIOD_MS = UNITS * 1.25;
export function rasterNoteWrite() {} export function attachRaster() {} export function detachRaster() {}
export function isRasterLocked() { return false; } export function getRasterPeriodMs() { return NOMINAL_PERIOD_MS; }
export function nextRasterEventAt(now, guardMs) { const P = NOMINAL_PERIOD_MS; let t = Math.ceil(now / P) * P; if (t - now < guardMs) t += P; return t; }
export function getRasterStats() { return { locked: false, periodMs: NOMINAL_PERIOD_MS, jitterMs: 0, events: 0, ageMs: 0, w2n: { n: 0, p50Ms: 0, p90Ms: 0, maxMs: 0 } }; }
export function resetRasterWindow() {}
