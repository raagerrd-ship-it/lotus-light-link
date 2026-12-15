/**
 * FRYSVAKTEN (lotus): micens två frysdetektorer, utbrutna ur alsaMic.ts 2026-12-15 (koden flyttad ordagrant).
 * alsaMic.ts summerar vänsterkanalens energi i sin sampelloop (kvadratsumma) och lämnar summan hit en gång per ljudperiod.
 * Vakten i index.ts läser getMicContentFrozenMs och getMicStableContentFrozenMs och öppnar om micen.
 */
import { SAMPLE_RATE } from './micTakt.js';

// MIC-TAPPEN: ~130 ms EMA av RÅ (o-gainad) block-RMS. Sedan 11-29 INTE ljusets nivå (den är analysatorns frame.inputRms, se
// emitBands i alsaMic.ts) - bara mic-hälsan (frysvakten).
// TAL SOM SKRIVS PER LJUDPERIOD (skräpjakten 10-18): en modulvariabel (let) som får ett decimaltal får en ny HeapNumber
// vid varje skrivning i V8; fält i ett objekt skrivs på plats.
const frysTal = { rms: 0, forraSumma: -1, stabilSedan: 0, stabilVarde: 0 };
let forraRamar = -1;
export let frysFoljd = 0;
let frysVid = 0;
// Andra freeze-detektorn: fångar en DMA-wedge som varierar sista decimalen.
let spelar = false;
const STABLE_RMS_MIN = 0.003;
// RELATIVT fönster: lightRawRms är en 130 ms EMA — ett fast absolut tak på 2e-5
// gav falsk "frys" på lugna, jämna partier (2e-5 vid nivå 0.003 = 0.7 %) →
// onödiga reopen och till slut process-restart. En äkta DMA-wedge ger EXAKT
// noll variation, så ett relativt golv fångar den ändå.
const STABLE_RMS_DELTA = 0.00002;
const STABLE_RMS_REL = 0.02;

/** Matas från Sonos playback-state; freeze-diagnostik kör bara under PLAYING. */
export function setMicPlaybackGate(playing: boolean): void {
  spelar = playing;
  if (!playing) { frysTal.stabilSedan = 0; frysTal.stabilVarde = 0; }
}

/** Ms som micens RMS varit nästan konstant under PLAYING (0 = ej fruset). */
export function getMicStableContentFrozenMs(): number {
  return frysTal.stabilSedan > 0 ? Math.round(performance.now() - frysTal.stabilSedan) : 0;
}

/** Ms som mic-buffertens innehåll varit byte-identiskt (0 = ej fruset). */
export function getMicContentFrozenMs(): number {
  return frysFoljd > 0 ? Math.round(performance.now() - frysVid) : 0;
}

/** En ljudperiod: vänsterkanalens kvadratsumma och antalet ramar. */
export function frysPeriod(kvadratsumma: number, frameCount: number): void {
  if (frameCount <= 0) return;
  // NIVÅN: ~130 ms EMA av block-RMS (samma tidskonstant som analysatorns levelVU hade) — helt utan AGC.
  const blockRms = Math.sqrt(kvadratsumma / frameCount);
  const dt = frameCount / SAMPLE_RATE;
  const a = 1 - Math.exp(-dt / 0.13);
  frysTal.rms = frysTal.rms === 0 ? blockRms : frysTal.rms + (blockRms - frysTal.rms) * a;
  if (spelar && frysTal.rms >= STABLE_RMS_MIN) {
    const tol = Math.max(STABLE_RMS_DELTA, frysTal.rms * STABLE_RMS_REL);
    if (frysTal.stabilSedan === 0 || Math.abs(frysTal.rms - frysTal.stabilVarde) > tol) {
      frysTal.stabilSedan = performance.now();
      frysTal.stabilVarde = frysTal.rms;
    }
  } else {
    frysTal.stabilSedan = 0;
    frysTal.stabilVarde = frysTal.rms;
  }

  // Innehålls-frys-detektor: en wedged I2S-DMA matar IDENTISKA bytes varje callback.
  // kvadratsumma är en deterministisk summa av blocket → byte-identiskt block ⇒
  // bit-identisk summa. Äkta tystnad har alltid LSB-brus → summan skiljer varje
  // gång. K identiska summor i rad ⟹ enheten matar frusen buffert. frameCount
  // matchas också, så jitter (1–3 hops/callback) aldrig triggar falskt.
  if (kvadratsumma === frysTal.forraSumma && frameCount === forraRamar) {
    if (frysFoljd === 0) frysVid = performance.now();
    frysFoljd++;
  } else {
    frysFoljd = 0;
    frysTal.forraSumma = kvadratsumma;
    forraRamar = frameCount;
  }
}

/** Micen stoppas (stopMic): vakten börjar om. */
export function frysNollstall(): void {
  frysTal.rms = 0;
  frysTal.forraSumma = -1;
  forraRamar = -1;
  frysFoljd = 0;
  frysVid = 0;
  frysTal.stabilSedan = 0;
  frysTal.stabilVarde = 0;
}
