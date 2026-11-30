export const writeBuf = Buffer.alloc(9), brightBuf = Buffer.alloc(9), brightMaxBuf = Buffer.alloc(9), powerOnBuf = Buffer.alloc(9), powerOffBuf = Buffer.alloc(9);
export async function sendPower() { return 'sent'; }
let gamma = 1.6; export function setDimmingGamma(v) { gamma = v; } export function getDimmingGamma() { return gamma; }
let lease = 0; export function getSlotLeaseMs() { return lease; } export function setSlotLeaseMs(ms) { lease = ms; }
export function resetLastSent() {} export function clearQueuedWrite() {} export function hasQueuedWrite() { return false; } export function flushQueuedWriteNow() {}
let last = null; export function getLastSent() { return last; }
export function getSentGapStats() { return { n: 0, medianMs: 0, p90Ms: 0, p99Ms: 0, ratio: 0, meanMs: 0 }; }
export function startKeepAlive() {} export function stopKeepAlive() {}
globalThis.__sent = globalThis.__sent || [];
export function sendToBLE(r, g, b, brightness) { last = { r, g, b, brightness, pct: brightness }; globalThis.__sent.push(performance.now(), r, g, b, brightness); return 'sent'; }
export function setIdleColor() {}
export function getWriteDiag() { return {}; }
