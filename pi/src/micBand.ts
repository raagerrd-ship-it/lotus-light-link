/**
 * MICENS BAND (lotus): motorns BandResult ur analysatorns ram, och nivåhälsan som mäts på samma tal. Utbrutet ur alsaMic.ts
 * 2026-12-15 (koden flyttad ordagrant). micvägen anropar emitBands var BAND_EVERY_HOPS:e hopp; motorn väcks av onFluxReady.
 */
import { dlog, isDebugEnabled } from './debugLog.js';
import { micGainAuto, autoGainFrame, AG_NIVA } from './autogain.js';
import { _junkSince } from './i2sVakt.js';
import { frysFoljd } from './frysVakt.js';
import type { Frame } from './audio-analyser/index.js';

export interface BandResult {
  bassRms: number;
  midHiRms: number;
  totalRms: number;
  flux: number;
  /** Spektral andel bas (0..1) — bara för färg-tilt, aldrig brightness. */
  bassShare: number;
}

// Senaste banden (ett fast objekt som skrivs på plats).
const senasteBand: BandResult = { bassRms: 0, midHiRms: 0, totalRms: 0, flux: 0, bassShare: 0.5 };

// TAL SOM SKRIVS PER LJUDPERIOD (skräpjakten 10-18): fält i ett objekt skrivs på plats, en modulvariabel (let) med decimaltal får en
// ny HeapNumber vid varje skrivning.
const nivarad = { topp: 0 };

// Nivåraden var 690:e bandram, bara med felsökningen på (isDebugEnabled; flaggan DEBUG är borta 12-15)
const DEBUG_INTERVAL = 690;
let nivaradRamar = 0;

/** Ljudperiodens topp före gain (alsaMic.ts sampelloop): nivåradens peak. */
export function bandTopp(periodTopp: number): void {
  const peak = periodTopp * micGainAuto;
  if (peak > nivarad.topp) nivarad.topp = peak;
}

// ── Motorn väcks per bandram ──
let vidBandram: (() => void) | null = null;   // flux läses ur getLatestBands().flux (skräpjakten 10-18: förr ett boxat argument per bandram)

export function onFluxReady(cb: (() => void) | null): void {
  vidBandram = cb;
}

// ── Bandramarnas räknare (diagnostik: faktiska ramar/s från ALSA genom analysatorn) ──
let bandramAntal = 0;
export function getFFTFrameCount(): number { return bandramAntal; }

// ── Nivå-hälsa (gain mot Sonos) ──
// Mäter den LINJÄRA totalnivån (samma tal som input-baren visar): 1,0 = nivåns tak (AG_NIVA), dit ingångens gain lägger låtens
// högsta nivå, så modellen "max använd input → gain → 100 %" gäller som förut och baren visar när topparna slår i taket.
let halsaToppFonster = 0;
let halsaKlippRamar = 0;
let halsaRamar = 0;
let halsaFonsterVid = 0;
let halsaTopp = 0;
let halsaKlippAndel = 0;

export interface MicHealth {
  /** Peak bandenergi 0..1+ i senaste fönstret (1.0 = 100 % ljus). */
  peak: number;
  /** Andel bandramar (0..1) som slog i 100 %-taket. */
  clipPct: number;
  /** 'low' = för lite gain (peak < 0.15), 'hot' = i taket, annars 'ok'. */
  status: 'low' | 'ok' | 'hot';
}

export function getMicHealth(): MicHealth {
  const now = performance.now();
  if (now - halsaFonsterVid >= 1000 && halsaRamar > 0) {
    halsaTopp = halsaToppFonster;
    halsaKlippAndel = halsaKlippRamar / halsaRamar;
    halsaToppFonster = 0; halsaKlippRamar = 0; halsaRamar = 0;
    halsaFonsterVid = now;
  }
  const status: MicHealth['status'] =
    halsaKlippAndel > 0.01 || halsaTopp >= 1 ? 'hot' : halsaTopp < 0.15 ? 'low' : 'ok';
  return { peak: halsaTopp, clipPct: halsaKlippAndel, status };
}

/**
 * Härled motorns BandResult ur analysatorns senaste frame. INGEN egen FFT —
 * spektrumet är redan beräknat en gång i audio-analyser.
 *   bassRms/midHiRms : spektral ANDEL (frame.subShare/midHiShare) × ljus-amplituden
 *   totalRms         : ingångens nivå = frame.inputRms / AG_NIVA (andel av nivåns tak; gainen ligger redan på samplen)
 *   flux             : analysatorns bredbands-flux (skarp, för onset)
 */
export function emitBands(frame: Frame): void {
  // NIVÅN UR ANALYSATORN (11-29, ägaren: "in i analysator skall rå ljuddata gå. Ut skall vi få full information om ljudet"):
  // frame.inputRms är ingångens nivå per hopp. Sedan 12-20 ligger gainen på samplen (autogain.ts), så nivån är redan skalad:
  // här delas den bara med nivåns tak, så att 1,0 = låtens högsta nivå som före 12-20 (tystnadsgrinden, TV-läget och nivåstapeln läser den).
  autoGainFrame(frame.inputRms / micGainAuto, _junkSince > 0 || frysFoljd > 0);
  let amp = frame.inputRms / AG_NIVA;
  if (amp > 1) amp = 1;

  // SPEKTRUMETS ANDELAR UR ANALYSATORN (frame.subShare = sub 20-60 Hz, frame.midHiShare = 250 Hz-16 kHz, av alla åtta band) - förr
  // räknades här ur frame.specAbs. share/0.5 → en jämnt fördelad mix ger 1.0 i båda tapparna (inget tapp vid w=0.5).
  const lowFrac = frame.subShare;
  const hiFrac = frame.midHiShare;
  const lowShare = Math.min(1, lowFrac / 0.5);
  const hiShare = Math.min(1, hiFrac / 0.5);

  senasteBand.bassRms = amp * lowShare;
  senasteBand.midHiRms = amp * hiShare;
  senasteBand.totalRms = amp;
  senasteBand.flux = frame.flux;

  senasteBand.bassShare = lowFrac;

  // Nivå-hälsa på den LINJÄRA totalnivån (samma tal som input-baren visar).
  // Inte max(bass, midHi) — de är andelar mot 0.5 och pinnas nära 1.0.
  if (amp > halsaToppFonster) halsaToppFonster = amp;
  if (amp >= 1) halsaKlippRamar++;
  halsaRamar++;

  if (isDebugEnabled()) {
    nivaradRamar++;
    if (nivaradRamar >= DEBUG_INTERVAL) {
      dlog(`[ALSA-DBG] peak=${nivarad.topp.toFixed(5)} bass=${senasteBand.bassRms.toFixed(6)} midHi=${senasteBand.midHiRms.toFixed(6)} total=${senasteBand.totalRms.toFixed(6)} flux=${senasteBand.flux.toFixed(6)}`);
      nivaradRamar = 0;
      nivarad.topp = 0;
    }
  }

  bandramAntal++;

  if (vidBandram) vidBandram();
}

export function getLatestBands(): BandResult {
  return senasteBand;
}

/** Micen stoppas: bandens nivåer till noll (basandelen står kvar). */
export function bandNollstall(): void {
  senasteBand.bassRms = 0;
  senasteBand.midHiRms = 0;
  senasteBand.totalRms = 0;
  senasteBand.flux = 0;
}

/** Micen startas eller stoppas: bandramarnas räknare börjar om. */
export function bandRaknareNollstall(): void {
  bandramAntal = 0;
}
