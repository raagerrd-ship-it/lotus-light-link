/**
 * MICEN (lotus): ALSA-infångningen och ljudperioden. Native alsa-capture (direkt snd_pcm_readi, ingen underprocess) är ett
 * HÅRT KRAV: motorn vägrar starta micen om bindningen inte går att ladda (ingen arecord-reserv, den kostar 30-50 ms latens).
 *
 * Varje ljudperiod (256 ramar, onAudioData): vänster kanal genom hi-shelven in i ringen, rå till inspelaren, och periodens
 * summor vidare till delarna. Varje del äger sitt tillstånd och sin nollställning; start, stopp och låtbyte anropar dem:
 *   frysVakt.ts   frysdetektorerna (byte-identisk buffert, nästan konstant RMS)
 *   i2sVakt.ts    skräpkanalvakten på den oanvända högerkanalen
 *   micAnalys.ts  analysatorn: hoppen ur ringen, ljudklockan, senaste ramen, kickringen, uppvärmningen
 *   micBand.ts    motorns BandResult ur analysatorns ram, nivåhälsan, onFluxReady (väcker motorn var BAND_EVERY_HOPS:e hopp)
 *   autogain.ts   gainen per Sonos-volym
 *   micTakt.ts    ljudets fasta mått (sampeltakt, hopp, bandtakt, ring)
 * Här ligger: ALSA-modulen, enheten, väntan på första ljudet, ringen, inspelarens genomgång, start, ljudperioden, vakten, stopp.
 * Allt spektrum räknas EN gång, i analysatorn (2026-08-23); inget ljud räknas två gånger.
 */

import { dlog, isDebugEnabled } from "./debugLog.js";
import { i2sVaktPeriod, i2sVaktNollstall } from './i2sVakt.js';
import { frysPeriod, frysNollstall } from './frysVakt.js';
import { bandTopp, bandNollstall, bandRaknareNollstall } from './micBand.js';
import { analysPeriod, analyserHopCount, varmUppAnalysatorn } from './micAnalys.js';
import { SAMPLE_RATE, RING_SIZE, RING_MASK, ANALYSER_HOP, BAND_EVERY_HOPS } from './micTakt.js';
import type { Recorder } from './recorder/recorder.js';
import { noteOverrun, noteNativeCall, SLOW_NATIVE_MS } from './runtimeHealth.js';

// ── ALSA-MODULEN ────────────────────────────────────────────────────────────────────────────────────
// alsa-capture ligger som en egen gren i pi/vendor/alsa-capture/ (uppströms nan@2.17 går inte ihop med V8 i Node 24;
// grenen har nan ^2.26.2). Ordning: den vendrade grenen, sedan npm-paketet. Ingen arecord-reserv (se HÅRT KRAV nedan).
type AlsaKlass = typeof import('alsa-capture').default;   // typerna i types.d.ts; den vendrade bindningen har samma yta
let AlsaCapture: AlsaKlass | null = null;
let micBackend: 'alsa-vendored' | 'alsa-npm' | 'none' = 'none';
let nativeImportError: string | null = null;

// HÅRT KRAV (2026-04-20): lägsta möjliga latens är vald, så arecord-reserven är borttagen. Motorn vägrar starta micen
// om bindningen saknas, så att vi inte tyst hamnar i ett läge med 30-50 ms extra.
try {
  AlsaCapture = (await import('../vendor/alsa-capture/index.js')).default as AlsaKlass;
  micBackend = 'alsa-vendored';
  dlog('[ALSA] Using native alsa-capture (vendored fork, direct snd_pcm_readi)');
} catch (eVendor: any) {
  const vendorReason = eVendor?.message ?? String(eVendor);
  try {
    AlsaCapture = (await import('alsa-capture')).default;
    micBackend = 'alsa-npm';
    dlog('[ALSA] Using native alsa-capture (npm package, direct snd_pcm_readi)');
  } catch (e: any) {
    const npmReason = e?.message ?? String(e);
    nativeImportError = `vendored: ${vendorReason}; npm: ${npmReason}`;
    console.error(`[ALSA] FATAL: Native alsa-capture unavailable (${nativeImportError})`);
    console.error(`[ALSA] Engine kommer vägra starta mic — bygg om pi/vendor/alsa-capture på Pi:n.`);
  }
}

// ── ENHETEN ─────────────────────────────────────────────────────────────────────────────────────────
let capture: InstanceType<AlsaKlass> | null = null;
// LÄGSTA LATENS: hw:0,0 = rå hårdvara utan ALSA:s omvandlingslager. Kräver exakt det format ljudkortet ger (INMP441
// via google-voicehat-soundcard = S32_LE 48 kHz stereo, det som startMic ställer in). plughw ger 1-2 ms extra.
let currentDevice = process.env.ALSA_DEVICE ?? 'hw:0,0';
// INMP441 ger bara S32_LE. Miljövariabeln ALSA_FORMAT väljer S16_LE för andra mikar.
let currentFormat: 'S16_LE' | 'S32_LE' = (process.env.ALSA_FORMAT as 'S16_LE' | 'S32_LE' | undefined) ?? 'S32_LE';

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

/** Sant om ALSA-infångningen är öppen just nu. */
export function isMicActive(): boolean {
  return capture !== null;
}

// ── FÖRSTA LJUDET ───────────────────────────────────────────────────────────────────────────────────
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
  // Väntarnas timrar rensas, så att ingen tidsgräns löser ut mot en redan ersatt lista vid snabba start/stopp.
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

/** Löses när första ljudperioden kommer; avvisas vid fel i infångningen eller när tiden går ut. */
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

// ── RINGEN OCH LJUDPERIODENS TILLSTÅND ──────────────────────────────────────────────────────────────
// Ringen: inkommande sampel (vänster kanal efter hi-shelven).
const ringBuf = new Float32Array(RING_SIZE);
let ringPos = 0;

// Hi-shelvens tillstånd. I en Float64Array, INTE en modul-`let` (skräpjakten 2026-09-30): läsningen av en
// modulvariabel är taggad, så loopens `hs` i onAudioData boxades - TurboFan allokerade ett HeapNumber per
// sampel (256 x 16 B per ljudperiod = ~750 kB/s skräp, hälften av huvudtrådens allt). En typad array ger en ren
// float64 in och ut; värdet är exakt detsamma.
const hsState = new Float64Array(1);
// Hi-shelven räknas inne i sampelloopen (onAudioData), inte i en funktion: ett anrop per sampel är mätbart på Pi Zero 2 W.
const hsGain = Math.pow(10, 9 / 20);  // +9 dB hi-shelf för INMP441 på ~1 m avstånd
const HS_ALPHA = 0.15;
// ring = hs + (rawPre - hs) * hsGain, med hs redan uppdaterad → återanvänd deltat:
// (rawPre - hs_new) = (1 - HS_ALPHA) * d, alltså ring = hs_new + d * HS_D_COEFF.
const HS_D_COEFF = (1 - HS_ALPHA) * hsGain;

// TAL SOM SKRIVS PER LJUDPERIOD (skräpjakten 10-18): en modulvariabel (let) som får ett decimaltal får en ny HeapNumber
// vid varje skrivning i V8; fält i ett objekt skrivs på plats. audioCbBytes passerar dessutom Smi-gränsen 2^31 efter ~1,5 h ljud.
const _mn = { lastAudioCbAt: 0, audioCbBytes: 0 };

let _audioCbCount = 0;
let _audioCbFirstAt = 0;
export function getAudioCbStats() {
  return { count: _audioCbCount, bytes: _mn.audioCbBytes, firstAt: _audioCbFirstAt };
}

/** onAudioData:s återanvända periodbuffert (se SKRÄPJAKTEN i funktionen). */
let _cbBytes = new Uint8Array(4096), _cbI32 = new Int32Array(_cbBytes.buffer), _cbI16 = new Int16Array(_cbBytes.buffer);
let _overrunLogAt = 0;

// ── INSPELAREN (recorder/recorder.ts) ───────────────────────────────────────────────────────────────
// Förbuffert, råfångst och fångstlogik bor i en egen modul BREDVID analysatorn (samma fil i pi-dmx).
// Härifrån lämnas bara råsamplen (vänster kanal, före gain och hi-shelv) per ljudperiod.
// Funktionerna nedan är tunna genomgångar som vägarna i servern anropar.
let _recorder: Recorder | null = null;
let _recScratch = new Float32Array(1024);
/** Koppla inspelaren till micen (null kopplar ur). */
export function attachRecorder(r: Recorder | null): void { _recorder = r; }
export function enablePreroll(on: boolean): void { _recorder?.enablePreroll(on); }
/** Starta en råfångst (se Recorder.startRaw). Utan inspelare: 0. */
export function startRawCapture(seconds: number, label?: string, fullRate = false, prerollS = 0): number {
  return _recorder ? _recorder.startRaw(seconds, label, fullRate, prerollS) : 0;
}
export function getRawCaptureStatus(): { active: boolean; seconds: number; done: boolean; label: string } {
  return _recorder ? _recorder.rawStatus() : { active: false, seconds: 0, done: false, label: '' };
}
/** Filnamnsvänligt låtnamn, t.ex. "ricky-rose-utan-dig-90". Tomt om inget angavs. */
export function getRawCaptureLabel(): string { return _recorder ? _recorder.rawLabel() : ''; }
/** WAV av det som samlats. Frigör bufferten - den behövs inte i drift. */
export function getRawCaptureWav(): Buffer | null { return _recorder ? _recorder.takeWav() : null; }

// ── DELARNA ─────────────────────────────────────────────────────────────────────────────────────────
// FRYSVAKTEN ligger i frysVakt.ts; sampelloopens summa lämnas dit per ljudperiod (frysPeriod).
export { setMicPlaybackGate, getMicStableContentFrozenMs, getMicContentFrozenMs } from './frysVakt.js';
// SKRÄPKANALEN ligger i i2sVakt.ts.
export { getMicJunkChannelMs } from './i2sVakt.js';
// BANDEN OCH NIVÅHÄLSAN ligger i micBand.ts.
export { onFluxReady, getLatestBands, getFFTFrameCount, getMicHealth, type BandResult, type MicHealth } from './micBand.js';
// ANALYSATORN ligger i micAnalys.ts; ringen här dräneras därifrån en gång per ljudperiod (analysPeriod).
export { FRAME_MS } from './micTakt.js';
export { setAudioClockEnabled, getLatestFrame, getAnalyserBeatErr, hintAnalyserTrackChange, setAnalyserBoundSure, getAnalyserBoundSure, getRecentKicks, getAnalyserCost } from './micAnalys.js';
// AUTOGAIN ligger i autogain.ts; den matas per bandram i micBand.ts.
export { getEffectiveGain, getAutoGainTable, setGainLearnGate, setAutoGainFromVolume } from './autogain.js';

/** Uppvärmningen av analysatorns kod i tomgång (micAnalys.ts); avbryts om micen är öppen. */
export function warmUpAnalyserInBackground(path: string, done: (r: { hops: number; ms: number; secs: number } | null) => void): void {
  varmUppAnalysatorn(path, isMicActive, done);
}

// ── START ───────────────────────────────────────────────────────────────────────────────────────────
function startFel(message: string): void {
  console.error(message);
  rejectMicReadyWaiters(message);
}

export function startMic(): void {
  if (capture) return;

  _captureOpenedAt = performance.now();   // stallvaktens utgångspunkt tills första ljudet kommit
  micStartError = null;
  _audioCbCount = 0;
  _mn.audioCbBytes = 0;
  _audioCbFirstAt = 0;
  bandRaknareNollstall();

  if (!AlsaCapture) {
    startFel(
      `[ALSA] Native alsa-capture binding inte laddad — mic disabled. ` +
      `Importfel: ${nativeImportError ?? 'okänt'}. ` +
      `Kör: cd /opt/lotus-light/pi/vendor/alsa-capture && sudo npm rebuild`
    );
    return;
  }
  // Direkt snd_pcm_readi, ingen underprocess. Perioden är 256 ramar (~5,3 ms): 128 var för tätt på Pi Zero 2 W -
  // ALSA-tråden väcktes var 2,7:e ms, JS hann inte tömma och bufferten rann över hela tiden (0 % ut).
  // Bindningen sätter bufferten till 8 perioder = ~43 ms marginal mot jitter i händelseloopen.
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
    // Loggraden kommer högst var 10:e s - räknaren i /api/status.runtime är sanningen.
    if (_overrunLogAt + 10000 < Date.now()) {
      _overrunLogAt = Date.now();
      console.warn('[ALSA] Buffer overrun detected');
    }
  });
  capture.on('readError', (message: string) => startFel(`[ALSA] readError: ${message}`));
  capture.on('error', (err: Error | string) => {
    const msg = typeof err === 'string' ? err : err?.message ?? String(err);
    startFel(`[ALSA] capture error: ${msg}`);
  });
  capture.on('close', () => {
    if (_audioCbCount === 0) startFel('[ALSA] capture closed before first audio callback');
  });
  dlog(`[ALSA] Mic started via native ALSA (${SAMPLE_RATE}Hz, ${currentFormat}, left-channel select, period=256, band-hop=${BAND_EVERY_HOPS}×${ANALYSER_HOP}, device: ${currentDevice})`);
}

// ── LJUDPERIODEN ────────────────────────────────────────────────────────────────────────────────────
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
  if (_audioCbCount === 50 || _audioCbCount === 200 || (isDebugEnabled() && _audioCbCount % 1000 === 0)) {
    dlog(`[ALSA] audio cb count=${_audioCbCount}, totalBytes=${_mn.audioCbBytes}, analyserHops=${analyserHopCount}`);
  }
  // Stereo, vartannat sampel: bara vänster kanal används. INMP441 har ett mic-element; höger är tyst (exakt 0)
  // och läses av skräpkanalvakten. Hi-shelven (en pol) räknas i loopen, utan funktionsanrop per sampel.
  // RINGEN ÄR UTAN GAIN (2026-08-24): analysatorns väg skalas ENBART av analysatorns AGC, ljusets nivå av micGain
  // (micBand.ts). En delad gain på råsamplen fick analysatorn att klippa (nivån låst på 100 %).
  
  const hsAlpha = HS_ALPHA;
  let hs = hsState[0];

  let pos = ringPos;
  const ring = ringBuf;
  const mask = RING_MASK;
  // Periodens topp före gain (felsökningens nivårad).
  let prePeak = 0;
  // Vänsterkanalens kvadratsumma (frysvakten).
  let lightSumLocal = 0;
  // SKRÄPKANALEN (12-13): höger I2S-kanal är oanvänd och exakt 0 när styrenheten är frisk.
  let junkSum = 0;
  // FORMATET: S32_LE är det micen (INMP441) ger; S16_LE finns för andra mikar (ALSA_FORMAT). Samma loop, olika vy och skala.
  const s32 = currentFormat === 'S32_LE';
  const frameCount = buf.byteLength >> (s32 ? 3 : 2);   // stereo: två sampel per ram
  // INSPELAREN (egen modul): råsamplen samlas i ett block och lämnas efter loopen - ingen kostnad utan inspelare.
  const rec = _recorder;
  if (rec && _recScratch.length < frameCount) _recScratch = new Float32Array(frameCount);
  const recBuf = _recScratch;

  // SKRÄPJAKTEN 2026-10-17: en ny Int32Array/Int16Array-vy per ljudperiod (~190/s) var micvägens skräp (39 kB/s). Bytena kopieras i
  // stället till en återanvänd buffert med fasta vyer (2 kB memcpy per period); samma tal läses.
  if (_cbBytes.length < buf.byteLength) { _cbBytes = new Uint8Array(buf.byteLength); _cbI32 = new Int32Array(_cbBytes.buffer); _cbI16 = new Int16Array(_cbBytes.buffer); }
  _cbBytes.set(buf);
  const samples = s32 ? _cbI32 : _cbI16;
  const inv = s32 ? 1 / 2147483648 : 1 / 32768;
  for (let i = 0; i < frameCount; i++) {
    const rawPre = samples[i << 1] * inv;
    const rj = samples[(i << 1) + 1] * inv; junkSum += rj * rj;
    lightSumLocal += rawPre * rawPre;
    if (rec) recBuf[i] = rawPre;

    const absPre = rawPre < 0 ? -rawPre : rawPre;
    if (absPre > prePeak) prePeak = absPre;
    const d = rawPre - hs;
    hs += hsAlpha * d;
    ring[pos] = hs + d * HS_D_COEFF;
    pos = (pos + 1) & mask;
  }

  hsState[0] = hs;
  if (rec && frameCount > 0) rec.push(recBuf, frameCount);
  ringPos = pos;
  bandTopp(prePeak);   // nivåradens peak (micBand.ts)

  frysPeriod(lightSumLocal, frameCount);   // frysdetektorerna (frysVakt.ts)

  i2sVaktPeriod(junkSum, frameCount);   // skräpkanal-detektorn (i2sVakt.ts)

  analysPeriod(ringBuf, ringPos, frameCount);   // analysatorns hopp och bandramarna (micAnalys.ts)

  // Ljudperioden (sampelloopen, analysatorns hopp och motorns tick) är det enda som kör på händelseloopen i micvägen.
  // Tar den lång tid är det den som fryser ticken: noteNativeCall loggar den med sammanhang. Mätningen görs bara med
  // felsökningen på, och strängen byggs bara när den loggas (>= SLOW_NATIVE_MS). _cbT0 behövs alltid (stallvakten).
  if (isDebugEnabled()) { const _cbMs = performance.now() - _cbT0;
  noteNativeCall('alsa-audio-cb', _cbMs, _cbMs >= SLOW_NATIVE_MS ? `bytes=${buf.byteLength} hops=${analyserHopCount}` : undefined); }
}

// ── VAKTEN ──────────────────────────────────────────────────────────────────────────────────────────
// Infångningen kan sluta leverera ljudperioder utan 'error' eller 'close' (styrkretsen eller DMA hänger sig). Då kommer
// inga bandramar och motorns tick fryser. Vakten i index.ts (1 Hz) frågar isMicStalled och öppnar då bara om
// infångningen (restartCapture), inte hela processen.
const MIC_STALL_MS = 1500;

// Öppningen skjuts upp 120 ms så att den gamla infångningstråden hinner släppa enheten (annars EBUSY). En infångning
// som öppnats men aldrig levererat räknas som stannad efter 3 s, så att vakten fortsätter försöka.
const REOPEN_DELAY_MS = 120;
const FIRST_AUDIO_GRACE_MS = 3000;
let _reopenPending = false;
let _captureOpenedAt = 0;

/** Sant om infångningen är öppen men inte har levererat ljud på MIC_STALL_MS. */
export function isMicStalled(): boolean {
  if (_reopenPending) return false;            // en ny öppning är på väg - vänta ut den
  if (!capture) return false;
  if (_mn.lastAudioCbAt === 0) {
    // Aldrig levererat sedan öppningen: stannad efter FIRST_AUDIO_GRACE_MS.
    return _captureOpenedAt > 0 && performance.now() - _captureOpenedAt >= FIRST_AUDIO_GRACE_MS;
  }
  return performance.now() - _mn.lastAudioCbAt >= MIC_STALL_MS;
}

/** Stäng och öppna om infångningen utan att starta om processen. */
export function restartCapture(reason: string): boolean {
  if (_reopenPending) return true;             // redan på väg
  if (!capture) return false;                  // inget att öppna om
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
    // Kommer inget ljud markerar isMicStalled den som stannad igen efter 3 s, och vakten försöker på nytt.
    void waitForFirstAudio(FIRST_AUDIO_GRACE_MS).catch(() => {
      console.warn('[ALSA] restartCapture: ingen audio inom grace — watchdogen retriar');
    });
  }, REOPEN_DELAY_MS);
  return true;
}

// ── STOPP ───────────────────────────────────────────────────────────────────────────────────────────
export function stopMic(): void {
  if (!capture) return;

  if (_audioCbCount === 0) {
    rejectMicReadyWaiters('[ALSA] Microphone stopped before first audio callback');
  } else {
    resolveMicReadyWaiters();
  }

  capture.close();
  capture = null;
  hsState[0] = 0;
  ringPos = 0;
  ringBuf.fill(0);
  bandNollstall();
  frysNollstall();
  i2sVaktNollstall();
  _audioCbCount = 0;
  _mn.audioCbBytes = 0;
  _audioCbFirstAt = 0;
  bandRaknareNollstall();
  micStartError = null;
  _captureOpenedAt = 0;
  dlog('[ALSA] Microphone stopped');
}
