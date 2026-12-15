/**
 * MICENS TAKT (lotus): ljudets fasta mått som micvägens delar delar på (alsaMic.ts och dess delar).
 */

export const SAMPLE_RATE = 48000;

// Ringbuffert-storlek. Behöver bara rymma några analysator-hops (jitter kan ge
// 3 hops i en callback) — 1024 ger gott om marginal.
export const RING_SIZE = 1024;
export const RING_MASK = RING_SIZE - 1;

// ── Portable analyser (dubbel-FFT: BPM, drop, per-band spec/onset, profile) ──
// Körs parallellt med den befintliga 1024-FFT-pipen och matas på SIN EGEN
// hop-takt (128 samples @ 48 kHz = 375 Hz), inte huvud-FFT:ns 100 Hz.
// Skälet: analysatorns interna konstanter (BIG_EVERY=3 → 2048-FFT vid 125 Hz,
// kickSeed<400 ≈ 1s uppvärmning, per-band-onset-median-fönster) är intrimmade
// mot 375 Hz i DMX-projektet. Att köra den på 100 Hz skulle ge 3.75× för glesa
// onsets och 4s kick-warmup. Egen tap = drop-in-passform utan omkalibrering.
export const ANALYSER_HOP = 128;

// ── Band-takt mot motorn ──
// Motorn tickar på 25 ms (40 pps). Analysatorn producerar en frame var 128:e
// sample (2.67 ms). Vi fyrar band-eventet var 5:e hop ≈ 640 samples ≈ 13.3 ms
// (~75 Hz) → ungefär 2 band-events per tick, precis som den gamla 600-hoppen,
// men UTAN en andra FFT.
// Paketperiod = ANALYSER_HOP * BAND_EVERY_HOPS / SAMPLE_RATE. 7 -> 18,67 ms (53,6 Hz), 8 -> 21,33
// (46,9 Hz), 9 -> 24,0 (41,7 Hz). Env for kedje-svepet 2026-09-18 (farre paket/s till remsan,
// intervallet matas live mot varje period). Byts ALLTID med omstart: FRAME_MS och onset-
// konstanterna harleds harifran vid load. Leasen (tick-ms) ska ligga strax UNDER perioden.
export const BAND_EVERY_HOPS = 3;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan LOTUS_BAND_EVERY_HOPS ar borta). 3 = 8 ms, farskt underlag at tick-synken (tickSynk.ts).

/**
 * Sann dirigent-takt: emitBands fyras var BAND_EVERY_HOPS:te analysator-hop.
 * 128 × 5 / 48000 = 13.333… ms → 75 Hz (INTE 100 Hz som gamla kommentarer påstod).
 */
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
