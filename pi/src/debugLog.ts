/**
 * Felsökningsloggen: tyst vid start, slås på och av under drift med PUT /api/debug/verbose (flaggan LOTUS_DEBUG borta 12-24).
 *
 * Filosofi:
 *   - console.error → ALLTID på (riktiga fel måste synas i journald)
 *   - console.warn  → ALLTID på (men sparsamt — användaren har rate-limit på dem)
 *   - console.log   → via dlog(), bara när brytaren är på
 *
 * Hot paths (FFT-tick, BLE-write, ALSA-callback) får ALDRIG anropa console.log
 * direkt — använd dlog() istället så att produktion blir helt tyst per default.
 */

let ENABLED = false;

/** Brytaren under drift (PUT /api/debug/verbose, 2026-10-04): felsokning utan omstart. */
export function setDebugEnabled(on: boolean): void { ENABLED = on; }
export function isDebugEnabled(): boolean { return ENABLED; }

export function dlog(...args: unknown[]): void {
  if (ENABLED) console.log(...args);
}
