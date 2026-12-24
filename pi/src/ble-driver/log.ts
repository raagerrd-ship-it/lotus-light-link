/**
 * BLE-driver-lokal logger — håller drivern helt fristående (ingen import
 * utanför ble-driver/).
 *
 * Tyst tills en logger kopplas in med setLogger() (console.warn/error används
 * direkt i koden och är alltid på). Motorn kopplar in sin dlog (index.ts).
 */

let _override: ((...args: unknown[]) => void) | null = null;

/** Injicera valfri logger (null = tyst). */
export function setLogger(fn: ((...args: unknown[]) => void) | null): void {
  _override = fn;
}

export function dlog(...args: unknown[]): void {
  _override?.(...args);
}
