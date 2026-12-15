/**
 * MICENS ANALYS (lotus): analysatorn och allt som hör till dess hopp - ljudklockan, senaste ramen, kickringen, kostnadsmätningen
 * och uppvärmningen. Utbrutet ur alsaMic.ts 2026-12-15 (koden flyttad ordagrant). alsaMic.ts fyller ringen och anropar
 * analysPeriod en gång per ljudperiod; bandramen lämnas till micBand.ts.
 */
import { readFileSync } from 'node:fs';
import { isDebugEnabled } from './debugLog.js';
import { seedAnalyserGain, kopplaAutogain } from './autogain.js';
import { createAnalyser, type Frame, type Analyser } from './audio-analyser/index.js';
import { Analyser as AnalyserClass } from './audio-analyser/index.js';   // uppvarmningens skrapinstans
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
  // A/B-kontrollerad DSP: log-kompression, per-bin-whitening och novelty-normalisering.
  // AV SOM STANDARD (2026-09-19): 09-04-bygget ignorerade flaggan tyst; nar ett HEAD-bygge deployades 17:10
  // slog den till skarpt for forsta gangen och tempotraffen foll 30/64 -> 12/64 pa samma korpus (bench.mjs),
  // live 50 % -> 16 % ok. Flaggan LOTUS_ONSET_ENH togs bort 12-14 (aldrig satt): av i koden.
  onsetEnhancements: false,
};
const analyser = createAnalyser(ANALYSER_CFG);
kopplaAutogain((seed) => analyser.resetGain(seed));   // autogainens AGC-seed (autogain.ts)
analyser.setGainLock(false);

/**
 * UPPVARMNING I BAKGRUNDEN (2026-10-04, portad fran pi-dmx warmup.ts). V8 optimerar process() forst nar den varit het en
 * stund och kastar optimerad kod varje gang en gren kors forsta gangen (drop, tystnad, latgrans, tempokandidat) - matt pa
 * lotus: 0,3-0,85 s ren CPU-stallar de forsta 1-2 min efter varje kallstart (omstart 05:00, deploy). En SKRAP-instans med
 * samma konfig och samma roll (fast vid LOTUS_ANALYSER_SPLIT, annars all) kor DMX:s 74 s-klipp i bitar om hogst
 * 4 ms (forr flaggan LOTUS_WARMUP_BUDGET_MS, borttagen 12-14) per setImmediate-varv -> samma funktioner och objektformer blir varma, tillstandet kastas.
 * Bitarna halls korta (ALSA-bufferten) - pi-dmx 09-27: en synkron variant blockerade event-loopen 30-50 s.
 * LOTUS_WARMUP=<sokvag> valjer fil, LOTUS_WARMUP=0 stanger av.
 */
export function varmUppAnalysatorn(path: string, micAktiv: () => boolean, done: (r: { hops: number; ms: number; secs: number } | null) => void): void {
  let d: Buffer;
  try { d = readFileSync(path); } catch { done(null); return; }
  if (d.length < 48 || d.toString('ascii', 0, 4) !== 'RIFF' || d.readUInt16LE(22) !== 1 || d.readUInt32LE(24) !== SAMPLE_RATE || d.readUInt16LE(34) !== 16) { done(null); return; }
  const n = (d.length - 44) >> 1, HOP = ANALYSER_CFG.hopSize;
  const BUDGET_MS = Math.max(1, Math.min(50, 4));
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
      console.warn(`[warmup] avbruten efter ${hops} hop: ${(e as Error)?.message ?? e}`);   // skrapet far aldrig falla motorn
      done(null); return;
    }
    if (off + HOP <= n) setImmediate(step);
    else done({ hops, ms: performance.now() - t0, secs: n / SAMPLE_RATE });
  };
  setImmediate(step);
}

/**
 * LJUDKLOCKAN AR PA (flaggan LOTUS_AUDIO_CLOCK togs bort 12-14; setAudioClockEnabled stanger av).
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
let AUDIO_CLOCK_ON = true;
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

// ── Analyser cost budget (ms per 128-hop @ 375 Hz) ──────────────────────────
// Budget = 1000/375 ≈ 2.67 ms per hop. Överskrids den kappar ALSA bufferten
// och samples försvinner tyst → "ljuset känns segt" utan hög CPU. Mät ms/hop,
// INTE CPU-% (referens: DMX Zero 2W 1.03–1.26 ms/hop, spak = BIG_EVERY).
// EMA + max över senaste ~1s (~375 hops) exponeras via getAnalyserCost().
const ANALYSER_BUDGET_MS = 1000 / 375; // ≈2.667 per 128-hop
let analyserMsEMA = 0;                 // α=0.02 → ~50-hop tidskonstant
let analyserMsMax = 0;                 // sedan senaste getAnalyserCost()-läsning
export let analyserHopCount = 0;
/**
 * EGEN, ALDRIG NOLLSTALLD hop-raknare — ljudklockans tidsbas.
 *
 * `analyserHopCount` duger inte: `resetFluxState()` nollstaller den, och den
 * anropas bland annat vid latbyte. Tiden skulle da hoppa bakat.
 */
let fpHopCount = 0;
/** Senaste slagens ra kickAtMs — fylls per FRAME, sa inget slag missas. */
const KICK_RING = 64;
const _kickRing = new Float64Array(KICK_RING);
let _kickPos = 0, _kickLast = 0;
export function getRecentKicks(): number[] {
  return Array.from(_kickRing).filter((v) => v > 0).sort((x, y) => x - y);
}

let analyserOverBudgetCount = 0;       // hops > budget sedan senaste läsning
export function getAnalyserCost(): { msEMA: number; msMax: number; hops: number; overBudget: number; budgetMs: number; split: ReturnType<Analyser['getSplitStats']> } {
  // split: delad analysator (LOTUS_ANALYSER_SPLIT=worker): workerns lagg/kostnad/tappade records, null = odelad.
  const out = { msEMA: analyserMsEMA, msMax: analyserMsMax, hops: analyserHopCount, overBudget: analyserOverBudgetCount, budgetMs: ANALYSER_BUDGET_MS, split: analyser.getSplitStats() };
  analyserMsMax = 0;
  analyserOverBudgetCount = 0;
  return out;
}

// Bandtakten: räknar hopp till nästa bandram.
let bandHopCounter = 0;

/**
 * EN LJUDPERIOD HAR KOMMIT: dränera alla hela hopp ur micens ring (alsaMic.ts äger ringen; ringPos = nästa skrivplats,
 * frameCount = periodens ramar), kör analysatorn på vart och ett och lämna en bandram var BAND_EVERY_HOPS:e hopp.
 */
export function analysPeriod(ringBuf: Float32Array, ringPos: number, frameCount: number): void {
  const mask = RING_MASK;
  // Portable analyser: egen 128-hop-tap (375 Hz), decoupled från 480-hop-FFT:n.
  // Dränera alla kompletta 128-block som ackumulerats. periodSize=256 → oftast
  // 2 hops per callback; jitter kan ge 1 eller 3. Läser bakåt från ringPos.
  analyserSamplesReceived += frameCount;
  while (analyserSamplesReceived >= ANALYSER_HOP) {
    const off = analyserSamplesReceived;
    const start = (ringPos - off) & mask;
    // Kopiering med indexloop, inte dst.set(ringBuf.subarray(...)): subarray skapade en ny vy per hop (~100 B,
    // ~36 kB/s skrap). 128 float32 per hop kostar ingenting; samma varden som forut.
    const dst = analyserScratch;
    for (let i = 0; i < ANALYSER_HOP; i++) dst[i] = ringBuf[(start + i) & mask];
    // Ljudklockan VARJE hop, FORE ett ev. process(): slagtiden stamplas da ur
    // sampelraknaren, inte ur vaggklockan vid leverans. Se Analyser.setAudioClockMs.
    // setAudioClockEnabled(false) stanger av matningen -> analysatorn faller tillbaka pa
    // Date.now(), alltsa exakt det gamla beteendet. Finns for A/B av fixen live;
    // replay-banken kan inte mata den (den kor redan pa sampelklockan).
    if (AUDIO_CLOCK_ON) analyser.setAudioClockMs(fpHopCount * HOP_MS);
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
    if (t0 > 0) {
      const dt = performance.now() - t0;
      // EMA (alfa=0.02, ~50 anrop) + max sedan senaste lasning
      analyserMsEMA = analyserMsEMA === 0 ? dt : analyserMsEMA + 0.02 * (dt - analyserMsEMA);
      if (dt > analyserMsMax) analyserMsMax = dt;
      if (dt > ANALYSER_BUDGET_MS) analyserOverBudgetCount++;
    }
    analyserHopCount++;   // = antal process()-anrop (frames), inte 128-hop
    fpHopCount++;
    analyserSamplesReceived -= ANALYSER_HOP;
    // Band-event mot motorn var BAND_EVERY_HOPS:e analysator-hop (~75 Hz).
    if (++bandHopCounter >= BAND_EVERY_HOPS) {
      bandHopCounter = 0;
      if (latestFrame) emitBands(latestFrame);
    }
  }
}

/** Låtbyte m.m. (resetFluxState): bandtakten, analysatorns AGC (seedad ur kalibreringen), senaste ramen och kostnadsmätningen börjar om. */
export function analysNollstall(): void {
  bandHopCounter = 0;
  // Analysatorns AGC startas om — men SEEDAD från kalibreringen (se
  // seedAnalyserGain) istället för 1×, så den är i rätt storleksordning direkt.
  seedAnalyserGain('reset');

  latestFrame = null;
  analyserSamplesReceived = 0;
  analyserMsEMA = 0; analyserMsMax = 0; analyserHopCount = 0; analyserOverBudgetCount = 0;
}
