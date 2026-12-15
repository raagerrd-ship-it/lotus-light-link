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
import { frysPeriod, frysNivaNollstall, frysNollstall } from './frysVakt.js';
import { bandTopp, bandNollstall, bandRaknareNollstall } from './micBand.js';
import { analysPeriod, analysNollstall, analyserHopCount, varmUppAnalysatorn } from './micAnalys.js';
import { SAMPLE_RATE, RING_SIZE, RING_MASK, ANALYSER_HOP, BAND_EVERY_HOPS } from './micTakt.js';
import type { Recorder } from './recorder/recorder.js';
import { noteOverrun, noteNativeCall, SLOW_NATIVE_MS } from './runtimeHealth.js';

// ── ALSA-MODULEN ────────────────────────────────────────────────────────────────────────────────────
// Dynamic import — alsa-capture is vendored as a fork in pi/vendor/alsa-capture/
// (upstream nan@2.17 is incompatible with Node 24 V8). The fork bumps nan to ^2.26.2.
// Resolution order: vendored fork → upstream npm pkg. Ingen arecord-reserv (se HARD-FAIL nedan).
type AlsaKlass = typeof import('alsa-capture').default;   // typerna i types.d.ts; den vendrade bindningen har samma yta
let AlsaCapture: AlsaKlass | null = null;
let useNative = false;
let micBackend: 'alsa-vendored' | 'alsa-npm' | 'none' = 'none';
let nativeImportError: string | null = null;

// HARD-FAIL POLICY (2026-04-20): användaren har valt lägsta möjliga latens →
// arecord-fallback är borttagen. Engine vägrar starta mic om native binding
// saknas, så vi inte tyst hamnar i ett 30-50ms-läge utan att märka det.
try {
  AlsaCapture = (await import('../vendor/alsa-capture/index.js')).default as AlsaKlass;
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

// ── ENHETEN ─────────────────────────────────────────────────────────────────────────────────────────
let capture: InstanceType<AlsaKlass> | null = null;
// LÄGSTA LATENS: hw:0,0 = rå hårdvara, ingen ALSA plugin-konvertering.
// Kräver att engine matchar exakt format som soundcardet stödjer (INMP441
// via google-voicehat-soundcard overlay = S32_LE 48kHz stereo — vilket är
// precis vad vi konfigurerar i startMic). plughw skulle ge ~1-2ms extra.
let currentDevice = process.env.ALSA_DEVICE ?? 'hw:0,0';
// INMP441 (Google voiceHAT-soundcard overlay) levererar bara S32_LE.
// Default till S32_LE; kan överridas via ALSA_FORMAT env för andra mikar.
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

/** True om ALSA-capture är aktiv just nu. Används av idle-disconnect-pathen. */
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

// ── RINGEN OCH LJUDPERIODENS TILLSTÅND ──────────────────────────────────────────────────────────────
// Ring buffer for incoming PCM samples
const ringBuf = new Float32Array(RING_SIZE);
let ringPos = 0;

// High-shelf filter state. I en Float64Array, INTE en modul-`let` (skrapjakten 2026-09-30): lasen av en
// modulvariabel ar taggad, sa loopens `hs`-fas i onAudioData boxades - TurboFan allokerade ett HeapNumber per
// sampel (256 x 16 B per callback = ~750 kB/s skrap, halften av huvudtradens allt). En typad array ger en ren
// float64 in och ut; vardet ar exakt detsamma.
const hsState = new Float64Array(1);
// Hi-shelven räknas inne i sampelloopen (onAudioData), inte i en funktion: ett anrop per sampel är mätbart på Pi Zero 2 W.
const hsGain = Math.pow(10, 9 / 20);  // +9dB hi-shelf for INMP441 at ~1m distance
const HS_ALPHA = 0.15;
// ring = hs + (rawPre - hs) * hsGain, med hs redan uppdaterad → återanvänd deltat:
// (rawPre - hs_new) = (1 - HS_ALPHA) * d, alltså ring = hs_new + d * HS_D_COEFF.
const HS_D_COEFF = (1 - HS_ALPHA) * hsGain;

// TAL SOM SKRIVS PER LJUDPERIOD/HOP (skrapjakten 10-18): en modulvariabel (let) som far ett decimaltal far en ny HeapNumber
// vid varje skrivning i V8 10 (Node 18 = Pi:ns version); falt i ett objekt skrivs pa plats. Samma varden som forr.
const _mn = { lastAudioCbAt: 0, audioCbBytes: 0 };

let _audioCbCount = 0;
// (_audioCbBytes bor i _mn.audioCbBytes: passerar Smi-gransen 2^31 efter ~1,5 h ljud och gav sedan en ny HeapNumber per callback)
let _audioCbFirstAt = 0;
export function getAudioCbStats() {
  return { count: _audioCbCount, bytes: _mn.audioCbBytes, firstAt: _audioCbFirstAt };
}

/** onAudioData:s återanvända periodbuffert (se SKRÄPJAKTEN i funktionen). */
let _cbBytes = new Uint8Array(4096), _cbI32 = new Int32Array(_cbBytes.buffer), _cbI16 = new Int16Array(_cbBytes.buffer);
let _overrunLogAt = 0;

// ── INSPELAREN (recorder/recorder.ts) ───────────────────────────────────────────────────────────────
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

// ── DELARNA ─────────────────────────────────────────────────────────────────────────────────────────
// FRYSVAKTEN ligger i frysVakt.ts; sampelloopens summa lämnas dit per ljudperiod (frysPeriod).
export { setMicPlaybackGate, getMicStableContentFrozenMs, getMicContentFrozenMs } from './frysVakt.js';
// SKRÄPKANALEN ligger i i2sVakt.ts.
export { getMicJunkChannelMs } from './i2sVakt.js';
// BANDEN OCH NIVÅHÄLSAN ligger i micBand.ts.
export { onFluxReady, getLatestBands, getLastFFTTimestamp, getFFTFrameCount, getMicHealth, type BandResult, type MicHealth } from './micBand.js';
// ANALYSATORN ligger i micAnalys.ts; ringen här dräneras därifrån en gång per ljudperiod (analysPeriod).
export { FRAME_MS } from './micTakt.js';
export { setAudioClockEnabled, getLatestFrame, getAnalyserBeatErr, hintAnalyserTrackChange, setAnalyserBoundSure, getAnalyserBoundSure, getRecentKicks, getAnalyserCost } from './micAnalys.js';
// AUTOGAIN ligger i autogain.ts; den matas per bandram i micBand.ts.
export { getEffectiveGain, getAutoGainTable, setGainLearnGate, setAutoGainFromVolume } from './autogain.js';

/** Uppvärmningen av analysatorns kod i tomgång (micAnalys.ts); avbryts om micen är öppen. */
export function warmUpAnalyserInBackground(path: string, done: (r: { hops: number; ms: number; secs: number } | null) => void): void {
  varmUppAnalysatorn(path, isMicActive, done);
}

/** Låtbyte m.m.: bandens nivåer, frysvaktens nivå och analysatorns hopp börjar om. */
export function resetFluxState(): void {
  bandNollstall();
  frysNivaNollstall();
  analysNollstall();
}

// ── START ───────────────────────────────────────────────────────────────────────────────────────────
export function startMic(): void {
  if (capture) return;

  _captureOpenedAt = performance.now();   // C2: baseline för first-audio-stall
  micStartError = null;
  _audioCbCount = 0;
  _mn.audioCbBytes = 0;
  _audioCbFirstAt = 0;
  bandRaknareNollstall();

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
    dlog(`[ALSA] Mic started via native ALSA (${SAMPLE_RATE}Hz, ${currentFormat}, left-channel select, period=256, band-hop=${BAND_EVERY_HOPS}×${ANALYSER_HOP}, device: ${currentDevice})`);
    

  } else {
    handleStartFailure(
      `[ALSA] Native alsa-capture binding inte laddad — mic disabled. ` +
      `Importfel: ${nativeImportError ?? 'okänt'}. ` +
      `Kör: cd /opt/lotus-light/pi/vendor/alsa-capture && sudo npm rebuild`
    );
  }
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
  bandTopp(prePeak);   // nivåradens peak (micBand.ts)

  frysPeriod(lightSumLocal, frameCount);   // frysdetektorerna (frysVakt.ts)

  i2sVaktPeriod(junkSum, frameCount);   // skräpkanal-detektorn (i2sVakt.ts)

  analysPeriod(ringBuf, ringPos, frameCount);   // analysatorns hopp och bandramarna (micAnalys.ts)

  // Hela audio-callbacken (downmix + analysator-hops + engine-tick) är det enda
  // som kör på event-loopen i mic-vägen. Tar den >200ms är det den som fryser
  // ticken — noteNativeCall loggar med kontext och exponerar maxNativeCallMs.
  // Kontextstrangen byggs bara nar den loggas (>= SLOW_NATIVE_MS) - forr byggdes den i varje callback (~190/s).
  // _cbT0 ar funktionell (_lastAudioCbAt, mic-stallvakten); bara matningen av callbackens langd ligger bakom felsokning.
  if (isDebugEnabled()) { const _cbMs = performance.now() - _cbT0;
  noteNativeCall('alsa-audio-cb', _cbMs, _cbMs >= SLOW_NATIVE_MS ? `bytes=${buf.byteLength} hops=${analyserHopCount}` : undefined); }
}

// ── VAKTEN ──────────────────────────────────────────────────────────────────────────────────────────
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

// ── STOPP ───────────────────────────────────────────────────────────────────────────────────────────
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
