/** KLOCKAN, DEL 2: FASEN. Var i slaget musiken är: banden viks på tempot fyra gånger i sekunden och ankaret flyttas till toppen.
 *  Varför talen är som de är: docs/analysator/analyserClockPhase.md */
import type { Beat, ClockCfg } from "./analyserClock.js";
import { ONSET_BINS as BINS, ONSET_RING as RING, PH_B as BAND, type OnsetRing, type TempoSearch } from "./analyserClockTempo.js";
import { stabilise } from "./analyserFack.js";

const ONSET_BINS = BINS, ONSET_RING = RING, PH_B = BAND;   // egna kopior: V8 viker inte in importerade konstanter i slingorna (p99 +50 us)
const ONSET_WIN_MS = 5000, ONSET_EVERY_MS = 250, ONSET_MIN_PEAK = 1.5;   // vikningens fönster, hur ofta, och hur spetsig toppen måste vara
const SCAN_HOLD = 1.06;   // nuvarande tempo får så mycket förtur i finsökningen
const TG_FINE = 0.0025, TG_FINE_MAX = 0.0125;   // finsökningens steg, och hur långt från tempot den får gå
const PH_W = 4, PH_LAG_A = 0.05, PH_LAG_MAX = 30;   // bandfasens förskjutning mot basen: fack, insteg, högst ms
const FRESH_MS = 8000, FRESH_TEMPO = 0.04;   // färskt rutnät: alla hopp är fria så länge, efter ny låt eller så stort tempohopp
export const JUMP_FRAC = 0.12;   // från så många slag är en rättning ett hopp
const LM_TAU_MS = 10000, LM_K = 1.2;   // fasens minne: glömska, och hur mycket svagare den nya platsen får vara
// SAMMA MÖNSTER, FLYTTAT: hela bandmönstret har hoppat mot minnet
const PM_WIN_MS = 2000, PM_MIN = 0.55, PM_GAP = 0.2, PM_PRE = 0.7, PM_RAT = 0.75, PM_JUMP = 0.2;
const PM_PRE0 = 3500, PM_PRE1 = 1000, PM_HOLD_MS = ONSET_WIN_MS;

export class PhaseLock {
  constructor(private readonly ring: OnsetRing, private readonly tempo: TempoSearch) { stabilise(this); }
  // räknare för bänken: rättningar, stoppade hopp, mönsterhopp
  onsetFixes = 0;
  jumpVetos = 0;
  patternJumps = 0;

  // VIKNINGEN: ett slag i ONSET_BINS fack
  private readonly foldBass = new Float64Array(ONSET_BINS);   // basens summa
  private readonly foldCount = new Float64Array(ONSET_BINS);   // prov per fack
  private readonly foldBands = new Float64Array(ONSET_BINS * PH_B);   // bandens summa
  private readonly foldMix = new Float64Array(ONSET_BINS);   // banden vägda ihop
  private readonly weightNow = new Float64Array(PH_B);   // bandens vikter, detta tempo
  private readonly weightBest = new Float64Array(PH_B);   // vid bästa tempot
  private readonly weightUsed = new Float64Array(PH_B);   // de som gäller

  // FINSÖKNINGEN: ett tempo per hopp
  private scanNextAt = 0;   // nästa sökning
  private scanStep = 0.005;   // tempostegets storlek
  private scanIndex = 99;   // steget, -5 till scanEnd; 99 = ingen sökning
  private scanEnd = 0;
  private scanAnchor = 0;   // ankaret vid start
  private scanAt = 0;   // tiden vid start
  private scanBpm = 0;   // tempot i mitten
  private bestScore = 0;   // bästa stegets spetsighet
  private bestBpm = 0;
  private bestPhase = 0;   // och dess fas
  private bestLag = NaN;   // basens förskjutning mot banden, NaN = okänd
  private scanFarBpm = 0;   // börja nästa sökning här, 0 = nej
  private bandLagMs = 0;   // förskjutningen, utjämnad
  private freshTo = 0;   // färskt rutnät till

  // FASENS MINNE
  private readonly memory = new Float64Array(ONSET_BINS);   // nivå per fack, utan skalan
  private readonly memoryCopy = new Float64Array(ONSET_BINS);   // arbetsyta
  private memoryTime = 0;   // senaste värdet
  private memoryScale = 1;   // gemensam glömska

  // BANDMINNET: har hela mönstret flyttat sig?
  private readonly patternMemory = new Float64Array(ONSET_BINS * PH_B);   // banden per fack, samma skala
  private readonly patternNow = new Float64Array(ONSET_BINS * PH_B);   // de senaste PM_WIN_MS
  private readonly patternCount = new Float64Array(ONSET_BINS);   // prov per fack
  private readonly patternMatch = new Float64Array(ONSET_BINS);   // likheten per vridning
  private patternHoldTo = 0;   // inga nya mönsterhopp före
  private patternShift = NaN;   // förra sökningens hopp, NaN = inget
  private readonly matchTimes = new Float64Array(16);   // ring: när
  private readonly matchValues = new Float64Array(16);   // ring: likheten utan vridning
  private matchPos = 0;

  /** Nytt rutnät eller ny låt: minnet glöms och hoppen är fria en stund. */
  fresh(now: number): void {
    this.freshTo = now + FRESH_MS;
    this.memoryClear();
  }
  /** Låtgränsen: som nytt rutnät, och nästa vikning görs direkt. */
  relock(now: number): void {
    this.fresh(now);
    this.scanNextAt = 0;
  }
  /** Tystnad: en påbörjad sökning avbryts. */
  stop(): void { this.scanIndex = 99; }

  /** Ringens nya plats in i fasens minne. */
  remember(now: number, beat: Beat): void {
    const ringAt = this.ring.last * PH_B;
    let level = 0;
    for (let k = 0; k < PH_B; k++) level += this.weightUsed[k] * this.ring.bands[ringAt + k];
    this.memoryAdd(now, beat, level, ringAt);
  }

  /** Basens medel i ett fack. */
  private foldMean(bin: number): number {
    const wrapped = (bin + ONSET_BINS) % ONSET_BINS;
    return this.foldCount[wrapped] ? this.foldBass[wrapped] / this.foldCount[wrapped] : 0;
  }

  /** Banden vägs ihop efter hur spetsiga de är. Ger medlet. */
  private foldMixed(): number {
    const foldBands = this.foldBands;
    const foldCount = this.foldCount;
    const mix = this.foldMix;
    mix.fill(0);
    this.weightNow.fill(0);
    let any = false;
    for (let k = 0; k < PH_B; k++) {
      let mean = 0;
      let top = 0;
      for (let bin = 0; bin < ONSET_BINS; bin++) {
        const value = foldCount[bin] ? foldBands[bin * PH_B + k] / foldCount[bin] : 0;
        mean += value;
        if (value > top) top = value;
      }
      mean /= ONSET_BINS;
      if (!(mean > 0)) continue;
      const weight = (top / mean - 1) / mean;
      any = true;
      this.weightNow[k] = weight;
      for (let bin = 0; bin < ONSET_BINS; bin++) {
        if (foldCount[bin]) mix[bin] += weight * foldBands[bin * PH_B + k] / foldCount[bin];
      }
    }
    if (!any) return 0;
    let total = 0;
    for (let bin = 0; bin < ONSET_BINS; bin++) total += mix[bin];
    return total / ONSET_BINS;
  }

  /** Hoppets fas: ett tempo i finsökningen, och när den är klar flyttas ankaret till toppen. */
  phaseStep(cfg: ClockCfg, now: number): void {
    const beat = cfg.beat;
    if (!beat || beat.bpm <= 0) {
      this.scanIndex = 99;
      return;
    }
    if (this.scanIndex > this.scanEnd) {
      if (now < this.scanNextAt) return;
      this.scanNextAt = now + ONSET_EVERY_MS;
      this.scanAnchor = beat.anchorMs;
      this.scanAt = now;
      const fromBpm = this.scanFarBpm > 0 ? this.scanFarBpm : beat.bpm;
      this.scanFarBpm = 0;
      if (this.tempo.tempoBpm > 0 && Math.abs(fromBpm / this.tempo.tempoBpm - 1) > FRESH_TEMPO) this.freshTo = now + FRESH_MS;
      if (this.tempo.tempoBpm > 0 && Math.abs(fromBpm / this.tempo.tempoBpm - 1) > TG_FINE_MAX) {
        this.scanBpm = this.tempo.tempoBpm;
        this.scanStep = TG_FINE;
        this.scanEnd = 5;
      } else if (this.tempo.tempoBpm > 0) {
        this.scanBpm = fromBpm;
        this.scanStep = 0.005;
        this.scanEnd = 5;
      } else {
        this.scanBpm = beat.bpm;
        this.scanStep = 0.005;
        this.scanEnd = 5;
      }

      this.scanIndex = -5;
      this.bestScore = 0;
    }
    const index = this.scanIndex++;
    const anchor = this.scanAnchor;
    const bpm = this.scanBpm * (1 + index * this.scanStep);
    const beatMs = 60000 / bpm;
    this.foldBass.fill(0);
    this.foldCount.fill(0);
    this.foldBands.fill(0);
    let bassTotal = 0;
    let used = 0;
    const { time, bass, count, pos, bands } = this.ring;
    const foldBands = this.foldBands;
    const foldBass = this.foldBass;
    const foldCount = this.foldCount;
    for (let i = 0; i < count; i++) {
      const slot = (pos - 1 - i + ONSET_RING) % ONSET_RING;
      const at = time[slot];
      if (at > this.scanAt) continue;
      if (this.scanAt - at > ONSET_WIN_MS) break;
      const offset = (at - anchor) % beatMs;
      const bin = Math.floor(((offset < 0 ? offset + beatMs : offset) / beatMs) * ONSET_BINS) % ONSET_BINS;
      foldBass[bin] += bass[slot];
      foldCount[bin]++;
      bassTotal += bass[slot];
      used++;
      const foldAt = bin * PH_B;
      const ringAt = slot * PH_B;
      for (let k = 0; k < PH_B; k++) foldBands[foldAt + k] += bands[ringAt + k];
    }
    if (used >= 100 && bassTotal > 0) {
      const mean = this.foldMixed();
      const mix = this.foldMix;
      let top = 0;
      let topBin = 0;
      for (let bin = 0; bin < ONSET_BINS; bin++) {
        const value = mix[bin];
        if (value > top) {
          top = value;
          topBin = bin;
        }
      }
      const score = mean > 0 ? (top / mean) * (index === 0 && this.scanStep === 0.005 ? SCAN_HOLD : 1) : 0;
      if (score > this.bestScore) {
        const left = mix[(topBin + ONSET_BINS - 1) % ONSET_BINS];
        const middle = mix[topBin];
        const right = mix[(topBin + 1) % ONSET_BINS];
        const curve = left - 2 * middle + right;
        const topOffset = curve < 0 ? 0.5 * (left - right) / curve : 0;
        this.bestScore = score;
        this.bestBpm = bpm;
        this.bestPhase = (topBin + 0.5 + topOffset) / ONSET_BINS;
        this.weightBest.set(this.weightNow);
        let bassTop = 0;
        let bassBin = 0;
        for (let bin = 0; bin < ONSET_BINS; bin++) {
          const value = this.foldMean(bin);
          if (value > bassTop) {
            bassTop = value;
            bassBin = bin;
          }
        }
        const rawDist = Math.abs(bassBin - topBin);
        const dist = rawDist < ONSET_BINS - rawDist ? rawDist : ONSET_BINS - rawDist;
        if (dist <= PH_W && bassTop > 0) {
          const bassLeft = this.foldMean(bassBin - 1);
          const bassRight = this.foldMean(bassBin + 1);
          const bassCurve = bassLeft - 2 * bassTop + bassRight;
          let bassLag = (bassBin + 0.5 + (bassCurve < 0 ? 0.5 * (bassLeft - bassRight) / bassCurve : 0)) / ONSET_BINS - this.bestPhase;
          bassLag -= Math.round(bassLag);
          this.bestLag = bassLag;
        } else {
          this.bestLag = NaN;
        }
      }
    }
    if (index < this.scanEnd || this.bestScore < ONSET_MIN_PEAK) return;
    if (this.tempo.tempoBpm > 0) this.bestBpm = Math.min(159.9, Math.max(80, this.bestBpm));
    if (this.tempo.tempoBpm > 0 && Math.abs(this.bestBpm / this.tempo.tempoBpm - 1) > TG_FINE_MAX) {
      this.scanFarBpm = this.bestBpm;
      return;
    }
    const oldBeatMs = 60000 / beat.bpm;
    const beatIndex = Math.floor((now - beat.anchorMs) / oldBeatMs);
    const beatPart = (now - beat.anchorMs) / oldBeatMs - beatIndex;
    const newBeatMs = 60000 / this.bestBpm;
    beat.bpm = this.bestBpm;
    beat.anchorMs = now - (beatIndex + beatPart) * newBeatMs;
    const shift = ((((beat.anchorMs - anchor) % newBeatMs) + newBeatMs) % newBeatMs) / newBeatMs;
    if (this.bestLag === this.bestLag && now >= this.patternHoldTo) {
      const lagMs = this.bandLagMs + PH_LAG_A * (this.bestLag * newBeatMs - this.bandLagMs);
      this.bandLagMs = lagMs > PH_LAG_MAX ? PH_LAG_MAX : lagMs < -PH_LAG_MAX ? -PH_LAG_MAX : lagMs;
    }
    const bandLag = this.bandLagMs / newBeatMs;
    let error = this.bestPhase + bandLag - shift;
    error -= Math.round(error);
    const isJump = error >= JUMP_FRAC || error <= -JUMP_FRAC;
    this.weightUsed.set(this.weightBest);
    const jump = this.patternJump(now, beat.anchorMs, newBeatMs);
    if (jump !== 0) {
      beat.anchorMs += jump * newBeatMs;
      this.patternHoldTo = now + PM_HOLD_MS;
      this.patternJumps++;
    } else if (!isJump || (now >= this.patternHoldTo
      && (now < this.freshTo || this.memoryNear(error - bandLag) * LM_K >= this.memoryNear(-bandLag)))) {
      beat.anchorMs += error * newBeatMs;
      if (isJump) this.memoryTurn(error);
    } else {
      this.jumpVetos++;
    }
    this.onsetFixes++;
  }

  /** Har hela mönstret hoppat mot minnet? Ger hoppet i delar av ett slag, annars 0. */
  private patternJump(now: number, anchor: number, beatMs: number): number {
    if (now < this.freshTo || now < this.patternHoldTo) {
      this.patternShift = NaN;
      return 0;
    }
    const pattern = this.patternNow;
    const patternCount = this.patternCount;
    const memory = this.patternMemory;
    const { time, count, pos, bands } = this.ring;
    const match = this.patternMatch;
    const bins = ONSET_BINS;
    pattern.fill(0);
    patternCount.fill(0);
    match.fill(0);
    for (let i = 0; i < count; i++) {
      const slot = (pos - 1 - i + ONSET_RING) % ONSET_RING;
      const at = time[slot];
      if (now - at > PM_WIN_MS) break;
      const offset = (at - anchor) % beatMs;
      const bin = Math.floor(((offset < 0 ? offset + beatMs : offset) / beatMs) * bins) % bins;
      patternCount[bin]++;
      const foldAt = bin * PH_B;
      const ringAt = slot * PH_B;
      for (let k = 0; k < PH_B; k++) pattern[foldAt + k] += bands[ringAt + k];
    }
    for (let bin = 0; bin < bins; bin++) {
      if (!patternCount[bin]) {
        this.patternShift = NaN;
        return 0;
      }
      for (let k = 0; k < PH_B; k++) pattern[bin * PH_B + k] /= patternCount[bin];
    }
    let weightTotal = 0;
    for (let k = 0; k < PH_B; k++) {
      let memoryMean = 0;
      let patternMean = 0;
      for (let bin = 0; bin < bins; bin++) {
        memoryMean += memory[bin * PH_B + k];
        patternMean += pattern[bin * PH_B + k];
      }
      memoryMean /= bins;
      patternMean /= bins;
      let memoryVar = 0;
      let patternVar = 0;
      for (let bin = 0; bin < bins; bin++) {
        const memoryDiff = memory[bin * PH_B + k] - memoryMean;
        const patternDiff = pattern[bin * PH_B + k] - patternMean;
        memoryVar += memoryDiff * memoryDiff;
        patternVar += patternDiff * patternDiff;
      }
      if (!(memoryMean > 0) || !(memoryVar > 0)) continue;
      // bandets tydlighet i minnet
      const weight = Math.sqrt(memoryVar / bins) / memoryMean;
      weightTotal += weight;
      if (!(patternVar > 0)) continue;
      const gain = weight / Math.sqrt(memoryVar * patternVar);
      for (let rotation = 0; rotation < bins; rotation++) {
        let sum = 0;
        for (let bin = 0; bin < bins; bin++) sum += (pattern[bin * PH_B + k] - patternMean) * (memory[((bin - rotation + bins) % bins) * PH_B + k] - memoryMean);
        match[rotation] += gain * sum;
      }
    }
    if (!(weightTotal > 0)) {
      this.patternShift = NaN;
      return 0;
    }
    let bestRotation = 0;
    let bestMatch = -1e9;
    for (let rotation = 0; rotation < bins; rotation++) {
      if (match[rotation] > bestMatch) {
        bestMatch = match[rotation];
        bestRotation = rotation;
      }
    }
    const signedRotation = bestRotation > bins / 2 ? bestRotation - bins : bestRotation;
    let matchBefore = 0;
    for (let i = 0; i < 16; i++) {
      const ageMs = now - this.matchTimes[i];
      if (ageMs >= PM_PRE1 && ageMs <= PM_PRE0 && this.matchValues[i] > matchBefore) matchBefore = this.matchValues[i];
    }
    // före hoppet satt mönstret på klockan
    this.matchTimes[this.matchPos] = now;
    this.matchValues[this.matchPos] = match[0] / weightTotal;
    this.matchPos = (this.matchPos + 1) & 15;
    if (Math.abs(signedRotation) / bins < PM_JUMP || bestMatch / weightTotal < PM_MIN
      || (bestMatch - match[0]) / weightTotal < PM_GAP || matchBefore < PM_PRE
      || bestMatch / weightTotal < PM_RAT * matchBefore) {
      this.patternShift = NaN;
      return 0;
    }
    const left = match[(bestRotation + bins - 1) % bins];
    const right = match[(bestRotation + 1) % bins];
    const curve = left - 2 * bestMatch + right;
    const jump = (signedRotation + (curve < 0 ? 0.5 * (left - right) / curve : 0)) / bins;
    const previous = this.patternShift;
    this.patternShift = jump;
    if (!(previous === previous) || Math.abs(previous - jump) > 2 / bins) return 0;
    this.patternShift = NaN;
    return jump;
  }

  /** Fasens minne glöms. */
  private memoryClear(): void {
    this.memory.fill(0);
    this.patternMemory.fill(0);
  }

  /** Minnet vid en fas, bästa av fem fack. */
  private memoryNear(phase: number): number {
    const center = Math.round(phase * ONSET_BINS);
    let top = 0;
    for (let d = -2; d <= 2; d++) {
      const value = this.memory[(((center + d) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS];
      if (value > top) top = value;
    }
    return top;
  }

  /** Minnet vrids med ankaret efter ett hopp. */
  private memoryTurn(error: number): void {
    const turn = Math.round(error * ONSET_BINS);
    const memory = this.memory;
    const copy = this.memoryCopy;
    copy.set(memory);
    for (let bin = 0; bin < ONSET_BINS; bin++) memory[bin] = copy[(((bin + turn) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS];
    const pattern = this.patternMemory;
    const patternCopy = this.patternNow;
    patternCopy.set(pattern);
    for (let bin = 0; bin < ONSET_BINS; bin++) {
      const from = ((((bin + turn) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS) * PH_B;
      for (let k = 0; k < PH_B; k++) pattern[bin * PH_B + k] = patternCopy[from + k];
    }
  }

  /** Ett värde in i minnet på rutnätets fas. */
  private memoryAdd(now: number, beat: Beat, level: number, ringAt: number): void {
    const beatMs = 60000 / beat.bpm;
    let phase = (now - beat.anchorMs) / beatMs;
    phase -= Math.floor(phase);
    const decay = this.memoryTime > 0 && now > this.memoryTime ? Math.exp(-(now - this.memoryTime) / LM_TAU_MS) : 1;
    this.memoryTime = now;
    // lat dämpning: minnet = memory x memoryScale, jämförelserna (memoryNear mot memoryNear) tar ut skalan
    const memory = this.memory;
    this.memoryScale *= decay;
    if (this.memoryScale < 1e-200) {
      for (let i = 0; i < ONSET_BINS; i++) memory[i] *= this.memoryScale;
      for (let i = 0; i < ONSET_BINS * PH_B; i++) this.patternMemory[i] *= this.memoryScale;
      this.memoryScale = 1;
    }
    const bin = Math.floor(phase * ONSET_BINS) % ONSET_BINS;
    memory[bin] += level / this.memoryScale;
    for (let k = 0; k < PH_B; k++) this.patternMemory[bin * PH_B + k] += this.ring.bands[ringAt + k] / this.memoryScale;
  }
}
