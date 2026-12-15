/**
 * MICENS TAKT (lotus): ljudets fasta mått som micvägens delar delar på (alsaMic.ts och dess delar).
 */

export const SAMPLE_RATE = 48000;

// Ringbuffert-storlek. Behöver bara rymma några analysator-hops (jitter kan ge
// 3 hops i en callback) — 1024 ger gott om marginal.
export const RING_SIZE = 1024;
export const RING_MASK = RING_SIZE - 1;

// ANALYSATORNS HOPP: 128 sampel @ 48 kHz = 375 Hz. Analysatorns interna konstanter (BIG_EVERY=3 → 2048-FFT vid 125 Hz,
// kickSeed<400 ≈ 1 s uppvärmning, per-band-onset-median-fönster) är intrimmade mot 375 Hz i DMX-projektet.
export const ANALYSER_HOP = 128;

// BANDTAKTEN MOT MOTORN: analysatorn ger en ram per hopp (2,67 ms); motorn får en bandram var BAND_EVERY_HOPS:e hopp.
// Bandperiod = ANALYSER_HOP * BAND_EVERY_HOPS / SAMPLE_RATE: 3 -> 8 ms (125 Hz), 7 -> 18,67 ms, 9 -> 24 ms. FRAME_MS och
// onset-konstanterna härleds härifrån vid laddning.
export const BAND_EVERY_HOPS = 3;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan LOTUS_BAND_EVERY_HOPS ar borta). 3 = 8 ms, farskt underlag at tick-synken (tickSynk.ts).

/** Bandramens period (ms): emitBands fyras var BAND_EVERY_HOPS:e hopp. 128 × 3 / 48000 = 8 ms. */
export const FRAME_MS = (ANALYSER_HOP * BAND_EVERY_HOPS / SAMPLE_RATE) * 1000;

/**
 * LJUDHARDAD TID, ms sedan motorstart.
 *
 * Rakas ur ANTALET BEARBETADE HOP, inte ur vaggklockan: samma tidslinje galler
 * da vid inspelning och vid uppspelning, och den driver aldrig mot ljudet.
 *
 * FALLGROP: `analyserSamplesReceived` ser ut som en samplingsraknare men ar en
 * BUFFERTNIVA — den rakas upp och dras sedan ner for varje uttagen hop, sa den
 * pendlar mellan 0 och 127. Anvands den som klocka star tiden still.
 */
export const HOP_MS = (ANALYSER_HOP / SAMPLE_RATE) * 1000;
