/**
 * FRYSVAKTEN (lotus): micens två frysdetektorer, utbrutna ur alsaMic.ts 2026-12-15 (koden flyttad ordagrant).
 * alsaMic.ts summerar vänsterkanalens energi i sin sampelloop (lightSumLocal) och lämnar summan hit en gång per ljudperiod.
 * Vakten i index.ts läser getMicContentFrozenMs och getMicStableContentFrozenMs och öppnar om micen.
 */
import { SAMPLE_RATE } from './micTakt.js';

// MIC-TAPPEN: ~130 ms EMA av RÅ (o-gainad) block-RMS. Sedan 11-29 INTE ljusets nivå (den är analysatorns frame.inputRms, se
// emitBands i alsaMic.ts) - bara mic-hälsan (frysvakten).
// TAL SOM SKRIVS PER LJUDPERIOD (skrapjakten 10-18): en modulvariabel (let) som far ett decimaltal far en ny HeapNumber
// vid varje skrivning i V8 10 (Node 18 = Pi:ns version); falt i ett objekt skrivs pa plats. Samma varden som forr.
const _f = { lightRawRms: 0, lastLightSum: -1, stableRmsSince: 0, stableRmsValue: 0 };
let _lastFrameCount = -1;
export let _contentFreezeStreak = 0;
let _contentFreezeAt = 0;
// Andra freeze-detektorn: fångar en DMA-wedge som varierar sista decimalen.
let _micPlaybackGate = false;
const STABLE_RMS_MIN = 0.003;
// RELATIVT fönster: lightRawRms är en 130 ms EMA — ett fast absolut tak på 2e-5
// gav falsk "frys" på lugna, jämna partier (2e-5 vid nivå 0.003 = 0.7 %) →
// onödiga reopen och till slut process-restart. En äkta DMA-wedge ger EXAKT
// noll variation, så ett relativt golv fångar den ändå.
const STABLE_RMS_DELTA = 0.00002;
const STABLE_RMS_REL = 0.02;

/** Matas från Sonos playback-state; freeze-diagnostik kör bara under PLAYING. */
export function setMicPlaybackGate(playing: boolean): void {
  _micPlaybackGate = playing;
  if (!playing) { _f.stableRmsSince = 0; _f.stableRmsValue = 0; }
}

/** Ms som micens RMS varit nästan konstant under PLAYING (0 = ej fruset). */
export function getMicStableContentFrozenMs(): number {
  return _f.stableRmsSince > 0 ? Math.round(performance.now() - _f.stableRmsSince) : 0;
}

/** Ms som mic-buffertens innehåll varit byte-identiskt (0 = ej fruset). */
export function getMicContentFrozenMs(): number {
  return _contentFreezeStreak > 0 ? Math.round(performance.now() - _contentFreezeAt) : 0;
}

/** En ljudperiod: vänsterkanalens kvadratsumma och antalet ramar. */
export function frysPeriod(lightSumLocal: number, frameCount: number): void {
  // NIVÅN: ~130 ms EMA av block-RMS (samma tidskonstant som analysatorns levelVU hade) — helt utan AGC.
  if (frameCount > 0) {
    const blockRms = Math.sqrt(lightSumLocal / frameCount);
    const dt = frameCount / SAMPLE_RATE;
    const a = 1 - Math.exp(-dt / 0.13);
    _f.lightRawRms = _f.lightRawRms === 0 ? blockRms : _f.lightRawRms + (blockRms - _f.lightRawRms) * a;
    if (_micPlaybackGate && _f.lightRawRms >= STABLE_RMS_MIN) {
      const tol = Math.max(STABLE_RMS_DELTA, _f.lightRawRms * STABLE_RMS_REL);
      if (_f.stableRmsSince === 0 || Math.abs(_f.lightRawRms - _f.stableRmsValue) > tol) {
        _f.stableRmsSince = performance.now();
        _f.stableRmsValue = _f.lightRawRms;
      }
    } else {
      _f.stableRmsSince = 0;
      _f.stableRmsValue = _f.lightRawRms;
    }
  }

  // Innehålls-frys-detektor: en wedged I2S-DMA matar IDENTISKA bytes varje callback.
  // lightSumLocal är en deterministisk summa av blocket → byte-identiskt block ⇒
  // bit-identisk summa. Äkta tystnad har alltid LSB-brus → summan skiljer varje
  // gång. K identiska summor i rad ⟹ enheten matar frusen buffert. frameCount
  // matchas också, så jitter (1–3 hops/callback) aldrig triggar falskt.
  if (frameCount > 0) {
    if (lightSumLocal === _f.lastLightSum && frameCount === _lastFrameCount) {
      if (_contentFreezeStreak === 0) _contentFreezeAt = performance.now();
      _contentFreezeStreak++;
    } else {
      _contentFreezeStreak = 0;
      _f.lastLightSum = lightSumLocal;
      _lastFrameCount = frameCount;
    }
  }
}

/** Låtbyte m.m. (resetFluxState): bara nivån börjar om. */
export function frysNivaNollstall(): void { _f.lightRawRms = 0; }

/** Micen stoppas (stopMic): vakten börjar om. */
export function frysNollstall(): void {
  _f.lightRawRms = 0;
  _f.lastLightSum = -1;
  _lastFrameCount = -1;
  _contentFreezeStreak = 0;
  _contentFreezeAt = 0;
  _f.stableRmsSince = 0;
  _f.stableRmsValue = 0;
}
