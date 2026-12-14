/**
 * I2S-VAKTEN: skräpkanalvakten på den oanvända högerkanalen (utbruten ur alsaMic.ts 2026-12-14, koden flyttad ordagrant).
 * alsaMic.ts summerar högerkanalens energi i sin sampelloop (junkSum) och lämnar summan hit en gång per ljudperiod.
 */

const JUNK_RMS_MIN = 0.001;   // −60 dBFS i den oanvända högerkanalen
export let _junkSince = 0;
/** Ms som den oanvända högerkanalen burit skräp i följd (0 = frisk). */
export function getMicJunkChannelMs(): number {
  return _junkSince > 0 ? Math.round(performance.now() - _junkSince) : 0;
}

// Skräpkanal-detektor (12-13): I2S-strömmen i trasigt läge gav skräpbitar i BÅDA kanalerna (vänster −19 dBFS brus
// under 300 Hz i tyst rum, höger −26 dBFS, toppar 1,0); frisk är höger exakt 0. Frysvakten såg det inte (signalen rör sig),
// motoromstart hjälpte inte, omstart av Pi:n gjorde. Höger över −60 dBFS = skräp.
export function i2sVaktPeriod(junkSum: number, frameCount: number): void {
  if (frameCount > 0) {
    if (junkSum > JUNK_RMS_MIN * JUNK_RMS_MIN * frameCount) { if (_junkSince === 0) _junkSince = performance.now(); }
    else _junkSince = 0;
  }
}

/** Micen stoppas (stopMic): vakten börjar om. */
export function i2sVaktNollstall(): void { _junkSince = 0; }
