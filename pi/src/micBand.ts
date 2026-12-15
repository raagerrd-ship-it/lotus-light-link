/**
 * MICENS BAND (lotus): motorns BandResult ur analysatorns ram, och nivåhälsan som mäts på samma tal. Utbrutet ur alsaMic.ts
 * 2026-12-15 (koden flyttad ordagrant). micvägen anropar emitBands var BAND_EVERY_HOPS:e hopp; motorn väcks av onFluxReady.
 */
import { dlog, isDebugEnabled } from './debugLog.js';
import { micGainAuto, autoGainFrame } from './autogain.js';
import { _junkSince } from './i2sVakt.js';
import { _contentFreezeStreak } from './frysVakt.js';
import type { Frame } from './audio-analyser/index.js';

export interface BandResult {
  bassRms: number;
  midHiRms: number;
  totalRms: number;
  flux: number;
  /** Spektral andel bas (0..1) — bara för färg-tilt, aldrig brightness. */
  bassShare: number;
}

// Latest computed bands (static object — mutated in place)
let latestBands: BandResult = { bassRms: 0, midHiRms: 0, totalRms: 0, flux: 0, bassShare: 0.5 };

// TAL SOM SKRIVS PER BANDRAM (skrapjakten 10-18): falt i ett objekt skrivs pa plats, en modulvariabel (let) med decimaltal far en
// ny HeapNumber vid varje skrivning. lastFFTTimestamp = senaste bandramens tid (performance.now()).
const _b = { lastFFTTimestamp: 0, debugPeakRaw: 0 };

// Nivåraden var 690:e bandram, bara med felsökningen på (isDebugEnabled; flaggan DEBUG är borta 12-15)
const DEBUG_INTERVAL = 690;
let debugTickCount = 0;

/** Ljudperiodens topp före gain (alsaMic.ts sampelloop): nivåradens peak. */
export function bandTopp(prePeak: number): void {
  const peak = prePeak * micGainAuto;
  if (peak > _b.debugPeakRaw) _b.debugPeakRaw = peak;
}

// ── Event-driven band-callback ──
let _onFluxReady: (() => void) | null = null;   // flux lases ur getLatestBands().flux (skrapjakten 10-18: forr ett boxat argument per band-event)

export function onFluxReady(cb: (() => void) | null): void {
  _onFluxReady = cb;
}

// ── Bandramarnas räknare (diagnostik: faktiska ramar/s från ALSA genom analysatorn) ──
let _fftFrameCount = 0;
export function getFFTFrameCount(): number { return _fftFrameCount; }
/** Return timestamp (performance.now) of last FFT completion */
export function getLastFFTTimestamp(): number {
  return _b.lastFFTTimestamp;
}

// ── Nivå-hälsa (gain mot Sonos) ──
// Mäter den LINJÄRA totalnivån (samma tal som input-baren visar): modellen "max använd input → gain → 100 %" gäller då exakt,
// och baren visar när topparna slår i taket.
let healthBandPeakWin = 0;
let healthClipFrames = 0;
let healthFrames = 0;
let healthWinAt = 0;
let healthBandPeak = 0;
let healthClipPct = 0;

export interface MicHealth {
  /** Peak bandenergi 0..1+ i senaste fönstret (1.0 = 100 % ljus). */
  peak: number;
  /** Andel band-frames (0..1) som slog i 100 %-taket. */
  clipPct: number;
  /** 'low' = för lite gain (peak < 0.15), 'hot' = i taket, annars 'ok'. */
  status: 'low' | 'ok' | 'hot';
}

export function getMicHealth(): MicHealth {
  const now = performance.now();
  if (now - healthWinAt >= 1000 && healthFrames > 0) {
    healthBandPeak = healthBandPeakWin;
    healthClipPct = healthClipFrames / healthFrames;
    healthBandPeakWin = 0; healthClipFrames = 0; healthFrames = 0;
    healthWinAt = now;
  }
  const status: MicHealth['status'] =
    healthClipPct > 0.01 || healthBandPeak >= 1 ? 'hot' : healthBandPeak < 0.15 ? 'low' : 'ok';
  return { peak: healthBandPeak, clipPct: healthClipPct, status };
}

/**
 * Härled motorns BandResult ur analysatorns senaste frame. INGEN egen FFT —
 * spektrumet är redan beräknat en gång i audio-analyser.
 *   bassRms/midHiRms : spektral ANDEL (frame.subShare/midHiShare) × ljus-amplituden
 *   totalRms         : ljus-amplituden = frame.inputRms × micGain (ingen AGC)
 *   flux             : analysatorns bredbands-flux (skarp, för onset)
 */
export function emitBands(frame: Frame): void {
  // NIVÅN UR ANALYSATORN (11-29, ägaren: "in i analysator skall rå ljuddata gå. Ut skall vi få full information om ljudet"):
  // amplituden = frame.inputRms (ingångens nivå utan AGC, rå per hopp sedan 11-29, analysatorns snabba väg) × micGain (tvåpunkts Sonos-kurva).
  // Förr räknades den här ur mikrofonens råa block-RMS (som nu bara mäter mic-hälsan, frysVakt.ts).
  autoGainFrame(frame.inputRms, _junkSince > 0 || _contentFreezeStreak > 0);
  let amp = frame.inputRms * micGainAuto;
  if (amp > 1) amp = 1;

  // SPEKTRUMETS ANDELAR UR ANALYSATORN (frame.subShare = sub 20-60 Hz, frame.midHiShare = 250 Hz-16 kHz, av alla åtta band) - förr
  // räknades här ur frame.specAbs. share/0.5 → en jämnt fördelad mix ger 1.0 i båda tapparna (inget tapp vid w=0.5).
  const lowFrac = frame.subShare;
  const hiFrac = frame.midHiShare;
  const lowShare = Math.min(1, lowFrac / 0.5);
  const hiShare = Math.min(1, hiFrac / 0.5);

  latestBands.bassRms = amp * lowShare;
  latestBands.midHiRms = amp * hiShare;
  latestBands.totalRms = amp;
  latestBands.flux = frame.flux;

  latestBands.bassShare = lowFrac;

  // Nivå-hälsa på den LINJÄRA totalnivån (samma tal som input-baren visar).
  // Inte max(bass, midHi) — de är andelar mot 0.5 och pinnas nära 1.0.
  const be = latestBands.totalRms;
  if (be > healthBandPeakWin) healthBandPeakWin = be;
  if (be >= 1) healthClipFrames++;
  healthFrames++;

  if (isDebugEnabled()) {
    debugTickCount++;
    if (debugTickCount >= DEBUG_INTERVAL) {
      dlog(`[ALSA-DBG] peak=${_b.debugPeakRaw.toFixed(5)} bass=${latestBands.bassRms.toFixed(6)} midHi=${latestBands.midHiRms.toFixed(6)} total=${latestBands.totalRms.toFixed(6)} flux=${latestBands.flux.toFixed(6)}`);
      debugTickCount = 0;
      _b.debugPeakRaw = 0;
    }
  }

  _b.lastFFTTimestamp = performance.now();
  _fftFrameCount++;

  if (_onFluxReady) _onFluxReady();
}

export function getLatestBands(): BandResult {
  return latestBands;
}

/** Låtbyte m.m. (resetFluxState) och stopp: bandens nivåer till noll (basandelen står kvar). */
export function bandNollstall(): void {
  latestBands.bassRms = 0;
  latestBands.midHiRms = 0;
  latestBands.totalRms = 0;
  latestBands.flux = 0;
}

/** Micen startas eller stoppas: bandramarnas räknare och tid börjar om. */
export function bandRaknareNollstall(): void {
  _b.lastFFTTimestamp = 0;
  _fftFrameCount = 0;
}
