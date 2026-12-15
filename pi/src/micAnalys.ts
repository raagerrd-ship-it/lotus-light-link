/**
 * MICENS ANALYS (lotus): analysatorn och allt som hör till dess hopp - ljudklockan, senaste ramen, kickringen, kostnadsmätningen
 * och uppvärmningen. Utbrutet ur alsaMic.ts 2026-12-15 (koden flyttad ordagrant). alsaMic.ts fyller ringen och anropar
 * analysPeriod en gång per ljudperiod; bandramen lämnas till micBand.ts.
 */
import { readFileSync } from 'node:fs';
import { isDebugEnabled } from './debugLog.js';
import { kopplaAutogain } from './autogain.js';
import { createAnalyser, Analyser, type Frame } from './audio-analyser/index.js';   // klassen Analyser: uppvärmningens skräpinstans
import { createSplitBuffers } from './audio-analyser/split.js';
import { emitBands } from './micBand.js';
import { SAMPLE_RATE, RING_MASK, ANALYSER_HOP, BAND_EVERY_HOPS, HOP_MS } from './micTakt.js';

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
  hopSize: ANALYSER_HOP,
  // Percentil-AGC: 0.75 är ett TAK för topparna (95:e percentilen), inte ett medel.
  autoGainTarget: 0.75,
  maxGain: 200,
  noiseFloor: 0.0015,
  // Onset-förbättringarna (log-kompression, vitning per bin, normaliserad novelty) är AV (2026-09-19): första gången de
  // slog till skarpt föll tempoträffen 30/64 -> 12/64 på samma korpus (bench.mjs), live 50 % -> 16 % ok.
  onsetEnhancements: false,
};
const analyser = createAnalyser(ANALYSER_CFG);
kopplaAutogain((seed) => analyser.resetGain(seed));   // autogainens AGC-seed (autogain.ts)
analyser.setGainLock(false);

/**
 * UPPVÄRMNING I BAKGRUNDEN (2026-10-04, portad från pi-dmx warmup.ts). V8 optimerar process() först när den varit het en
 * stund och kastar optimerad kod varje gång en gren körs första gången (drop, tystnad, låtgräns, tempokandidat) - mätt på
 * lotus: 0,3-0,85 s rena CPU-stopp de första 1-2 min efter varje kallstart (omstart 05:00, utläggning). En SKRÄP-instans med
 * samma konfig och samma roll (fast vid LOTUS_ANALYSER_SPLIT, annars all) kör DMX:s 74 s-klipp i bitar om högst
 * 4 ms per setImmediate-varv -> samma funktioner och objektformer blir varma, tillståndet kastas.
 * Bitarna hålls korta (ALSA-bufferten) - pi-dmx 09-27: en synkron variant blockerade händelseloopen 30-50 s.
 * LOTUS_WARMUP=<sökväg> väljer fil, LOTUS_WARMUP=0 stänger av.
 */
export function varmUppAnalysatorn(path: string, micAktiv: () => boolean, done: (r: { hops: number; ms: number; secs: number } | null) => void): void {
  let d: Buffer;
  try { d = readFileSync(path); } catch { done(null); return; }
  if (d.length < 48 || d.toString('ascii', 0, 4) !== 'RIFF' || d.readUInt16LE(22) !== 1 || d.readUInt32LE(24) !== SAMPLE_RATE || d.readUInt16LE(34) !== 16) { done(null); return; }
  const n = (d.length - 44) >> 1, HOP = ANALYSER_CFG.hopSize;
  const BUDGET_MS = 4;
  const split = process.env.LOTUS_ANALYSER_SPLIT === 'worker' || process.env.LOTUS_ANALYSER_SPLIT === 'inline';
  // Ingen worker kopplas till skräpets ringbuffert - fast-rollen skriver bara (blockerar aldrig) och läser ett tomt tillstånd.
  const an = split ? new Analyser(ANALYSER_CFG, { role: 'fast', split: createSplitBuffers() }) : new Analyser(ANALYSER_CFG);
  an.setGainLock(false);
  const buf = new Float32Array(HOP);
  const t0 = performance.now();
  let hops = 0, off = 0;
  const step = (): void => {
    // ALDRIG SAMTIDIGT MED MUSIK (mätt 16:51: omstart mitt i en låt -> 17 sena tickar 44-430 ms medan uppvärmningen
    // körde). Uppvärmningen är till för tomgång (omstarten 05:00); är micen öppen avbryts den - koden värms då av musiken själv.
    if (micAktiv()) { console.warn(`[warmup] avbruten efter ${hops} hop: micen ar oppen (musik)`); done(null); return; }
    try {
      const tSlice = performance.now();
      do {
        for (let i = 0; i < HOP; i++) buf[i] = d.readInt16LE(44 + (off + i) * 2) / 32768;
        an.setVirtualClock((off * 1000) / SAMPLE_RATE);
        an.process(buf);
        hops++; off += HOP;
      } while (off + HOP <= n && performance.now() - tSlice < BUDGET_MS);
    } catch (e) {
      console.warn(`[warmup] avbruten efter ${hops} hop: ${(e as Error)?.message ?? e}`);   // skräpet får aldrig fälla motorn
      done(null); return;
    }
    if (off + HOP <= n) setImmediate(step);
    else done({ hops, ms: performance.now() - t0, secs: n / SAMPLE_RATE });
  };
  setImmediate(step);
}

/**
 * LJUDKLOCKAN ÄR PÅ (setAudioClockEnabled stänger av).
 *
 * MÄTT 2026-09-04, samma låt på båda sidor, AV/PÅ växlat var 90:e s inuti
 * låten, 17 segment, ~2300 onset-intervall per villkor (tools/kick-ab.py):
 *   ALLA          AV  MAD 5,67 ms  p90 22,7    PÅ  MAD 4,63 ms  p90 21,1
 *   NEW CLUB MIX  AV  MAD 5,67     p90 21,4    PÅ  MAD 4,30     p90 20,5
 * Bättre på varje rad, -18 % samlad median-jitter. Effekten är verklig men
 * liten (~1 ms) - taktslaget är ~450 ms och BLE-latensen 132.
 *
 * Två tidigare A/B sade "ingen vinst" - de mätte beatErr (musikens egen
 * fasspridning) på OLIKA låtar, och en 200 s körning var för kort. Lärdomen:
 * mått som isolerar det man ändrar, samma låt, nog med data.
 *
 * Risken vid mic-omstart (ljudklockan står still medan offset-filtret släpar) är
 * stängd med en diskontinuitetsvakt i Analyser.setAudioClockMs.
 */
let AUDIO_CLOCK_ON = true;
/**
 * Brytare i drift (från kalibreringens `audioClock`), så att AV och PÅ kan växlas INUTI samma låt utan omstart
 * och utan att röra BLE-länken. AV nollställer analysatorns ljudklocka, annars hade wallNow() fortsatt på en
 * stillastående audioClockMs.
 */
export function setAudioClockEnabled(on: boolean): void {
  if (on === AUDIO_CLOCK_ON) return;
  AUDIO_CLOCK_ON = on;
  if (!on) analyser.clearAudioClock();
}
const analyserScratch = new Float32Array(ANALYSER_HOP);   // hoppet analysatorn får

let analyserSamplesReceived = 0;
let latestFrame: Frame | null = null;
export function getLatestFrame(): Frame | null { return latestFrame; }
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

// ── Analysatorns kostnad (ms per hopp, 375 hopp/s) ──
// Budget = 1000/375 ≈ 2.67 ms per hop. Överskrids den kappar ALSA bufferten
// och samples försvinner tyst → "ljuset känns segt" utan hög CPU. Mät ms/hop,
// INTE CPU-% (referens: DMX Zero 2W 1.03–1.26 ms/hop, spak = BIG_EVERY).
// EMA + max över senaste ~1s (~375 hops) exponeras via getAnalyserCost().
const ANALYSER_BUDGET_MS = 1000 / 375; // ≈2,667 ms per hopp
let analyserMsEMA = 0;                 // α = 0,02 → tidskonstant ~50 hopp
let analyserMsMax = 0;                 // sedan senaste getAnalyserCost()-läsning
/** Antal bearbetade hopp sedan motorstart. Nollställs ALDRIG: den är ljudklockans tidsbas (tiden får inte hoppa bakåt). */
export let analyserHopCount = 0;
/** Senaste slagens råa kickAtMs - fylls per RAM, så att inget slag missas. */
const KICK_RING = 64;
const _kickRing = new Float64Array(KICK_RING);
let _kickPos = 0, _kickLast = 0;
export function getRecentKicks(): number[] {
  return Array.from(_kickRing).filter((v) => v > 0).sort((x, y) => x - y);
}

let analyserOverBudgetCount = 0;       // hops > budget sedan senaste läsning
export function getAnalyserCost(): { msEMA: number; msMax: number; hops: number; overBudget: number; budgetMs: number; split: ReturnType<Analyser['getSplitStats']> } {
  // split: delad analysator (LOTUS_ANALYSER_SPLIT=worker): workerns eftersläpning, kostnad och tappade poster; null = odelad.
  const out = { msEMA: analyserMsEMA, msMax: analyserMsMax, hops: analyserHopCount, overBudget: analyserOverBudgetCount, budgetMs: ANALYSER_BUDGET_MS, split: analyser.getSplitStats() };
  analyserMsMax = 0;
  analyserOverBudgetCount = 0;
  return out;
}

// Bandtakten: räknar hopp till nästa bandram.
let bandHopCounter = 0;

/** Micen stoppas (stopMic nollar ringen): sampel som väntar på ett helt hopp kastas, så att första hoppet efter en
 *  omöppning börjar på första nya sampel och inte på nollor ur den tömda ringen. */
export function analysNollstall(): void { analyserSamplesReceived = 0; }

/**
 * EN LJUDPERIOD HAR KOMMIT: dränera alla hela hopp ur micens ring (alsaMic.ts äger ringen; ringPos = nästa skrivplats,
 * frameCount = periodens ramar), kör analysatorn på vart och ett och lämna en bandram var BAND_EVERY_HOPS:e hopp.
 */
export function analysPeriod(ringBuf: Float32Array, ringPos: number, frameCount: number): void {
  const mask = RING_MASK;
  // Dränera alla hela hopp som samlats: 256 ramar per period ger oftast 2 hopp, jitter kan ge 1 eller 3. Läser bakåt från ringPos.
  // Dränera alla kompletta 128-block som ackumulerats. periodSize=256 → oftast
  // 2 hops per callback; jitter kan ge 1 eller 3. Läser bakåt från ringPos.
  analyserSamplesReceived += frameCount;
  while (analyserSamplesReceived >= ANALYSER_HOP) {
    const off = analyserSamplesReceived;
    const start = (ringPos - off) & mask;
    // Kopiering med indexloop, inte set(ringBuf.subarray(...)): subarray skapade en ny vy per hopp (~100 B,
    // ~36 kB/s skräp). 128 float32 per hopp kostar ingenting; samma värden.
    for (let i = 0; i < ANALYSER_HOP; i++) analyserScratch[i] = ringBuf[(start + i) & mask];
    // Ljudklockan VARJE hopp, FÖRE process(): slagtiden stämplas då ur sampelräknaren, inte ur väggklockan vid
    // leverans (se Analyser.setAudioClockMs). Med setAudioClockEnabled(false) faller analysatorn tillbaka på Date.now().
    if (AUDIO_CLOCK_ON) analyser.setAudioClockMs(analyserHopCount * HOP_MS);
    // Analysatorns kostnad mäts bara med felsökningen på (PUT /api/debug/verbose) - ren diagnostik.
    const t0 = isDebugEnabled() ? performance.now() : 0;
    latestFrame = analyser.process(analyserScratch);
    // KICKRINGEN FYLLS HÄR, inte i motorn: ticken ser bara var ~7:e av analysatorns 375 ramar/s, och kickAtMs är
    // nollskild på ETT hopp per slag. Uppmätt: 2 slag fångade på 12 s vid 130 BPM (~26 verkliga). Här passerar alla.
    if (latestFrame && latestFrame.kickAtMs > 0 && latestFrame.kickAtMs !== _kickLast) {
      _kickLast = latestFrame.kickAtMs;
      _kickRing[_kickPos] = _kickLast; _kickPos = (_kickPos + 1) % KICK_RING;
    }
    if (t0 > 0) {
      const dt = performance.now() - t0;
      // EMA (α = 0,02, ~50 hopp) + max sedan senaste läsning
      analyserMsEMA = analyserMsEMA === 0 ? dt : analyserMsEMA + 0.02 * (dt - analyserMsEMA);
      if (dt > analyserMsMax) analyserMsMax = dt;
      if (dt > ANALYSER_BUDGET_MS) analyserOverBudgetCount++;
    }
    analyserHopCount++;   // antal process()-anrop
    analyserSamplesReceived -= ANALYSER_HOP;
    // Bandram till motorn var BAND_EVERY_HOPS:e hopp.
    if (++bandHopCounter >= BAND_EVERY_HOPS) {
      bandHopCounter = 0;
      if (latestFrame) emitBands(latestFrame);
    }
  }
}
