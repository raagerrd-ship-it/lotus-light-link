/**
 * ALSA microphone input → analysator → BandResult.
 * Uses native alsa-capture (direct snd_pcm_readi, no subprocess) — HARD REQUIRED.
 * Engine refuses to start mic if vendored binding can't be loaded (no arecord
 * fallback, since arecord adds ~30-50ms latency we deliberately avoid).
 *
 * EN KÄLLA (2026-08-23): den egna 1024-FFT-pipen är BORTA. Allt spektrum
 * beräknas nu EN gång, i audio-analyser (512 @375 Hz + 2048 @125 Hz), och
 * motorns BandResult härleds ur analysatorns oktavband/onsets. Ingen signal
 * beräknas längre två gånger → en plats att felsöka, en kalibrering.
 *
 * Event-driven: onFFTReady/onFluxReady fyras på BAND_HOP-takt (~75 Hz) direkt
 * efter en analysator-hop, så motorn får noll extra latens.
 */

import { dlog, isDebugEnabled } from "./debugLog.js";
import { getItem, setItem } from './storage.js';
import { readFileSync } from 'node:fs';
import { createAnalyser, type Frame, type Analyser } from './audio-analyser/index.js';
import { Analyser as AnalyserClass } from './audio-analyser/index.js';   // uppvarmningens skrapinstans
import { createSplitBuffers } from './audio-analyser/split.js';
import type { Recorder } from './recorder/recorder.js';
import { Fingerprinter, type Landmark } from './fingerprint.js';
import { noteOverrun, noteNativeCall, SLOW_NATIVE_MS } from './runtimeHealth.js';


let _overrunLogAt = 0;

// Persistens av mic-state över restart. Tappades tidigare vid varje crash/restart →
// användaren upplevde "den glömde autogain mitt i låten" som en buggig auto-update.
// Sparas i DATA_DIR/mic-state.json via samma storage-shim som resten av engine.
const MIC_STATE_KEY = 'mic-state';
interface PersistedMicState {
  micGainBase?: number;
  calPoint1?: { vol: number; gain: number } | null;
  calPoint2?: { vol: number; gain: number } | null;
  /** Gammalt format (FIX 4): volym → ref. Migreras till learnedGain vid load. */
  learnedGainRefs?: Record<string, number>;
  /** FIX 4b: volym → {ref, sum, count, learnMs, locked}. */
  learnedGain?: Record<string, LgEntry>;
}
function saveMicState(): void {
  try {
    const learned: Record<string, LgEntry> = {};
    for (const [vol, e] of lgTable) learned[String(vol)] = e;
    const s: PersistedMicState = {
      micGainBase,
      calPoint1,
      calPoint2,
      learnedGain: learned,
    };
    setItem(MIC_STATE_KEY, JSON.stringify(s));
  } catch (e: any) {
    dlog(`[ALSA] saveMicState failed: ${e?.message ?? e}`);
  }
}


function loadMicState(): PersistedMicState | null {
  try {
    const raw = getItem(MIC_STATE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PersistedMicState;
  } catch (e: any) {
    dlog(`[ALSA] loadMicState failed: ${e?.message ?? e}`);
    return null;
  }
}

// Dynamic import — alsa-capture is vendored as a fork in pi/vendor/alsa-capture/
// (upstream nan@2.17 is incompatible with Node 24 V8). The fork bumps nan to ^2.26.2.
// Resolution order: vendored fork → upstream npm pkg → arecord subprocess fallback.
let AlsaCapture: any = null;
let useNative = false;
let micBackend: 'alsa-vendored' | 'alsa-npm' | 'none' = 'none';
let nativeImportError: string | null = null;

// HARD-FAIL POLICY (2026-04-20): användaren har valt lägsta möjliga latens →
// arecord-fallback är borttagen. Engine vägrar starta mic om native binding
// saknas, så vi inte tyst hamnar i ett 30-50ms-läge utan att märka det.
try {
  AlsaCapture = (await import('../vendor/alsa-capture/index.js')).default;
  useNative = true;
  micBackend = 'alsa-vendored';
  dlog('[ALSA] Using native alsa-capture (vendored fork, direct snd_pcm_readi)');
} catch (eVendor: any) {
  const vendorReason = eVendor?.message ?? String(eVendor);
  try {
    AlsaCapture = (await import('alsa-capture')).default;
    useNative = true;
    micBackend = 'alsa-npm';
    dlog('[ALSA] Using native alsa-capture (npm package, direct snd_pcm_readi)');
  } catch (e: any) {
    const npmReason = e?.message ?? String(e);
    nativeImportError = `vendored: ${vendorReason}; npm: ${npmReason}`;
    console.error(`[ALSA] FATAL: Native alsa-capture unavailable (${nativeImportError})`);
    console.error(`[ALSA] Engine kommer vägra starta mic — bygg om pi/vendor/alsa-capture på Pi:n.`);
  }
}

export function getNativeImportError(): string | null { return nativeImportError; }

/** Returns which audio capture backend is currently active. */
export function getMicBackend(): 'alsa-vendored' | 'alsa-npm' | 'none' {
  return micBackend;
}


type MicReadyWaiter = {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
};

let micStartError: string | null = null;
let micReadyWaiters: MicReadyWaiter[] = [];

function clearMicReadyWaiters(): MicReadyWaiter[] {
  const waiters = micReadyWaiters;
  micReadyWaiters = [];
  // Säkerhetsnät: rensa alla pending timers så timeouten inte triggar mot
  // en redan ersatt waiter-array vid snabba startMic/stopMic-cykler.
  for (const w of waiters) {
    try { clearTimeout(w.timer); } catch {}
  }
  return waiters;
}

function resolveMicReadyWaiters(): void {
  for (const waiter of clearMicReadyWaiters()) {
    waiter.resolve();
  }
}

function rejectMicReadyWaiters(message: string): void {
  micStartError = message;
  const error = new Error(message);
  for (const waiter of clearMicReadyWaiters()) {
    waiter.reject(error);
  }
}

/** Resolves when the first audio callback arrives, rejects on capture error/timeout. */
export function waitForFirstAudio(timeoutMs = 2500): Promise<void> {
  if (_audioCbCount > 0) return Promise.resolve();
  if (micStartError) return Promise.reject(new Error(micStartError));

  return new Promise<void>((resolve, reject) => {
    const waiter: MicReadyWaiter = {
      resolve,
      reject,
      timer: setTimeout(() => {
        micReadyWaiters = micReadyWaiters.filter((entry) => entry !== waiter);
        reject(new Error(`[ALSA] No audio callback within ${timeoutMs}ms (backend=${micBackend}, device=${currentDevice}, format=${currentFormat})`));
      }, timeoutMs),
    };
    micReadyWaiters.push(waiter);
  });
}

export interface BandResult {
  bassRms: number;
  midHiRms: number;
  totalRms: number;
  flux: number;
  /** Spectral flux summerad ENBART över sub+bas-bins (< 150 Hz). Används för
   *  kick/bastrumme-onset så hi-hats/snare inte triggar pulsen. */
  bassFlux: number;
  /** DIRIGENTEN, insignal 2: SEKTIONSENERGI (0..1) från analysatorn.
   *  Följer uppbyggnader/breakdowns; rå amplitud får bara skala loudness. */
  shape: number;
  /** Spektral andel bas (0..1) — bara för färg-tilt, aldrig brightness. */
  bassShare: number;
  /** Spektral andel mid/diskant (0..1) — bara för färg-tilt. */
  hiShare: number;
}


const SAMPLE_RATE = 48000;

// Ringbuffert-storlek. Behöver bara rymma några analysator-hops (jitter kan ge
// 3 hops i en callback) — 1024 ger gott om marginal.
const RING_SIZE = 1024;
const RING_MASK = RING_SIZE - 1;

// ── Band-takt mot motorn ──
// Motorn tickar på 25 ms (40 pps). Analysatorn producerar en frame var 128:e
// sample (2.67 ms). Vi fyrar band-eventet var 5:e hop ≈ 640 samples ≈ 13.3 ms
// (~75 Hz) → ungefär 2 band-events per tick, precis som den gamla 600-hoppen,
// men UTAN en andra FFT.
// Paketperiod = ANALYSER_HOP * BAND_EVERY_HOPS / SAMPLE_RATE. 7 -> 18,67 ms (53,6 Hz), 8 -> 21,33
// (46,9 Hz), 9 -> 24,0 (41,7 Hz). Env for kedje-svepet 2026-09-18 (farre paket/s till remsan,
// intervallet matas live mot varje period). Byts ALLTID med omstart: FRAME_MS och onset-
// konstanterna harleds harifran vid load. Leasen (tick-ms) ska ligga strax UNDER perioden.
const BAND_EVERY_HOPS = Math.max(3, Math.min(20, Number(process.env.LOTUS_BAND_EVERY_HOPS) || 7));
let bandHopCounter = 0;

// ── BandResult ur analysatorns oktavband ──
// spec/onset är per-band AGC:ade 0..1. Motorn använder bara spektral andel här;
// nivåskalan kommer från frame.inputRms × gain och andelarna från frame.subShare/midHiShare (11-29).

// Övre kant (Hz) per analysator-band, i ordning sub..air.
const BAND_TOP_HZ = [60, 120, 250, 500, 2000, 5000, 10000, 16000];
// beatCutoffHz väljer vilka band som ingår i bassFlux (kick/bas-onset).
let beatCutoffBands = 3;   // default 250 Hz → sub+kick+bas
export function setBeatCutoffHz(hz: number): void {
  if (!Number.isFinite(hz)) return;
  let n = 1;
  for (let i = 0; i < BAND_TOP_HZ.length; i++) if (BAND_TOP_HZ[i] <= hz) n = i + 1;
  beatCutoffBands = Math.max(1, Math.min(BAND_TOP_HZ.length, n));
}

// Ring buffer for incoming PCM samples
const ringBuf = new Float32Array(RING_SIZE);
let ringPos = 0;

// High-shelf filter state. I en Float64Array, INTE en modul-`let` (skrapjakten 2026-09-30): lasen av en
// modulvariabel ar taggad, sa loopens `hs`-fas i onAudioData boxades - TurboFan allokerade ett HeapNumber per
// sampel (256 x 16 B per callback = ~750 kB/s skrap, halften av huvudtradens allt). En typad array ger en ren
// float64 in och ut; vardet ar exakt detsamma.
const hsState = new Float64Array(1);

// MIC-TAPPEN: ~130 ms EMA av RÅ (o-gainad) block-RMS. Sedan 11-29 INTE ljusets nivå (den är analysatorns frame.inputRms, se
// emitBands) - bara mic-hälsan (frysvakten), den lärda gainen, kalibreringen och synken mot showens inspelade energikurva.
// TAL SOM SKRIVS PER LJUDPERIOD/HOP (skrapjakten 10-18): en modulvariabel (let) som far ett decimaltal far en ny HeapNumber
// vid varje skrivning i V8 10 (Node 18 = Pi:ns version); falt i ett objekt skrivs pa plats. Samma varden som forr.
const _mn = { lightRawRms: 0, lastLightSum: -1, lastFFTTimestamp: 0, latestFrameAt: 0, lastAudioCbAt: 0, stableRmsSince: 0, stableRmsValue: 0, blockRms: 0, blockSec: 0, audioCbBytes: 0 };
/**
 * RA, O-GAINAD block-RMS -- samma storhet som refinern lagrar i energikurvan.
 *
 * Exporteras enbart for synkmatning. `level` i status duger INTE till det: den
 * har passerat gain, AGC och utjamning, och korrelerade darfor bara r=0.08 mot
 * den lagrade kurvan. Det sag ut som daligt synk men var fel matsticka.
 */
export function getLightRawRms(): number { return _mn.lightRawRms; }
let _lastFrameCount = -1;
let _contentFreezeStreak = 0;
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
  if (!playing) { _mn.stableRmsSince = 0; _mn.stableRmsValue = 0; }
}

/** Ms som micens RMS varit nästan konstant under PLAYING (0 = ej fruset). */
export function getMicStableContentFrozenMs(): number {
  return _mn.stableRmsSince > 0 ? Math.round(performance.now() - _mn.stableRmsSince) : 0;
}

const JUNK_RMS_MIN = 0.001;   // −60 dBFS i den oanvända högerkanalen
let _junkSince = 0;
/** Ms som den oanvända högerkanalen burit skräp i följd (0 = frisk). */
export function getMicJunkChannelMs(): number {
  return _junkSince > 0 ? Math.round(performance.now() - _junkSince) : 0;
}

/** Ms som mic-buffertens innehåll varit byte-identiskt (0 = ej fruset). */
export function getMicContentFrozenMs(): number {
  return _contentFreezeStreak > 0 ? Math.round(performance.now() - _contentFreezeAt) : 0;
}


// Latest computed bands (static object — mutated in place)
let latestBands: BandResult = { bassRms: 0, midHiRms: 0, totalRms: 0, flux: 0, bassFlux: 0, shape: 0, bassShare: 0.5, hiShare: 0.5 };


// Timestamp of last FFT completion (performance.now())

// Debug — only active when DEBUG=true env var is set
const DEBUG_ENABLED = process.env.DEBUG === 'true';
const DEBUG_INTERVAL = 690; // ~2 seconds at 44100/128 ≈ 345 frames/sec
let debugTickCount = 0;
let debugPeakRaw = 0;

const hsGain = Math.pow(10, 9 / 20);  // +9dB hi-shelf for INMP441 at ~1m distance
const HS_ALPHA = 0.15;
// ring = hs + (rawPre - hs) * hsGain, med hs redan uppdaterad → återanvänd deltat:
// (rawPre - hs_new) = (1 - HS_ALPHA) * d, alltså ring = hs_new + d * HS_D_COEFF.
const HS_D_COEFF = (1 - HS_ALPHA) * hsGain;


// ── Event-driven FFT callback ──
type FFTReadyCallback = (bands: BandResult) => void;
let _onFFTReady: FFTReadyCallback | null = null;
let _onFluxReady: (() => void) | null = null;   // flux lases ur getLatestBands().flux (skrapjakten 10-18: forr ett boxat argument per band-event)

/** Register callback fired immediately after each FFT frame completes.
 *  The engine uses this to process with zero timer latency. */
export function onFFTReady(cb: FFTReadyCallback | null): void {
  _onFFTReady = cb;
}

export function onFluxReady(cb: (() => void) | null): void {
  _onFluxReady = cb;
}

// ── Portable analyser (dubbel-FFT: BPM, drop, per-band spec/onset, profile) ──
// Körs parallellt med den befintliga 1024-FFT-pipen och matas på SIN EGEN
// hop-takt (128 samples @ 48 kHz = 375 Hz), inte huvud-FFT:ns 100 Hz.
// Skälet: analysatorns interna konstanter (BIG_EVERY=3 → 2048-FFT vid 125 Hz,
// kickSeed<400 ≈ 1s uppvärmning, per-band-onset-median-fönster) är intrimmade
// mot 375 Hz i DMX-projektet. Att köra den på 100 Hz skulle ge 3.75× för glesa
// onsets och 4s kick-warmup. Egen tap = drop-in-passform utan omkalibrering.
const ANALYSER_HOP = 128;

/**
 * LOTUS_FFT_EVERY (heltal 1-4, default 1): kor analysatorn (512-FFT, var 3:e
 * anrop 2048-FFT, onset/kick/tempo) bara var N:e 128-hop. A/B 2026-09-18 av
 * fragan "racker 5,33 ms stampelupplosning nar ljuspaketet ar 18,67 ms?".
 *
 * VAR GATEN SITTER OCH VARFOR: analysatorns glidande FFT-fonster (512) och
 * 2048-bufferten matas INUTI Analyser.process() (copyWithin + set + lopande
 * kvadratsumma). Att hoppa over process() varannan hop skulle darfor tappa
 * varannat 128-block ur fonstret = diskontinuerlig signal, inte glesare FFT.
 * I stallet far analysatorn hopSize = 128*N och process() anropas var N:e hop
 * med N*128 KONTIGUERLIGA sampel: fonstret matas obrutet av process() sjalv,
 * och alla dtHop-harledda tidskonstanter (EMA-alfor, kick-decay, activeMs ...)
 * skalar automatiskt eftersom Analyser raknar dtHop = hop/rate. Kraver ingen
 * andring i audio-analyser (Pi:ns analyser.js ar root-agd och deployas inte
 * fil-for-fil). Hop-RAKNADE konstanter i analysatorn (kickSeed<400 = warmup,
 * onset-median-fonster) blir N ggr langre i tid - samma pris som "hop 256 pa
 * riktigt" skulle ha. Paketperioden (ANALYSER_HOP * BAND_EVERY_HOPS), ljud-
 * klockan (satts VARJE 128-hop), landmarkenas tidsbas och band-cadencen rors
 * inte. Tak 4 = fftSize/128: fonstret far inte glida langre an sig sjalvt.
 */
const FFT_EVERY = (() => {
  const raw = process.env.LOTUS_FFT_EVERY;
  const n = raw === undefined ? 1 : Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 1 && n <= 4 ? n : 1;
})();
if (FFT_EVERY !== 1) console.log(`[ALSA] LOTUS_FFT_EVERY=${FFT_EVERY}: analysator-hop ${ANALYSER_HOP * FFT_EVERY} (${(SAMPLE_RATE / (ANALYSER_HOP * FFT_EVERY)).toFixed(1)} Hz), paketperiod oforandrad`);

/**
 * Sann dirigent-takt: emitBands fyras var BAND_EVERY_HOPS:te analysator-hop.
 * 128 × 5 / 48000 = 13.333… ms → 75 Hz (INTE 100 Hz som gamla kommentarer påstod).
 */
export const FRAME_MS = (ANALYSER_HOP * BAND_EVERY_HOPS / SAMPLE_RATE) * 1000;

// TVÅ TAPPAR (2026-08-24): ring-bufferten innehåller RÅ (o-gainad) mic-signal.
//  • ANALYS-tappen: RÅ signal → analysatorns AGC gör HELA gainen dynamiskt
//    (mål 0.8 = 80 % med headroom). INGEN fast pre-gain: en fast faktor före
//    AGC:n kan bränna in klippning som AGC:n inte kan ta bort (uppmätt v1.0.743:
//    level pinnad 100 → ostabilt beat-lås). Klampen höjs istället till 600× så
//    AGC:n själv når målet från rå mic-nivå. Tystnad hanteras av noiseFloor-
//    gaten i analysatorn (AGC:n fryser då och förstärker inte mic-brus).
//    Användarens gain rör ALDRIG denna väg.
//  • LJUS-tappen: egen linjär RMS × micGain (tvåpunkts Sonos-kurva) → brightness.
//    Ingen AGC, ingen normalisering → gainen är effektiv hela vägen till lampan.
const ANALYSER_CFG = {
  sampleRate: SAMPLE_RATE,
  hopSize: ANALYSER_HOP * FFT_EVERY,   // se FFT_EVERY: analysatorn far sanningen om sin hop
  // Percentil-AGC: 0.75 är ett TAK för topparna (95:e percentilen), inte ett medel.
  autoGainTarget: 0.75,
  maxGain: 200,
  noiseFloor: 0.0015,
  // A/B-kontrollerad DSP: log-kompression, per-bin-whitening och novelty-normalisering.
  // AV SOM STANDARD (2026-09-19): 09-04-bygget ignorerade flaggan tyst; nar ett HEAD-bygge deployades 17:10
  // slog den till skarpt for forsta gangen och tempotraffen foll 30/64 -> 12/64 pa samma korpus (bench.mjs),
  // live 50 % -> 16 % ok. LOTUS_ONSET_ENH=1 slar pa den - bara efter korbanksvinst.
  onsetEnhancements: process.env.LOTUS_ONSET_ENH === '1',
};
const analyser = createAnalyser(ANALYSER_CFG);
analyser.setGainLock(false);

/**
 * UPPVARMNING I BAKGRUNDEN (2026-10-04, portad fran pi-dmx warmup.ts). V8 optimerar process() forst nar den varit het en
 * stund och kastar optimerad kod varje gang en gren kors forsta gangen (drop, tystnad, latgrans, tempokandidat) - matt pa
 * lotus: 0,3-0,85 s ren CPU-stallar de forsta 1-2 min efter varje kallstart (omstart 05:00, deploy). En SKRAP-instans med
 * samma konfig och samma roll (fast vid LOTUS_ANALYSER_SPLIT, annars all) kor DMX:s 74 s-klipp i bitar om hogst
 * LOTUS_WARMUP_BUDGET_MS (4) per setImmediate-varv -> samma funktioner och objektformer blir varma, tillstandet kastas.
 * Bitarna halls korta (ALSA-bufferten) - pi-dmx 09-27: en synkron variant blockerade event-loopen 30-50 s.
 * LOTUS_WARMUP=<sokvag> valjer fil, LOTUS_WARMUP=0 stanger av.
 */
export function warmUpAnalyserInBackground(path: string, done: (r: { hops: number; ms: number; secs: number } | null) => void): void {
  let d: Buffer;
  try { d = readFileSync(path); } catch { done(null); return; }
  if (d.length < 48 || d.toString('ascii', 0, 4) !== 'RIFF' || d.readUInt16LE(22) !== 1 || d.readUInt32LE(24) !== SAMPLE_RATE || d.readUInt16LE(34) !== 16) { done(null); return; }
  const n = (d.length - 44) >> 1, HOP = ANALYSER_CFG.hopSize;
  const BUDGET_MS = Math.max(1, Math.min(50, Number(process.env.LOTUS_WARMUP_BUDGET_MS) || 4));
  const split = process.env.LOTUS_ANALYSER_SPLIT === 'worker' || process.env.LOTUS_ANALYSER_SPLIT === 'inline';
  // Ingen worker kopplas till skrapets ringbuffert - fast-rollen skriver bara (blockerar aldrig) och laser ett tomt tillstand.
  const an = split ? new AnalyserClass(ANALYSER_CFG, { role: 'fast', split: createSplitBuffers() }) : new AnalyserClass(ANALYSER_CFG);
  an.setGainLock(false);
  const buf = new Float32Array(HOP);
  const t0 = performance.now();
  let hops = 0, off = 0;
  const step = (): void => {
    // ALDRIG SAMTIDIGT MED MUSIK (matt 16:51: deploy-omstart mitt i en lat -> 17 sena tickar 44-430 ms medan uppvarmningen
    // korde). Uppvarmningen ar till for tomgang (omstarten 05:00); ar micen oppen avbryts den - koden varms da av musiken sjalv.
    if (isMicActive()) { console.warn(`[warmup] avbruten efter ${hops} hop: micen ar oppen (musik)`); done(null); return; }
    try {
      const tSlice = performance.now();
      do {
        for (let i = 0; i < HOP; i++) buf[i] = d.readInt16LE(44 + (off + i) * 2) / 32768;
        an.setVirtualClock((off * 1000) / SAMPLE_RATE);
        an.process(buf);
        hops++; off += HOP;
      } while (off + HOP <= n && performance.now() - tSlice < BUDGET_MS);
    } catch (e) {
      console.warn(`[warmup] avbruten efter ${hops} hop: ${(e as Error)?.message ?? e}`);   // skrapet far aldrig falla motorn
      done(null); return;
    }
    if (off + HOP <= n) setImmediate(step);
    else done({ hops, ms: performance.now() - t0, secs: n / SAMPLE_RATE });
  };
  setImmediate(step);
}

// ── LANDMARKEN: var i inspelningen ar vi? ──────────────────────────────────
//
// Analysatorn har redan en krok pa 2048-magnituden (setSpectrumSink, 125 Hz).
// Ingen extra FFT behovs — landmarkena faller ut ur spektrum som anda raknas.
//
// TIDSBASEN KOMMER FRAN LJUDET, inte fran vaggklockan. Antalet mottagna sampel
// delat med samplingsfrekvensen ar exakt samma tidslinje vid inspelning som vid
// uppspelning; en vaggklocka hade drivit isar dem och gjort matchningen suddig.
//
// KOSTNADSSPARR: ingen lyssnare -> fingeravtrycket rors inte alls. pi-dmx matte
// att for manga par per ruta drev motorn fran 42 % till 98 % CPU och gav
// SYNLIGT FLIMMER i render-loopen. Har ska kostnaden vara noll nar ingen bryr
// sig, och matas innan den far vara pa.
const fingerprinter = new Fingerprinter();
const fpScratch: Landmark[] = [];
let _onLandmarks: ((lm: Landmark[]) => void) | null = null;
let _fpFrames = 0;
let _fpEmitted = 0;

/** Lyssna pa landmarken. null stanger av hela vagen. */
export function onLandmarks(fn: ((lm: Landmark[]) => void) | null): void {
  _onLandmarks = fn;
  if (!fn) fingerprinter.reset();
  analyser.setSpectrumSink(fn ? spectrumSink : null);
}

/** Latbyte -> ingen parbildning over latgransen. */
export function resetLandmarks(): void { fingerprinter.reset(); }

/**
 * LJUDHARDAD TID, ms sedan motorstart.
 *
 * Rakas ur ANTALET BEARBETADE HOP, inte ur vaggklockan: samma tidslinje galler
 * da vid inspelning och vid uppspelning, och den driver aldrig mot ljudet.
 *
 * FALLGROP: `analyserSamplesReceived` ser ut som en samplingsraknare men ar en
 * BUFFERTNIVA — den rakas upp och dras sedan ner for varje uttagen hop, sa den
 * pendlar mellan 0 och 127. Anvands den som klocka star tiden still: uppmatt gav
 * det 7390 spektrumrutor och NOLL landmarken, eftersom fingerprint-rutan aldrig
 * blev fardig.
 */
const HOP_MS = (ANALYSER_HOP / SAMPLE_RATE) * 1000;
/**
 * LJUDKLOCKAN AR PA SOM DEFAULT (LOTUS_AUDIO_CLOCK=0 stanger av).
 *
 * MATT 2026-09-04, samma lat pa bada sidor, AV/PA vaxlat var 90:e s inuti
 * laten, 17 segment, ~2300 onset-intervall per villkor (tools/kick-ab.py):
 *   ALLA          AV  MAD 5,67 ms  p90 22,7    PA  MAD 4,63 ms  p90 21,1
 *   NEW CLUB MIX  AV  MAD 5,67     p90 21,4    PA  MAD 4,30     p90 20,5
 * Battre pa varje rad, -18 % samlad median-jitter. Effekten ar verklig men
 * liten (~1 ms) — taktslaget ar ~450 ms och BLE-latensen 132.
 *
 * Tva tidigare A/B sade "ingen vinst" — de matte beatErr (musikens egen
 * fasspridning) pa OLIKA latar, och en 200 s korning var for kort. Lardomen:
 * matt som isolerar det man andrar, samma lat, nog med data.
 *
 * Mic-omstartsrisken (ljudklockan star still medan offset-filtret slapar) ar
 * stangd med en diskontinuitetsvakt i Analyser.setAudioClockMs.
 */
let AUDIO_CLOCK_ON = process.env.LOTUS_AUDIO_CLOCK !== '0';
/**
 * Runtime-brytare (fran kalibreringen `audioClock`). Kravdes for en arlig A/B:
 * miljovariabeln kraver omstart, och omstarten korsade en latgrans — darav
 * "olika latar" i forsta forsoket. Med den har kan villkoret vaxlas INUTI samma
 * lat utan att rora BLE-lanken. AV nollstaller analysatorns ljudklocka, annars
 * hade wallNow() fortsatt pa en stillastaende audioClockMs.
 */
export function setAudioClockEnabled(on: boolean): void {
  if (on === AUDIO_CLOCK_ON) return;
  AUDIO_CLOCK_ON = on;
  if (!on) analyser.clearAudioClock();
}
export function audioClockMs(): number { return fpHopCount * HOP_MS; }

/** Rakneverk for att kunna mata att vagen lever och hur tat den ar. */
export function getLandmarkStats(): { frames: number; emitted: number } {
  return { frames: _fpFrames, emitted: _fpEmitted };
}

function spectrumSink(mag: Float32Array, binHz: number): void {
  const cb = _onLandmarks;
  if (!cb) return;
  _fpFrames++;
  fpScratch.length = 0;
  fingerprinter.push(mag, binHz, fpHopCount * HOP_MS, fpScratch);
  if (fpScratch.length) { _fpEmitted += fpScratch.length; cb(fpScratch); }
}
const analyserScratch = new Float32Array(ANALYSER_HOP * FFT_EVERY);   // N kontiguerliga 128-block, se FFT_EVERY
// Forberedda vyer per block (ingen subarray-allokering 375 ggr/s i hop-loopen).
const analyserSlots: Float32Array[] = Array.from({ length: FFT_EVERY }, (_, j) => analyserScratch.subarray(j * ANALYSER_HOP, (j + 1) * ANALYSER_HOP));
let fftSlot = 0;   // vilket block nasta hop fyller; process() nar alla N ar fyllda

let analyserSamplesReceived = 0;
let latestFrame: Frame | null = null;
export function getLatestFrame(): Frame | null { return latestFrame; }
/** Väggklocka (ms) då senaste framen producerades — färskhetsguard hos motorn. */
export function getLatestFrameAt(): number { return _mn.latestFrameAt; }
/** Mata analysatorn med motorns PLL-grid → kick-grindning + taktfas (barShift). */
export function setAnalyserBeatGrid(grid: { bpm: number; anchorMs: number } | null): void {
  analyser.setBeatGrid(grid);
}
/** Klockans ihållande fasfel (andel av ett slag) - telemetri till UI:t. */
export function getAnalyserBeatErr(): number { return analyser.clockOut.beatErr ?? 0; }
/** Mjuk låtbytes-hint till tempo-sökningen (Sonos trackName ändrades). */
export function hintAnalyserTrackChange(windowMs = 5000): void {
  analyser.hintTrackChange(windowMs);
}
/** LÅTENS MINNE (11-13): Sonos-spåret är EN låt (inte mix/radio/tv) - då är Sonos låtgräns säker och klockan samlar bevis över hela
 *  låten i stället för de senaste sekunderna (analysatorns boundSure, se analyserClock). */
export function setAnalyserBoundSure(on: boolean): void { analyser.boundSure = on; }
export function getAnalyserBoundSure(): boolean { return analyser.boundSure; }


// ── Analyser cost budget (ms per 128-hop @ 375 Hz) ──────────────────────────
// Budget = 1000/375 ≈ 2.67 ms per hop. Överskrids den kappar ALSA bufferten
// och samples försvinner tyst → "ljuset känns segt" utan hög CPU. Mät ms/hop,
// INTE CPU-% (referens: DMX Zero 2W 1.03–1.26 ms/hop, spak = BIG_EVERY).
// EMA + max över senaste ~1s (~375 hops) exponeras via getAnalyserCost().
const ANALYSER_BUDGET_MS = (1000 / 375) * FFT_EVERY; // ≈2.667 per 128-hop; ett process()-anrop tacker FFT_EVERY hop
let analyserMsEMA = 0;                 // α=0.02 → ~50-hop tidskonstant
let analyserMsMax = 0;                 // sedan senaste getAnalyserCost()-läsning
let analyserHopCount = 0;
/**
 * EGEN, ALDRIG NOLLSTALLD hop-raknare — landmarkenas tidsbas.
 *
 * `analyserHopCount` duger inte: `resetFluxState()` nollstaller den, och den
 * anropas bland annat vid latbyte. Tiden skulle da hoppa bakat mitt i en
 * matchning och lasningen falla isar.
 */
let fpHopCount = 0;
/** Senaste slagens ra kickAtMs — fylls per FRAME, sa inget slag missas. */
const KICK_RING = 64;
const _kickRing = new Float64Array(KICK_RING);
let _kickPos = 0, _kickLast = 0;
export function getRecentKicks(): number[] {
  return Array.from(_kickRing).filter((v) => v > 0).sort((x, y) => x - y);
}
/** Som getRecentKicks men utan allokering (skrapjakten 10-18; motorn laser ringen flera ganger per sekund): de positiva
 *  kicktiderna stigande i out (minst KICK_RING lang), returnerar antalet. Samma tal i samma ordning. */
export function getRecentKicksInto(out: Float64Array): number {
  let n = 0;
  for (let i = 0; i < KICK_RING; i++) { const v = _kickRing[i]; if (v > 0) out[n++] = v; }
  for (let i = 1; i < n; i++) { const v = out[i]; let j = i - 1; while (j >= 0 && out[j] > v) { out[j + 1] = out[j]; j--; } out[j + 1] = v; }
  return n;
}
/** Senaste slagets kickAtMs (0 = inget an). Allokeringsfri - PLL:en laser den varje tick. */
export function getLatestKickAt(): number { return _kickLast; }

// ── FIN ENERGIKURVA under inspelning ───────────────────────────────────────
//
// Refinern raknade den forr ur WAV-filen i 100 ms-steg. Det ar bara 10 Hz, och
// showen laser den 50 ganger i sekunden — sa varje trumslags ATTACK smetades ut
// over ett helt hundradels-fonster. Uppmatt borjade ljuset stiga 120 ms FORE
// slaget, medan realtidsvagen (som ser 375 Hz) stiger pa slaget.
//
// Motorn har ljudet i full upplosning under inspelningen anda, sa den bygger
// kurvan sjalv i showens egen takt. Da ar det ocksa SAMMA signalvag som realtid,
// en annan berakning pa en fil.
// EXAKT showens steg. En energipunkt per showsteg gor uppspelningen till en
// aterGIVNING och inte en interpolation: det som lagrades ar det som spelas.
const FINE_STEP_MS = 20;
const FINE_SAMPLES = Math.round(SAMPLE_RATE * FINE_STEP_MS / 1000);
let _fine: number[] | null = null;
let _fineSum = 0, _fineN = 0;

/** Borja samla fin energi (vid inspelningsstart). */
export function startFineEnergy(): void { _fine = []; _fineSum = 0; _fineN = 0; }
/** Avsluta och lamna kurvan. null om ingen samling pagick. */
export function stopFineEnergy(): { energy: number[]; stepMs: number } | null {
  const e = _fine; _fine = null;
  return e && e.length > 20 ? { energy: e, stepMs: FINE_STEP_MS } : null;
}
let analyserOverBudgetCount = 0;       // hops > budget sedan senaste läsning
export function getAnalyserCost(): { msEMA: number; msMax: number; hops: number; overBudget: number; budgetMs: number; split: ReturnType<Analyser['getSplitStats']> } {
  // split: delad analysator (LOTUS_ANALYSER_SPLIT=worker): workerns lagg/kostnad/tappade records, null = odelad.
  const out = { msEMA: analyserMsEMA, msMax: analyserMsMax, hops: analyserHopCount, overBudget: analyserOverBudgetCount, budgetMs: ANALYSER_BUDGET_MS, split: analyser.getSplitStats() };
  analyserMsMax = 0;
  analyserOverBudgetCount = 0;
  return out;
}

// ── FFT frame counter (for diagnostics: faktisk frames/s från ALSA → FFT) ──
let _fftFrameCount = 0;
export function getFFTFrameCount(): number { return _fftFrameCount; }

// ── ACR-capture: valbar rå-PCM-tap för ACRCloud-igenkänning ──
// Tappar rå vänster-kanal PRE-gain/PRE-EQ (renast fingerprint), decimerar
// 48k→8k (var 6:e sample) och buffrar Int16 mono. Bakom flagga → noll arbete
// när av (V8 eliminerar grenen i hot-path, samma mönster som DEBUG).
const ACR_SAMPLE_RATE = 8000;
const ACR_DECIM = SAMPLE_RATE / ACR_SAMPLE_RATE; // 6
const ACR_SECONDS = 10;
const ACR_MAX_SAMPLES = ACR_SAMPLE_RATE * ACR_SECONDS; // 80000
let acrCaptureActive = false;
let acrBuf = new Int16Array(ACR_MAX_SAMPLES);
let acrLen = 0;
let acrDecimCount = 0;

// ── INSPELAREN (flyttad 2026-09-24 till recorder/recorder.ts) ─────────
// Forbuffert, ra-fangst och fangstlogik bor i en egen modul BREDVID analysatorn (samma fil i pi-dmx).
// Input-lagret lamnar bara rasamplen (vanster kanal, fore gain/EQ - samma som forr) per callback.
// Funktionerna nedan finns kvar som tunna delegater sa konfigservern och ovriga anropare ar orda.
let _recorder: Recorder | null = null;
let _recScratch = new Float32Array(1024);
/** Koppla inspelaren till input-lagret (null kopplar ur). */
export function attachRecorder(r: Recorder | null): void { _recorder = r; }
export function getRecorder(): Recorder | null { return _recorder; }
export function enablePreroll(on: boolean): void { _recorder?.enablePreroll(on); }
/** Vaggklocka for WAV:ens sample 0 och hur manga sampel som kom ur forbufferten. */
export function getRawCaptureMeta(): { startWallMs: number; prerollSamples: number; rate: number } {
  return _recorder ? _recorder.rawMeta() : { startWallMs: 0, prerollSamples: 0, rate: 16000 };
}
/** Starta en ra-fangst (se Recorder.startRaw). Utan inspelare: 0. */
export function startRawCapture(seconds: number, label?: string, fullRate = false, prerollS = 0): number {
  return _recorder ? _recorder.startRaw(seconds, label, fullRate, prerollS) : 0;
}
export function getRawCaptureStatus(): { active: boolean; seconds: number; done: boolean; label: string } {
  return _recorder ? _recorder.rawStatus() : { active: false, seconds: 0, done: false, label: '' };
}
/** Filnamnsvanligt latnamn, t.ex. "ricky-rose-utan-dig-90". Tomt om inget angavs. */
export function getRawCaptureLabel(): string { return _recorder ? _recorder.rawLabel() : ''; }
/** WAV av det som samlats. Frigör bufferten — den behövs inte i drift. */
export function getRawCaptureWav(): Buffer | null { return _recorder ? _recorder.takeWav() : null; }

/** Starta en ~10s rå-PCM-capture (8kHz mono) för ACR-identifiering. */
export function startAcrCapture(): void {
  acrLen = 0;
  acrDecimCount = 0;
  acrCaptureActive = true;
}

/** Avbryt pågående ACR-capture utan att bygga WAV. */
export function stopAcrCapture(): void {
  acrCaptureActive = false;
  acrLen = 0;
}

/** True när ~10s samlats. */
export function isAcrCaptureReady(): boolean {
  return acrLen >= ACR_MAX_SAMPLES;
}

/** Bygg WAV-buffer från capturad PCM. null om inte tillräckligt samlat. */
export function getAcrCaptureWav(): Buffer | null {
  if (acrLen < ACR_SAMPLE_RATE * 3) return null; // minst 3s
  acrCaptureActive = false;
  const dataBytes = acrLen * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  // RIFF header
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);          // PCM chunk size
  buf.writeUInt16LE(1, 20);           // PCM format
  buf.writeUInt16LE(1, 22);           // mono
  buf.writeUInt32LE(ACR_SAMPLE_RATE, 24);
  buf.writeUInt32LE(ACR_SAMPLE_RATE * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32);           // block align
  buf.writeUInt16LE(16, 34);          // bits per sample
  buf.write('data', 36);
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < acrLen; i++) buf.writeInt16LE(acrBuf[i], 44 + i * 2);
  return buf;
}

// NOTE: applyHighShelfSample inlined directly into onAudioData hot loop
// (function call overhead per sample × 1920/cb = measurable on Pi Zero 2W).

/**
 * Härled motorns BandResult ur analysatorns senaste frame. INGEN egen FFT —
 * spektrumet är redan beräknat en gång i audio-analyser.
 *   bassRms/midHiRms : spektral ANDEL (frame.subShare/midHiShare) × ljus-amplituden
 *   totalRms         : ljus-amplituden = frame.inputRms × micGain (ingen AGC)
 *   flux             : analysatorns bredbands-flux (skarp, för onset)
 *   bassFlux         : summerad per-band-onset under beatCutoffHz (kick/bas)
 */
// Återanvänd buffert — emitBands körs 100 Hz, ingen per-frame allokering.
const _onsetScratch = new Float64Array(8);

function emitBands(frame: Frame): void {
  const o = frame.onset;
  // NIVÅN UR ANALYSATORN (11-29, ägaren: "in i analysator skall rå ljuddata gå. Ut skall vi få full information om ljudet"):
  // amplituden = frame.inputRms (ingångens nivå utan AGC, rå per hopp sedan 11-29, analysatorns snabba väg) × micGain (tvåpunkts Sonos-kurva).
  // Förr räknades den här ur mikrofonens råa block-RMS (lightRawRms, som nu bara mäter mic-hälsan, den lärda gainen och synken).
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

  // DIRIGENTEN v2: shape = sektionsrelativ energi. levelVU är uppmätt för platt
  // på riktiga låtar; intensity följer uppbyggnader och breakdowns.
  latestBands.bassShare = lowFrac;
  latestBands.hiShare = hiFrac;

  // Nivå-hälsa på den LINJÄRA totalnivån (samma tal som input-baren visar).
  // Inte max(bass, midHi) — de är andelar mot 0.5 och pinnas nära 1.0.
  const be = latestBands.totalRms;
  if (be > healthBandPeakWin) healthBandPeakWin = be;
  if (be >= 1) healthClipFrames++;
  healthFrames++;


  // bassFlux: onset-energi i banden under cutoffen. Onsets är 0..1 per band;
  // medelvärdet håller samma storleksordning som gamla flux (0.05–0.5) så
  // processOnsets absoluta golv (0.045) och median-prominens gäller oförändrat.
  const onsets = _onsetScratch;
  onsets[0] = o.sub; onsets[1] = o.kick; onsets[2] = o.bass; onsets[3] = o.lowMid;
  onsets[4] = o.mid; onsets[5] = o.highMid; onsets[6] = o.treble; onsets[7] = o.air;
  let bf = 0;
  for (let i = 0; i < beatCutoffBands; i++) bf += onsets[i];
  latestBands.bassFlux = bf / beatCutoffBands;

  // Liten bassFlux-additiv (~0–0.15) ger beat-punch utan att suga ihop formen.
  const beatPunch = Math.min(0.15, latestBands.bassFlux * 0.25);
  latestBands.shape = Math.min(1, Math.max(0, frame.intensity + beatPunch));

  if (DEBUG_ENABLED) {
    debugTickCount++;
    if (debugTickCount >= DEBUG_INTERVAL) {
      dlog(`[ALSA-DBG] peak=${debugPeakRaw.toFixed(5)} bass=${latestBands.bassRms.toFixed(6)} midHi=${latestBands.midHiRms.toFixed(6)} total=${latestBands.totalRms.toFixed(6)} flux=${latestBands.flux.toFixed(6)} bassFlux=${latestBands.bassFlux.toFixed(6)}`);
      debugTickCount = 0;
      debugPeakRaw = 0;
    }
  }

  _mn.lastFFTTimestamp = performance.now();
  _fftFrameCount++;

  if (_onFluxReady) _onFluxReady();
  if (_onFFTReady) _onFFTReady(latestBands);
}

export function getLatestBands(): BandResult {
  return latestBands;
}

export function resetFluxState(): void {
  latestBands.bassRms = 0;
  latestBands.midHiRms = 0;
  latestBands.totalRms = 0;
  _mn.lightRawRms = 0;
  latestBands.flux = 0;
  latestBands.bassFlux = 0;
  latestBands.shape = 0;
  bandHopCounter = 0;
  // Analysatorns AGC startas om — men SEEDAD från kalibreringen (se
  // seedAnalyserGain) istället för 1×, så den är i rätt storleksordning direkt.
  seedAnalyserGain('reset');

  latestFrame = null;
  _mn.latestFrameAt = 0;
  analyserSamplesReceived = 0;
  fftSlot = 0;
  analyserMsEMA = 0; analyserMsMax = 0; analyserHopCount = 0; analyserOverBudgetCount = 0;
}


/** Return timestamp (performance.now) of last FFT completion */
export function getLastFFTTimestamp(): number {
  return _mn.lastFFTTimestamp;
}

let capture: any = null;
// LÄGSTA LATENS: hw:0,0 = rå hårdvara, ingen ALSA plugin-konvertering.
// Kräver att engine matchar exakt format som soundcardet stödjer (INMP441
// via google-voicehat-soundcard overlay = S32_LE 48kHz stereo — vilket är
// precis vad vi konfigurerar i startMic). plughw skulle ge ~1-2ms extra.
let currentDevice = process.env.ALSA_DEVICE ?? 'hw:0,0';
// INMP441 (Google voiceHAT-soundcard overlay) levererar bara S32_LE.
// Default till S32_LE; kan överridas via ALSA_FORMAT env för andra mikar.
let currentFormat: 'S16_LE' | 'S32_LE' = (process.env.ALSA_FORMAT as any) ?? 'S32_LE';
const BYTES_PER_SAMPLE = currentFormat === 'S32_LE' ? 4 : 2;



// Software mic gain — multiplier applied to raw PCM samples before processing.
// EN GAIN-KÄLLA (2026-08-23): tvåpunkts-kurvan mot Sonos-volym är ALLTID gainen.
// Inget "manuellt läge", ingen adaptiv AGC, ingen auto-omkalibrering. Saknas
// cal-punkter används micGainBase som ren fallback (och som mål för engångs-
// verktyget "kalibrera automatiskt").
let micGainBase = 75.0;  // fallback innan kurvan är satt (RAW_SCALE=5 borta → ~5× högre tal)
let micGainAuto = 75.0;  // gain interpolerad från Sonos-volym (kurvan)
// micGain borttagen (FIX 2) — micGainAuto ÄR den effektiva gainen; enda writern
// var `micGain = micGainAuto`. Seed-on-large-change jämför nu ny vs förra värdet.
let prevGainForSeed = 75.0;

function updateEffectiveGain(): void {
  const prev = prevGainForSeed;
  prevGainForSeed = micGainAuto;
  // Din kalibrering är en MÄTNING av rummets nivå vid en given Sonos-volym —
  // alltså exakt den information AGC:n annars måste jobba upp sig till. Vi
  // SEEDAR därför analysatorns AGC-startvärde när kurvan flyttar sig markant
  // (>1.5× upp/ner). Det är bara ett startvärde: AGC:n fortsätter fritt och
  // ingen användar-gain rör rå-PCM:en eller ringen.
  if (prev > 0 && (micGainAuto / prev > 1.5 || prev / micGainAuto > 1.5)) seedAnalyserGain('gain-change');
}

/** Seedar analysatorns AGC från ljus-kalibreringen (storleksordning, inte exakt).
 *  Ljus-tappen är kalibrerad så att rms × micGain ≈ 1 vid topparna; AGC:n siktar
 *  på 0.8 av snitt-envelopen, så micGain är rätt storleksordning att börja på. */
function seedAnalyserGain(reason: string): void {
  const seed = Math.max(0.5, Math.min(AUTO_GAIN_MAX, micGainAuto));
  analyser.resetGain(seed);
  dlog(`[ALSA] AGC seedad till ${seed.toFixed(1)}x från kalibreringen (${reason})`);
}

export function getMicGain(): number { return micGainBase; }

export function getEffectiveGain(): number { return micGainAuto; }
export function getAutoGainMultiplier(): number { return micGainAuto; }

/** Sätt gain direkt (engångs-kalibreringsverktyget). Kurvan skriver över den
 *  vid nästa volym-recompute — punkterna är auktoritativa. */
export function setMicGain(gain: number): void {
  micGainBase = Math.max(0.1, Math.min(AUTO_GAIN_MAX, gain));
  micGainAuto = micGainBase;
  updateEffectiveGain();
  saveMicState();
  dlog(`[ALSA] Mic gain set directly to ${micGainBase.toFixed(1)}x`);
}


/** Two-point gain calibration — ENDA gain-källan (manuell, deterministisk kurva).
 *  Cal-punkterna är absoluta gain-värden, interpolerade på Sonos-volym. */
export interface GainCalPoint { vol: number; gain: number; }

// Defaults = live-intrimmade värden (v1.0.749, 2026-08-25): full 0–100 % span,
// pinnat 7 %, 0 % input-klipp efter percentil-AGC:n (mål 0.75).
// Live-intrimmade defaults (2026-08-25) — gäller tills storage laddar egna punkter.
let calPoint1: GainCalPoint | null = { vol: 12, gain: 12 };
let calPoint2: GainCalPoint | null = { vol: 45, gain: 1.2 };
let lastSonosVol: number | null = null;  // cachat för live-omräkning vid slider-change
const AUTO_GAIN_MAX = 300.0;
const AUTO_GAIN_MIN = 0.1;

// ── Mic-gain kalibrering (15s mätning, target RMS 0.35) ──
// Samlar rawPre² (pre-gain, post-format-normalisering) → beräknar refGain så att
// vid nuvarande ljudnivå ger den effektiva signalen target-RMS. Låter användaren
// trycka en knapp när musiken spelar på en normal-nivå.
const MIC_CAL_TARGET_RMS = 0.35;
const MIC_CAL_DURATION_MS_DEFAULT = 15000;
let micCalActive = false;
let micCalSumSq = 0;
let micCalCount = 0;
let micCalStartAt = 0;
let micCalDurationMs = MIC_CAL_DURATION_MS_DEFAULT;
let micCalTargetRms = MIC_CAL_TARGET_RMS;
let micCalLastResult: { ok: boolean; measuredRms: number; newGain: number; oldGain: number; targetRms: number; samples: number; at: number } | null = null;

export function startMicGainCalibration(opts?: { durationMs?: number; targetRms?: number }): { started: boolean; durationMs: number; targetRms: number } {
  micCalDurationMs = Math.max(2000, Math.min(60000, opts?.durationMs ?? MIC_CAL_DURATION_MS_DEFAULT));
  micCalTargetRms = Math.max(0.05, Math.min(0.9, opts?.targetRms ?? MIC_CAL_TARGET_RMS));
  micCalSumSq = 0;
  micCalCount = 0;
  micCalStartAt = performance.now();
  micCalActive = true;
  dlog(`[ALSA] Mic-gain calibration started (${micCalDurationMs}ms, target RMS ${micCalTargetRms.toFixed(2)})`);
  return { started: true, durationMs: micCalDurationMs, targetRms: micCalTargetRms };
}

export function getMicGainCalibrationStatus() {
  if (micCalActive) {
    const elapsed = performance.now() - micCalStartAt;
    return {
      active: true,
      elapsedMs: Math.round(elapsed),
      durationMs: micCalDurationMs,
      targetRms: micCalTargetRms,
      samples: micCalCount,
      lastResult: micCalLastResult,
    };
  }
  return { active: false, lastResult: micCalLastResult };
}

function finishMicCalibration(): void {
  micCalActive = false;
  if (micCalCount < 100) {
    dlog(`[ALSA] Mic-gain calibration: too few samples (${micCalCount}), aborting`);
    micCalLastResult = { ok: false, measuredRms: 0, newGain: micGainBase, oldGain: micGainBase, targetRms: micCalTargetRms, samples: micCalCount, at: Date.now() };
    return;
  }
  const measuredRms = Math.sqrt(micCalSumSq / micCalCount);
  if (measuredRms < 1e-6) {
    dlog(`[ALSA] Mic-gain calibration: silence (rms=${measuredRms.toExponential(2)}), aborting`);
    micCalLastResult = { ok: false, measuredRms, newGain: micGainBase, oldGain: micGainBase, targetRms: micCalTargetRms, samples: micCalCount, at: Date.now() };
    return;
  }
  const oldGain = micGainBase;
  const newGain = Math.max(0.1, Math.min(AUTO_GAIN_MAX, micCalTargetRms / measuredRms));
  micGainBase = newGain;
  micGainAuto = newGain;
  updateEffectiveGain();
  saveMicState();
  micCalLastResult = { ok: true, measuredRms, newGain, oldGain, targetRms: micCalTargetRms, samples: micCalCount, at: Date.now() };
  dlog(`[ALSA] Mic-gain calibration DONE: measuredRms=${measuredRms.toFixed(4)} → base gain ${oldGain.toFixed(2)}x → ${newGain.toFixed(2)}x (target ${micCalTargetRms.toFixed(2)})`);
}


/** Kurvan är alltid gain-källan — behålls för API-kompatibilitet. */
export function isAutoGainEnabled(): boolean { return true; }

export function getGainCalPoints(): { point1: GainCalPoint | null; point2: GainCalPoint | null } {
  return { point1: calPoint1, point2: calPoint2 };
}

/** A3: cal-gain måste vara positiv och finit — annars ger Math.log() NaN som
 *  förgiftar micGain → alla band-RMS → hela ljus-kedjan, utan återhämtning. */
function sanitizeCalPoint(p: GainCalPoint | null): GainCalPoint | null {
  if (!p) return null;
  if (!Number.isFinite(p.vol) || !Number.isFinite(p.gain)) return null;
  const gain = Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, p.gain));
  if (!(gain > 0)) return null;
  return { vol: Math.max(0, Math.min(100, p.vol)), gain };
}

export function setGainCalPoints(p1: GainCalPoint | null, p2: GainCalPoint | null): void {
  calPoint1 = sanitizeCalPoint(p1);
  calPoint2 = sanitizeCalPoint(p2);
  p1 = calPoint1; p2 = calPoint2;
  saveMicState();
  if (p1 && p2) {
    dlog(`[ALSA] Gain cal: point1=(vol=${p1.vol}, gain=${p1.gain.toFixed(1)}), point2=(vol=${p2.vol}, gain=${p2.gain.toFixed(1)})`);
    // Räkna om direkt från senast kända volym så slider-ändringar syns omedelbart
    if (lastSonosVol != null) recomputeAutoGain(lastSonosVol);
    else { micGainAuto = interpolateGain(p1.vol); updateEffectiveGain(); }
  }
}

function interpolateGain(sonosVolume: number): number {
  if (!calPoint1 || !calPoint2) return micGainBase;
  const v1 = calPoint1.vol, g1 = calPoint1.gain;
  const v2 = calPoint2.vol, g2 = calPoint2.gain;
  // A3: log(0)/log(neg) → -Inf/NaN. Bättre ett trubbigt base-gain än NaN i kedjan.
  if (!(g1 > 0) || !(g2 > 0) || !Number.isFinite(sonosVolume)) return micGainBase;
  if (v1 === v2) return g1;
  const logG1 = Math.log(g1), logG2 = Math.log(g2);
  const t = (sonosVolume - v1) / (v2 - v1);
  const logG = logG1 + t * (logG2 - logG1);
  const out = Math.exp(logG);
  if (!Number.isFinite(out)) return micGainBase;
  return Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, out));
}

// ── FIX 4b: lärd volym→gain, "lär → LÅS → sparat" (per volym) ──
// Anpassar sig mot SONOS-VOLYMEN, inte mot ljudnivån. Per volym ackumuleras ett
// STABILT AGGREGAT (löpande medel av 4s-p90 över alla låtar) — INTE en EMA som
// dras mot senaste låten. Efter lgLockAfterMs gate:ad musik låses ref:et och
// gainen står helt still. Omlärning sker explicit via relearnGain().
export type LgEntry = { ref: number; sum: number; count: number; learnMs: number; locked: boolean };

let lgEnabled = true;
let lgTarget = 0.6;
let lgWinSec = 4;
let lgLockAfterMs = 1_200_000;  // 20 min gate:ad musik → lås
const LG_SETTLE_MS = 3000;      // frys efter volymbyte
const LG_NOISE_FLOOR = 0.0015;  // under detta = tystnad
/** ROBUST INLARNING (2026-09-20 16:40). Brus i rummet 14:13-14:36 (bredbandigt, RMS 0,12-0,19 mot musikens 0,04) lardes in
 *  i vol 21: ref 0,157 mot grannarna 0,043/0,075 -> gain 3,8 i stallet for ~12 -> nivan under taket, motorn i permanent
 *  'breaking', ljuset platt ("lite dynamik"). Tva skydd: (1) ref = MEDIAN av fonstrens p90 (bunden ring), inte lopande medel;
 *  (2) ett fonster vars implicerade gain avviker > LG_PRIOR_RATIO fran tvapunktskurvan (manuell kalibrering) forkastas. */
const LG_PRIOR_RATIO = 2.5;
const LG_RING_MAX = 400;        // 400 x 4 s = 27 min fonster -> medianen tacker laset (20 min)
const lgWinHist = new Map<number, number[]>();   // vol -> fonstrens p90 (bunden)

const lgTable = new Map<number, LgEntry>();   // volym → tillstånd (persisteras)

let lgRing: number[] = [];
let lgRingVol: number | null = null;
let lgVolChangedAt = -1e9;
let _lgLastVol: number | null = null;
let lgLearnAllowed = false;      // sätts av index: spelar && ej TV-läge
let lgSaveTimer: ReturnType<typeof setTimeout> | null = null;

/** Gate:ar inlärningen. TV-läge har icke-normaliserat ljud → skulle korrumpera tabellen. */
export function setGainLearnGate(playing: boolean, tvMode: boolean): void {
  lgLearnAllowed = playing && !tvMode;
}

export function setLearnedGainParams(p: { enabled?: boolean; target?: number; winSec?: number; lockAfterMs?: number }): void {
  if (typeof p.enabled === 'boolean') lgEnabled = p.enabled;
  if (Number.isFinite(p.target) && (p.target as number) > 0) lgTarget = p.target as number;
  if (Number.isFinite(p.winSec) && (p.winSec as number) > 0) lgWinSec = p.winSec as number;
  if (Number.isFinite(p.lockAfterMs) && (p.lockAfterMs as number) > 0) lgLockAfterMs = p.lockAfterMs as number;
}

function scheduleLgSave(): void {
  if (lgSaveTimer) return;
  lgSaveTimer = setTimeout(() => { lgSaveTimer = null; saveMicState(); }, 30000);
  (lgSaveTimer as any)?.unref?.();
}

function gainFromRef(ref: number): number {
  return Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, lgTarget / ref));
}

function learnGainSample(): void {
  const blockRms = _mn.blockRms, blockSec = _mn.blockSec;   // (skrapjakten 10-18: forr argument, boxades per ljudperiod)
  if (!lgEnabled) return;
  const v = lastSonosVol;
  if (v == null || !(v > 0) || !lgLearnAllowed) return;
  if (v !== _lgLastVol) { _lgLastVol = v; lgVolChangedAt = performance.now(); }
  if (!(blockRms > LG_NOISE_FLOOR)) return;
  if (performance.now() - lgVolChangedAt < LG_SETTLE_MS) { lgRing.length = 0; return; }
  let e = lgTable.get(v);
  if (e && e.locked) return;                    // LÅST → rör inte
  if (lgRingVol !== v) { lgRing.length = 0; lgRingVol = v; }
  const winN = Math.max(8, Math.round(lgWinSec / Math.max(1e-4, blockSec)));
  lgRing.push(blockRms);
  if (lgRing.length > winN) lgRing.shift();
  if (lgRing.length < winN) return;
  const s = [...lgRing].sort((a, b) => a - b);
  const measured = s[Math.floor(s.length * 0.9)];
  if (!(measured > 0) || !Number.isFinite(measured)) return;
  // (2) RIMLIGHET mot tvapunktskurvan: brus/mattning ger fonster langt fran priorn -> raknas inte
  if (calPoint1 && calPoint2) {
    const prior = interpolateGain(v); const implied = gainFromRef(measured);
    if (prior > 0 && (implied / prior > LG_PRIOR_RATIO || prior / implied > LG_PRIOR_RATIO)) { lgRing.length = 0; return; }
  }
  if (!e) e = { ref: measured, sum: 0, count: 0, learnMs: 0, locked: false };
  // (1) AGGREGAT: median av fonstrens p90 (bunden ring) - ett langt avvikande parti (brus) far inte dra referensen
  let h = lgWinHist.get(v); if (!h) { h = []; lgWinHist.set(v, h); }
  h.push(measured); if (h.length > LG_RING_MAX) h.shift();
  const hs = [...h].sort((a, b) => a - b); e.ref = hs[hs.length >> 1];
  e.sum += measured;
  e.count += 1;
  e.learnMs += blockSec * 1000;
  if (e.learnMs >= lgLockAfterMs) {
    e.locked = true;
    dlog(`[ALSA] Lärd gain LÅST vid vol=${v}: ref=${e.ref.toFixed(5)} gain=${gainFromRef(e.ref).toFixed(2)}x`);
  }
  lgTable.set(v, e);
  scheduleLgSave();
}

/** Gain för en volym: lärt värde → interpolerade lärda grannar → tvåpunkts-prior. */
function learnedGainFor(v: number): number | null {
  const e = lgTable.get(v);
  if (e && e.ref > 1e-6) return gainFromRef(e.ref);
  const ks = [...lgTable.keys()].sort((a, b) => a - b);
  const lo = ks.filter(k => k <= v).pop();
  const hi = ks.find(k => k >= v);
  if (lo != null && hi != null && lo !== hi) {
    const rl = lgTable.get(lo)!.ref, rh = lgTable.get(hi)!.ref, t = (v - lo) / (hi - lo);
    const r = Math.exp(Math.log(rl) + t * (Math.log(rh) - Math.log(rl)));
    if (!(r > 1e-6)) return null;
    return gainFromRef(r);
  }
  return null;   // olärt → cold start (tvåpunkts-prior)
}

/** Lås upp en volym (eller alla) → lär om från prior. För rums-/uppställningsändring. */
export function relearnGain(vol?: number): void {
  if (vol == null) { lgTable.clear(); lgWinHist.clear(); }
  else { lgTable.delete(vol); lgWinHist.delete(vol); }
  lgRing.length = 0;
  lgRingVol = null;
  saveMicState();
  refreshAutoGain();
}

export function getLearnedGainState(): {
  enabled: boolean;
  target: number;
  lockAfterMs: number;
  entries: Array<{ vol: number; ref: number; gain: number; learnMs: number; locked: boolean }>;
} {
  return {
    enabled: lgEnabled,
    target: lgTarget,
    lockAfterMs: lgLockAfterMs,
    entries: [...lgTable.entries()].sort((a, b) => a[0] - b[0]).map(([vol, e]) => ({
      vol, ref: e.ref, gain: gainFromRef(e.ref), learnMs: Math.round(e.learnMs), locked: e.locked,
    })),
  };
}


function recomputeAutoGain(sonosVolume: number): void {
  // Volym 0 = mutad/ingen uppspelning, INTE "svag signal som behöver mer gain".
  // Tidigare AUTO_GAIN_MAX (300×) här → rumsbrus pinnade ljuset på 100 % i tyst rum.
  // Ren fallthrough duger inte: kurvan extrapolerar (vol 0 → ~28×). Att behålla
  // föregående gain är rätt i båda fallen: äkta mute → tystnadsgolvet tar ljuset
  // till idle ändå; falsk 0:a från pollning → ändringen blir osynlig. `!(v > 0)`
  // fångar även NaN.
  if (!(sonosVolume > 0)) return;
  if (lgEnabled) {
    const g = learnedGainFor(sonosVolume);
    if (g != null) { micGainAuto = g; updateEffectiveGain(); return; }
  }
  micGainAuto = interpolateGain(sonosVolume);
  updateEffectiveGain();
}

/** Kör periodiskt (1 Hz) så micGainAuto följer det långsamt förfinade ref:et. */
export function refreshAutoGain(): void {
  if (lastSonosVol != null) recomputeAutoGain(lastSonosVol);
}

export function setAutoGainFromVolume(sonosVolume: number): void {
  lastSonosVol = sonosVolume;
  recomputeAutoGain(sonosVolume);
  dlog(`[ALSA] Gain-kurva: vol=${sonosVolume} → gain=${micGainAuto.toFixed(2)}x`);
}


// Restore persisted state vid modulinit. Körs efter att alla let:s deklarerats.
// Krasch/restart mitt i låt → samma gain/cal som innan.
(function restoreMicState() {
  const s = loadMicState();
  if (!s) { dlog('[ALSA] No persisted mic-state found, using defaults'); return; }
  // A3: typeof NaN === 'number' → NaN slank igenom förr. Kräv finita värden.
  if (Number.isFinite(s.micGainBase)) micGainBase = Math.max(0.1, Math.min(AUTO_GAIN_MAX, s.micGainBase as number));
  const p1 = sanitizeCalPoint(s.calPoint1 ?? null);
  const p2 = sanitizeCalPoint(s.calPoint2 ?? null);
  if (p1) calPoint1 = p1;
  if (p2) calPoint2 = p2;
  if (s.learnedGain) {
    for (const [k, e] of Object.entries(s.learnedGain)) {
      const vol = Number(k);
      if (!Number.isFinite(vol) || vol <= 0 || !e || !Number.isFinite(e.ref) || !(e.ref > 0)) continue;
      lgTable.set(vol, {
        ref: e.ref,
        sum: Number.isFinite(e.sum) ? e.sum : e.ref,
        count: Number.isFinite(e.count) && e.count > 0 ? e.count : 1,
        learnMs: Number.isFinite(e.learnMs) ? e.learnMs : 0,
        locked: e.locked === true,
      });
    }
  } else if (s.learnedGainRefs) {
    // Migrera gammalt format (volym→number): gamla värdet blir seed, aggregatet
    // byggs om rent och mognar till lås.
    for (const [k, v] of Object.entries(s.learnedGainRefs)) {
      const vol = Number(k);
      if (Number.isFinite(vol) && vol > 0 && Number.isFinite(v) && (v as number) > 0) {
        lgTable.set(vol, { ref: v as number, sum: v as number, count: 1, learnMs: 0, locked: false });
      }
    }
  }
  if (lgTable.size > 0) {
    const locked = [...lgTable.values()].filter(e => e.locked).length;
    dlog(`[ALSA] Restored ${lgTable.size} lärda gain-punkter (${locked} låsta)`);
  }

  micGainAuto = calPoint1 && calPoint2 ? interpolateGain(calPoint1.vol) : micGainBase;

  updateEffectiveGain();
  dlog(`[ALSA] Restored mic-state: gain=${micGainAuto.toFixed(1)}x cal=${calPoint1 && calPoint2 ? 'yes' : 'no'}`);
})();


export function getAlsaDevice(): string {
  return currentDevice;
}

export function setAlsaDevice(device: string): void {
  if (device === currentDevice && capture) return;
  currentDevice = device;
  if (capture) {
    stopMic();
    startMic();
  }
}

// (ALSA-watchdog removed in FIX 25 — Playback-watchdog in src/index.ts now
// covers ALSA-stuck recovery via tickOkCount monitoring.)

export function startMic(): void {
  if (capture) return;

  _captureOpenedAt = performance.now();   // C2: baseline för first-audio-stall
  micStartError = null;
  _audioCbCount = 0;
  _mn.audioCbBytes = 0;
  _audioCbFirstAt = 0;
  _mn.lastFFTTimestamp = 0;
  _fftFrameCount = 0;

  const handleStartFailure = (message: string) => {
    console.error(message);
    rejectMicReadyWaiters(message);
  };

  if (useNative && AlsaCapture) {
    // Native path — direct ALSA snd_pcm_readi(), no subprocess.
    // periodSize=256 frames (~5.8ms) på Pi Zero 2W. 128 var för aggressivt:
    // ALSA-tråden väcktes var 2.9:e ms och JS hann inte tömma → buffer overrun
    // konstant → engine fick inga FFT-frames → 0% output.
    // Bindningen sätter buffer = period × 8 = ~46ms headroom mot eventloop-jitter.
    capture = new AlsaCapture({
      channels: 2,
      rate: SAMPLE_RATE,
      format: currentFormat,
      device: currentDevice,
      periodSize: 256,
    });

    capture.on('audio', onAudioData);
    capture.on('overrun', () => {
      noteOverrun();
      // Loggen är throttlad — räknaren i /api/status.runtime är sanningen.
      if (_overrunLogAt + 10000 < Date.now()) {
        _overrunLogAt = Date.now();
        console.warn('[ALSA] Buffer overrun detected');
      }
    });
    capture.on('readError', (message: string) => handleStartFailure(`[ALSA] readError: ${message}`));
    capture.on('error', (err: Error | string) => {
      const msg = typeof err === 'string' ? err : err?.message ?? String(err);
      handleStartFailure(`[ALSA] capture error: ${msg}`);
    });
    capture.on('close', () => {
      if (_audioCbCount === 0) handleStartFailure('[ALSA] capture closed before first audio callback');
    });
    dlog(`[ALSA] Mic started via native ALSA (${SAMPLE_RATE}Hz, ${currentFormat}, left-channel select, period=256, band-hop=${BAND_EVERY_HOPS}×${ANALYSER_HOP}, fft-every=${FFT_EVERY}, device: ${currentDevice})`);
    

  } else {
    handleStartFailure(
      `[ALSA] Native alsa-capture binding inte laddad — mic disabled. ` +
      `Importfel: ${nativeImportError ?? 'okänt'}. ` +
      `Kör: cd /opt/lotus-light/pi/vendor/alsa-capture && sudo npm rebuild`
    );
  }
}

/** Shared audio data handler for both native and fallback paths */
let _audioCbCount = 0;
// (_audioCbBytes bor i _mn.audioCbBytes: passerar Smi-gransen 2^31 efter ~1,5 h ljud och gav sedan en ny HeapNumber per callback)
let _audioCbFirstAt = 0;
export function getAudioCbStats() {
  return { count: _audioCbCount, bytes: _mn.audioCbBytes, firstAt: _audioCbFirstAt };
}

/** True om ALSA-capture är aktiv just nu. Används av idle-disconnect-pathen. */
export function isMicActive(): boolean {
  return capture !== null;
}
// ── Nivå-hälsa (gain mot Sonos) ──
// Mäter den LJUS-DRIVANDE signalen: bandenergin som motorn normaliserar (max av
// bass/midHi), inte hela ljudet. Då gäller modellen "max använd input → gain →
// 100 %" exakt, och baren visar när topparna slår i taket (energyNorm > 1 → 1).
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


/** onAudioData:s återanvända periodbuffert (se SKRÄPJAKTEN i funktionen). */
let _cbBytes = new Uint8Array(4096), _cbI32 = new Int32Array(_cbBytes.buffer), _cbI16 = new Int16Array(_cbBytes.buffer);

function onAudioData(buf: Buffer): void {
  const _cbT0 = performance.now();
  _mn.lastAudioCbAt = _cbT0;
  _audioCbCount++;
  _mn.audioCbBytes += buf.byteLength;
  if (_audioCbFirstAt === 0) {
    _audioCbFirstAt = performance.now();
    dlog(`[ALSA] FIRST audio callback fired at t=${_audioCbFirstAt.toFixed(1)}ms, ${buf.byteLength} bytes`);
    resolveMicReadyWaiters();
  }
  if (_audioCbCount === 50 || _audioCbCount === 200 || (DEBUG_ENABLED && _audioCbCount % 1000 === 0)) {
    dlog(`[ALSA] audio cb count=${_audioCbCount}, totalBytes=${_mn.audioCbBytes}, analyserHops=${analyserHopCount}`);
  }
  // Stereo interleaved → ta bara vänster kanal.
  // INMP441 har ett mic-element; R är tyst (exakt 0) — används av skräpkanal-detektorn nedan.
  // Hi-shelf (single-pole) inlinad i loop:en — sparar en function call per sample.
  // RINGEN ÄR O-GAINAD (2026-08-24): användarens gain appliceras inte här längre.
  // Analys-tappen skalas ENBART av analysatorns AGC; ljus-tappen med micGain på
  // den linjära RMS:en nedan. En delad gain på rå-PCM:en fick analysatorn att
  // klippa (level pinnad 100 %) och blandade ihop de två vägarna.
  
  const hsAlpha = HS_ALPHA;
  let hs = hsState[0];

  let pos = ringPos;
  const ring = ringBuf;
  const mask = RING_MASK;
  // Debug-peak (pre-gain) — nivå-hälsan mäts på bandenergin i emitBands().
  let prePeak = 0;
  // Kalibrering: samma rawPre²-summa som ljus-tappen → commit från den.
  const calOn = micCalActive;
  // LJUS-TAPP: block-RMS på rå signal (gain appliceras efteråt → linjärt).
  let lightSumLocal = 0;
  // SKRÄPKANALEN (12-13): höger I2S-kanal är oanvänd och exakt 0 när styrenheten är frisk.
  let junkSum = 0;
  let frameCount = 0;
  // INSPELAREN (egen modul): rasamplen samlas i ett block och lamnas efter loopen - ingen kostnad utan inspelare.
  const rec = _recorder;
  const needRec = buf.byteLength >> (currentFormat === 'S32_LE' ? 3 : 2);
  if (rec && _recScratch.length < needRec) _recScratch = new Float32Array(needRec);
  const recBuf = _recScratch;


  // SKRÄPJAKTEN 2026-10-17: en ny Int32Array/Int16Array-vy per ljudperiod (~190/s) var micvägens skräp (39 kB/s). Bytena kopieras i
  // stället till en återanvänd buffert med fasta vyer (2 kB memcpy per period); samma tal läses.
  if (_cbBytes.length < buf.byteLength) { _cbBytes = new Uint8Array(buf.byteLength); _cbI32 = new Int32Array(_cbBytes.buffer); _cbI16 = new Int16Array(_cbBytes.buffer); }
  _cbBytes.set(buf);
  if (currentFormat === 'S32_LE') {
    const samples = _cbI32;
    frameCount = (buf.byteLength >> 2) >> 1;
    const INV_S32 = 1 / 2147483648;
    for (let i = 0; i < frameCount; i++) {
      const rawPre = samples[i << 1] * INV_S32;
      const rj = samples[(i << 1) + 1] * INV_S32; junkSum += rj * rj;
      lightSumLocal += rawPre * rawPre;
      if (rec) recBuf[i] = rawPre;
      if (acrCaptureActive && acrLen < ACR_MAX_SAMPLES && ++acrDecimCount >= ACR_DECIM) {
        acrDecimCount = 0;
        let s = rawPre * 32767;
        if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
        acrBuf[acrLen++] = s;
      }

      const absPre = rawPre < 0 ? -rawPre : rawPre;
      if (absPre > prePeak) prePeak = absPre;
      const d = rawPre - hs;
      hs += hsAlpha * d;
      ring[pos] = hs + d * HS_D_COEFF;
      pos = (pos + 1) & mask;
    }
  } else {
    const samples = _cbI16;
    frameCount = (buf.byteLength >> 1) >> 1;
    const INV_S16 = 1 / 32768;
    for (let i = 0; i < frameCount; i++) {
      const rawPre = samples[i << 1] * INV_S16;
      const rj = samples[(i << 1) + 1] * INV_S16; junkSum += rj * rj;
      lightSumLocal += rawPre * rawPre;
      if (rec) recBuf[i] = rawPre;
      if (acrCaptureActive && acrLen < ACR_MAX_SAMPLES && ++acrDecimCount >= ACR_DECIM) {
        acrDecimCount = 0;
        let s = rawPre * 32767;
        if (s > 32767) s = 32767; else if (s < -32768) s = -32768;
        acrBuf[acrLen++] = s;
      }

      const absPre = rawPre < 0 ? -rawPre : rawPre;
      if (absPre > prePeak) prePeak = absPre;
      const d = rawPre - hs;
      hs += hsAlpha * d;
      ring[pos] = hs + d * HS_D_COEFF;
      pos = (pos + 1) & mask;
    }
  }

  hsState[0] = hs;
  if (rec && frameCount > 0) rec.push(recBuf, frameCount);
  ringPos = pos;
  const peak = prePeak * micGainAuto;
  if (peak > debugPeakRaw) debugPeakRaw = peak;

  // LJUS-NIVÅ: ~130 ms EMA av block-RMS (samma tidskonstant som analysatorns
  // levelVU hade) — men helt utan AGC. Gain appliceras i emitBands.
  if (frameCount > 0) {
    const blockRms = Math.sqrt(lightSumLocal / frameCount);
    const dt = frameCount / SAMPLE_RATE;
    const a = 1 - Math.exp(-dt / 0.13);
    _mn.lightRawRms = _mn.lightRawRms === 0 ? blockRms : _mn.lightRawRms + (blockRms - _mn.lightRawRms) * a;
    _mn.blockRms = blockRms; _mn.blockSec = dt; learnGainSample();   // FIX 4: lärd volym→gain (gate:ad, långsam); talen via _mn (ingen box per anrop)
    if (_fine) {
      // Energisumma, inte RMS-medel: en RMS av RMS:er viktar korta block fel.
      _fineSum += blockRms * blockRms * frameCount;
      _fineN += frameCount;
      while (_fineN >= FINE_SAMPLES) {
        _fine.push(Math.sqrt(_fineSum / _fineN));
        _fineSum = 0; _fineN = 0;
      }
    }
    if (_micPlaybackGate && _mn.lightRawRms >= STABLE_RMS_MIN) {
      const tol = Math.max(STABLE_RMS_DELTA, _mn.lightRawRms * STABLE_RMS_REL);
      if (_mn.stableRmsSince === 0 || Math.abs(_mn.lightRawRms - _mn.stableRmsValue) > tol) {

        _mn.stableRmsSince = performance.now();
        _mn.stableRmsValue = _mn.lightRawRms;
      }
    } else {
      _mn.stableRmsSince = 0;
      _mn.stableRmsValue = _mn.lightRawRms;
    }
  }


  // Skräpkanal-detektor (12-13): I2S-strömmen i trasigt läge gav skräpbitar i BÅDA kanalerna (vänster −19 dBFS brus
  // under 300 Hz i tyst rum, höger −26 dBFS, toppar 1,0); frisk är höger exakt 0. Frysvakten såg det inte (signalen rör sig),
  // motoromstart hjälpte inte, omstart av Pi:n gjorde. Höger över −60 dBFS = skräp.
  if (frameCount > 0) {
    if (junkSum > JUNK_RMS_MIN * JUNK_RMS_MIN * frameCount) { if (_junkSince === 0) _junkSince = performance.now(); }
    else _junkSince = 0;
  }

  // Innehålls-frys-detektor: en wedged I2S-DMA matar IDENTISKA bytes varje callback.
  // lightSumLocal är en deterministisk summa av blocket → byte-identiskt block ⇒
  // bit-identisk summa. Äkta tystnad har alltid LSB-brus → summan skiljer varje
  // gång. K identiska summor i rad ⟹ enheten matar frusen buffert. frameCount
  // matchas också, så jitter (1–3 hops/callback) aldrig triggar falskt.
  if (frameCount > 0) {
    if (lightSumLocal === _mn.lastLightSum && frameCount === _lastFrameCount) {
      if (_contentFreezeStreak === 0) _contentFreezeAt = performance.now();
      _contentFreezeStreak++;
    } else {
      _contentFreezeStreak = 0;
      _mn.lastLightSum = lightSumLocal;
      _lastFrameCount = frameCount;
    }
  }



  if (calOn && micCalActive) {
    micCalSumSq += lightSumLocal;
    micCalCount += frameCount;
    if (performance.now() - micCalStartAt >= micCalDurationMs) finishMicCalibration();
  }



  // Portable analyser: egen 128-hop-tap (375 Hz), decoupled från 480-hop-FFT:n.
  // Dränera alla kompletta 128-block som ackumulerats. periodSize=256 → oftast
  // 2 hops per callback; jitter kan ge 1 eller 3. Läser bakåt från ringPos.
  analyserSamplesReceived += frameCount;
  while (analyserSamplesReceived >= ANALYSER_HOP) {
    const off = analyserSamplesReceived;
    const start = (ringPos - off) & mask;
    // Kopiering med indexloop, inte dst.set(ringBuf.subarray(...)): subarray skapade en ny vy per hop (~100 B,
    // ~36 kB/s skrap). 128 float32 per hop kostar ingenting; samma varden som forut.
    const dst = analyserSlots[fftSlot];
    for (let i = 0; i < ANALYSER_HOP; i++) dst[i] = ringBuf[(start + i) & mask];
    // Ljudklockan VARJE hop, FORE ett ev. process(): slagtiden stamplas da ur
    // sampelraknaren, inte ur vaggklockan vid leverans. Se Analyser.setAudioClockMs.
    // LOTUS_AUDIO_CLOCK=0 stanger av matningen -> analysatorn faller tillbaka pa
    // Date.now(), alltsa exakt det gamla beteendet. Finns for A/B av fixen live;
    // replay-banken kan inte mata den (den kor redan pa sampelklockan).
    // (Med FFT_EVERY>1 matas den ocksa pa hop utan process(): offset-EMA:ns
    // tidskonstant, ~5 s vid 375 anrop/s, forblir densamma.)
    if (AUDIO_CLOCK_ON) analyser.setAudioClockMs(fpHopCount * HOP_MS);
    // FFT_EVERY-GATEN: process() forst nar alla N block i analyserScratch ar
    // fyllda. latestFrame behalls oforandrad daremellan (kick-ringen dedupar pa
    // kickAtMs, emitBands laser senaste ram). Se kommentaren vid FFT_EVERY.
    if (++fftSlot >= FFT_EVERY) {
      fftSlot = 0;
      // Analysatorns kostnad mats bara med felsokning pa (PUT /api/debug/verbose, 2026-10-04 agaren) - ren diagnostik.
      const t0 = isDebugEnabled() ? performance.now() : 0;
      latestFrame = analyser.process(analyserScratch);
      // KICK-RING HAR, inte i motorn: ticken (~53 Hz) ser bara var ~7:e av
      // analysatorns 375 frames/s, och kickAtMs ar nollskild pa EN hop per slag.
      // Uppmatt: 2 slag fangade pa 12 s vid 130 BPM (~26 verkliga). Har passerar
      // alla. (Samma aliasering drabbar PLL:ens "farska kickAtMs" - se piEngine.)
      if (latestFrame && latestFrame.kickAtMs > 0 && latestFrame.kickAtMs !== _kickLast) {
        _kickLast = latestFrame.kickAtMs;
        _kickRing[_kickPos] = _kickLast; _kickPos = (_kickPos + 1) % KICK_RING;
      }
      _mn.latestFrameAt = Date.now();
      if (t0 > 0) {
        const dt = performance.now() - t0;
        // EMA (alfa=0.02, ~50 anrop) + max sedan senaste lasning; budget = FFT_EVERY hop
        analyserMsEMA = analyserMsEMA === 0 ? dt : analyserMsEMA + 0.02 * (dt - analyserMsEMA);
        if (dt > analyserMsMax) analyserMsMax = dt;
        if (dt > ANALYSER_BUDGET_MS) analyserOverBudgetCount++;
      }
      analyserHopCount++;   // = antal process()-anrop (frames), inte 128-hop
    }
    fpHopCount++;
    analyserSamplesReceived -= ANALYSER_HOP;
    // Band-event mot motorn var BAND_EVERY_HOPS:e analysator-hop (~75 Hz).
    if (++bandHopCounter >= BAND_EVERY_HOPS) {
      bandHopCounter = 0;
      if (latestFrame) emitBands(latestFrame);
    }
  }


  // Hela audio-callbacken (downmix + analysator-hops + engine-tick) är det enda
  // som kör på event-loopen i mic-vägen. Tar den >200ms är det den som fryser
  // ticken — noteNativeCall loggar med kontext och exponerar maxNativeCallMs.
  // Kontextstrangen byggs bara nar den loggas (>= SLOW_NATIVE_MS) - forr byggdes den i varje callback (~190/s).
  // _cbT0 ar funktionell (_lastAudioCbAt, mic-stallvakten); bara matningen av callbackens langd ligger bakom felsokning.
  if (isDebugEnabled()) { const _cbMs = performance.now() - _cbT0;
  noteNativeCall('alsa-audio-cb', _cbMs, _cbMs >= SLOW_NATIVE_MS ? `bytes=${buf.byteLength} hops=${analyserHopCount}` : undefined); }
}

// ── Mic-stall-watchdog (2026-08-25) ──
// ALSA-capturen kan sluta leverera audio-callbacks utan att fyra 'error' eller
// 'close' (controller/DMA-stall). Då kommer inga FFT-frames → motorns tick
// fryser → playback-watchdogen hard-restartade hela processen. Nu re-initieras
// bara capturen. Anropas från 1 Hz-schedulern i index.ts.
let _micRestartCount = 0;
const MIC_STALL_MS = 1500;

export function getLastAudioCbAt(): number { return _mn.lastAudioCbAt; }
export function getMicRestartCount(): number { return _micRestartCount; }

// C1/C2: reopen skjuts upp så gamla capture-tråden hinner släppa hw:0,0
// (annars -EBUSY-race), och "startad men aldrig levererat" räknas som stall så
// watchdogen fortsätter retria en mic som aldrig ger sin första callback.
const REOPEN_DELAY_MS = 120;
const FIRST_AUDIO_GRACE_MS = 3000;
let _reopenPending = false;
let _captureOpenedAt = 0;

/** True om capturen är aktiv men inte levererat audio på MIC_STALL_MS. */
export function isMicStalled(): boolean {
  if (_reopenPending) return false;            // reopen är på väg — vänta ut den
  if (!capture) return false;
  if (_mn.lastAudioCbAt === 0) {
    // C2: aldrig levererat sedan open → stall efter grace-perioden.
    return _captureOpenedAt > 0 && performance.now() - _captureOpenedAt >= FIRST_AUDIO_GRACE_MS;
  }
  return performance.now() - _mn.lastAudioCbAt >= MIC_STALL_MS;
}

/** Stäng och starta om ALSA-capturen utan process-restart. */
export function restartCapture(reason: string): boolean {
  if (_reopenPending) return true;             // redan på väg
  if (!capture) return false;                  // C3: icke-omstartbart (ej wedged)
  const ageMs = _mn.lastAudioCbAt === 0 ? -1 : Math.round(performance.now() - _mn.lastAudioCbAt);
  console.warn(`[ALSA] restartCapture (${reason}): senaste audio-cb ${ageMs}ms sedan — re-initierar capturen`);
  try { stopMic(); } catch (e: any) { console.warn(`[ALSA] stopMic under restart: ${e?.message ?? e}`); }
  _mn.lastAudioCbAt = 0;
  _reopenPending = true;
  setTimeout(() => {
    _reopenPending = false;
    try {
      startMic();
    } catch (e: any) {
      console.error(`[ALSA] startMic under restart misslyckades: ${e?.message ?? e}`);
      return;
    }
    // Bekräfta att capturen faktiskt levererar — annars markerar isMicStalled()
    // den som stall igen efter grace-perioden och watchdogen retriar.
    void waitForFirstAudio(FIRST_AUDIO_GRACE_MS).catch(() => {
      console.warn('[ALSA] restartCapture: ingen audio inom grace — watchdogen retriar');
    });
  }, REOPEN_DELAY_MS);
  _micRestartCount++;
  return true;
}

export function stopMic(): void {
  if (!capture) return;
  

  if (_audioCbCount === 0) {
    rejectMicReadyWaiters('[ALSA] Microphone stopped before first audio callback');
  } else {
    resolveMicReadyWaiters();
  }

  // Endast native-pathen finns kvar (arecord-fallback borttagen 2026-04-20)
  capture.close();
  capture = null;
  hsState[0] = 0;
  ringPos = 0;
  ringBuf.fill(0);
  // (smoothing-state finns inte längre i alsaMic — körs i engine.tickInner)
  latestBands.bassRms = 0;
  latestBands.midHiRms = 0;
  latestBands.totalRms = 0;
  _mn.lightRawRms = 0;
  _mn.lastLightSum = -1;
  _lastFrameCount = -1;
  _contentFreezeStreak = 0;
  _contentFreezeAt = 0;
  _junkSince = 0;
  _mn.stableRmsSince = 0;
  _mn.stableRmsValue = 0;
  latestBands.flux = 0;
  latestBands.bassFlux = 0;
  latestBands.shape = 0;
  _audioCbCount = 0;
  _mn.audioCbBytes = 0;
  _audioCbFirstAt = 0;
  
  _mn.lastFFTTimestamp = 0;
  _fftFrameCount = 0;
  micStartError = null;
  _captureOpenedAt = 0;
  dlog('[ALSA] Microphone stopped');
}
