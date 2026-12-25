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
  pmJumps = 0;
  // vikningen: basen, antal per fack, banden, bandens vägda summa och vikterna (nu, bäst, använda)
  private readonly foldS = new Float64Array(ONSET_BINS);
  private readonly foldN = new Float64Array(ONSET_BINS);
  private readonly phF = new Float64Array(ONSET_BINS * PH_B);
  private readonly phC = new Float64Array(ONSET_BINS);
  private readonly phWt = new Float64Array(PH_B);
  private readonly phWb = new Float64Array(PH_B);
  private readonly phWc = new Float64Array(PH_B);
  // finsökningen, ett tempo per hopp: steg, plats, slut, ankaret och tiden vid start, mitten
  private onNext = 0;
  private scanStep = 0.005;
  private scanC = 99;
  private scanEnd = 0;
  private scanRef = 0;
  private scanNow = 0;
  private scanC0 = 0;
  private bestScore = 0;
  private bestBpm = 0;
  private bestPh = 0;
  private bestLag = NaN;
  private scanFar = 0;
  private phLag = 0;
  private freshTo = 0;   // färskt rutnät till
  // fasens minne och dess skala
  private readonly lm = new Float64Array(ONSET_BINS);
  private readonly lmTmp = new Float64Array(ONSET_BINS);
  private lmT = 0;
  private lmS = 1;
  // bandminnet
  private readonly pmM = new Float64Array(ONSET_BINS * PH_B);
  private readonly pmS = new Float64Array(ONSET_BINS * PH_B);
  private readonly pmN = new Float64Array(ONSET_BINS);
  private readonly pmC = new Float64Array(ONSET_BINS);
  private pmTo = 0;
  private pmR = NaN;
  private readonly pmHt = new Float64Array(16);
  private readonly pmHc = new Float64Array(16);
  private pmHp = 0;

  /** Nytt rutnät eller ny låt: minnet glöms och hoppen är fria en stund. */
  fresh(now: number): void {
    this.freshTo = now + FRESH_MS;
    this.lmClear();
  }
  /** Låtgränsen: som nytt rutnät, och nästa vikning görs direkt. */
  relock(now: number): void {
    this.fresh(now);
    this.onNext = 0;
  }
  /** Tystnad: en påbörjad sökning avbryts. */
  stop(): void { this.scanC = 99; }

  /** Ringens nya plats in i fasens minne. */
  remember(now: number, beat: Beat): void {
    const q = this.ring.last * PH_B;
    let v = 0;
    for (let k = 0; k < PH_B; k++) v += this.phWc[k] * this.ring.bands[q + k];
    this.lmAdd(now, beat, v, q);
  }

  /** Basens medel i ett fack. */
  private foldMean(k: number): number {
    const q = (k + ONSET_BINS) % ONSET_BINS;
    return this.foldN[q] ? this.foldS[q] / this.foldN[q] : 0;
  }

  /** Banden vägs ihop efter hur spetsiga de är. Ger medlet. */
  private phFold(): number {
    const F = this.phF;
    const N = this.foldN;
    const C = this.phC;
    C.fill(0);
    this.phWt.fill(0);
    let any = false;
    for (let k = 0; k < PH_B; k++) {
      let mu = 0;
      let mx = 0;
      for (let b = 0; b < ONSET_BINS; b++) {
        const v = N[b] ? F[b * PH_B + k] / N[b] : 0;
        mu += v;
        if (v > mx) mx = v;
      }
      mu /= ONSET_BINS;
      if (!(mu > 0)) continue;
      const w = (mx / mu - 1) / mu;
      any = true;
      this.phWt[k] = w;
      for (let b = 0; b < ONSET_BINS; b++) {
        if (N[b]) C[b] += w * F[b * PH_B + k] / N[b];
      }
    }
    if (!any) return 0;
    let m = 0;
    for (let b = 0; b < ONSET_BINS; b++) m += C[b];
    return m / ONSET_BINS;
  }

  /** Hoppets fas: ett tempo i finsökningen, och när den är klar flyttas ankaret till toppen. */
  onsetStep(cfg: ClockCfg, now: number): void {
    const beat = cfg.beat;
    if (!beat || beat.bpm <= 0) {
      this.scanC = 99;
      return;
    }
    if (this.scanC > this.scanEnd) {
      if (now < this.onNext) return;
      this.onNext = now + ONSET_EVERY_MS;
      this.scanRef = beat.anchorMs;
      this.scanNow = now;
      const cb = this.scanFar > 0 ? this.scanFar : beat.bpm;
      this.scanFar = 0;
      if (this.tempo.tempoBpm > 0 && Math.abs(cb / this.tempo.tempoBpm - 1) > FRESH_TEMPO) this.freshTo = now + FRESH_MS;
      if (this.tempo.tempoBpm > 0 && Math.abs(cb / this.tempo.tempoBpm - 1) > TG_FINE_MAX) {
        this.scanC0 = this.tempo.tempoBpm;
        this.scanStep = TG_FINE;
        this.scanEnd = 5;
      } else if (this.tempo.tempoBpm > 0) {
        this.scanC0 = cb;
        this.scanStep = 0.005;
        this.scanEnd = 5;
      } else {
        this.scanC0 = beat.bpm;
        this.scanStep = 0.005;
        this.scanEnd = 5;
      }

      this.scanC = -5;
      this.bestScore = 0;
    }
    const c = this.scanC++;
    const ref = this.scanRef;
    const bpm = this.scanC0 * (1 + c * this.scanStep);
    const bm = 60000 / bpm;
    this.foldS.fill(0);
    this.foldN.fill(0);
    this.phF.fill(0);
    let tot = 0;
    let n = 0;
    const { time: onT, bass: onV, count: onN, pos: onPos, bands: PV } = this.ring;
    const PF = this.phF;
    const S = this.foldS;
    const N = this.foldN;
    for (let i = 0; i < onN; i++) {
      const j = (onPos - 1 - i + ONSET_RING) % ONSET_RING;
      const t = onT[j];
      if (t > this.scanNow) continue;
      if (this.scanNow - t > ONSET_WIN_MS) break;
      const r = (t - ref) % bm;
      const b = Math.floor(((r < 0 ? r + bm : r) / bm) * ONSET_BINS) % ONSET_BINS;
      S[b] += onV[j];
      N[b]++;
      tot += onV[j];
      n++;
      const o = b * PH_B;
      const q = j * PH_B;
      for (let k = 0; k < PH_B; k++) PF[o + k] += PV[q + k];
    }
    if (n >= 100 && tot > 0) {
      const mean = this.phFold();
      const C = this.phC;
      let mx = 0;
      let mb = 0;
      for (let b = 0; b < ONSET_BINS; b++) {
        const v = C[b];
        if (v > mx) {
          mx = v;
          mb = b;
        }
      }
      const score = mean > 0 ? (mx / mean) * (c === 0 && this.scanStep === 0.005 ? SCAN_HOLD : 1) : 0;
      if (score > this.bestScore) {
        const a = C[(mb + ONSET_BINS - 1) % ONSET_BINS];
        const cc = C[mb];
        const d = C[(mb + 1) % ONSET_BINS];
        const den = a - 2 * cc + d;
        const off = den < 0 ? 0.5 * (a - d) / den : 0;
        this.bestScore = score;
        this.bestBpm = bpm;
        this.bestPh = (mb + 0.5 + off) / ONSET_BINS;
        this.phWb.set(this.phWt);
        let sx = 0;
        let sb = 0;
        for (let b = 0; b < ONSET_BINS; b++) {
          const v = this.foldMean(b);
          if (v > sx) {
            sx = v;
            sb = b;
          }
        }
        const dd = Math.abs(sb - mb);
        const dk = dd < ONSET_BINS - dd ? dd : ONSET_BINS - dd;
        if (dk <= PH_W && sx > 0) {
          const a2 = this.foldMean(sb - 1);
          const d2 = this.foldMean(sb + 1);
          const de = a2 - 2 * sx + d2;
          let l = (sb + 0.5 + (de < 0 ? 0.5 * (a2 - d2) / de : 0)) / ONSET_BINS - this.bestPh;
          l -= Math.round(l);
          this.bestLag = l;
        } else {
          this.bestLag = NaN;
        }
      }
    }
    if (c < this.scanEnd || this.bestScore < ONSET_MIN_PEAK) return;
    if (this.tempo.tempoBpm > 0) this.bestBpm = Math.min(159.9, Math.max(80, this.bestBpm));
    if (this.tempo.tempoBpm > 0 && Math.abs(this.bestBpm / this.tempo.tempoBpm - 1) > TG_FINE_MAX) {
      this.scanFar = this.bestBpm;
      return;
    }
    const oldMs = 60000 / beat.bpm;
    const idx = Math.floor((now - beat.anchorMs) / oldMs);
    const fr = (now - beat.anchorMs) / oldMs - idx;
    const nb = 60000 / this.bestBpm;
    beat.bpm = this.bestBpm;
    beat.anchorMs = now - (idx + fr) * nb;
    const shift = ((((beat.anchorMs - ref) % nb) + nb) % nb) / nb;
    if (this.bestLag === this.bestLag && now >= this.pmTo) {
      const l = this.phLag + PH_LAG_A * (this.bestLag * nb - this.phLag);
      this.phLag = l > PH_LAG_MAX ? PH_LAG_MAX : l < -PH_LAG_MAX ? -PH_LAG_MAX : l;
    }
    const lag = this.phLag / nb;
    let err = this.bestPh + lag - shift;
    err -= Math.round(err);
    const big = err >= JUMP_FRAC || err <= -JUMP_FRAC;
    this.phWc.set(this.phWb);
    const pj = this.pmJump(now, beat.anchorMs, nb);
    if (pj !== 0) {
      beat.anchorMs += pj * nb;
      this.pmTo = now + PM_HOLD_MS;
      this.pmJumps++;
    } else if (!big || (now >= this.pmTo && (now < this.freshTo || this.lmAt(err - lag) * LM_K >= this.lmAt(-lag)))) {
      beat.anchorMs += err * nb;
      if (big) this.lmTurn(err);
    } else {
      this.jumpVetos++;
    }
    this.onsetFixes++;
  }

  /** Har hela mönstret hoppat mot minnet? Ger hoppet i delar av ett slag, annars 0. */
  private pmJump(now: number, anchor: number, bm: number): number {
    if (now < this.freshTo || now < this.pmTo) {
      this.pmR = NaN;
      return 0;
    }
    const S = this.pmS;
    const N = this.pmN;
    const M = this.pmM;
    const { time: onT, count: onN, pos: onPos, bands: PV } = this.ring;
    const C = this.pmC;
    const B = ONSET_BINS;
    S.fill(0);
    N.fill(0);
    C.fill(0);
    for (let i = 0; i < onN; i++) {
      const j = (onPos - 1 - i + ONSET_RING) % ONSET_RING;
      const t = onT[j];
      if (now - t > PM_WIN_MS) break;
      const r = (t - anchor) % bm;
      const b = Math.floor(((r < 0 ? r + bm : r) / bm) * B) % B;
      N[b]++;
      const o = b * PH_B;
      const q = j * PH_B;
      for (let k = 0; k < PH_B; k++) S[o + k] += PV[q + k];
    }
    for (let b = 0; b < B; b++) {
      if (!N[b]) {
        this.pmR = NaN;
        return 0;
      }
      for (let k = 0; k < PH_B; k++) S[b * PH_B + k] /= N[b];
    }
    let wt = 0;
    for (let k = 0; k < PH_B; k++) {
      let mm = 0;
      let sm = 0;
      for (let b = 0; b < B; b++) {
        mm += M[b * PH_B + k];
        sm += S[b * PH_B + k];
      }
      mm /= B;
      sm /= B;
      let mv = 0;
      let sv = 0;
      for (let b = 0; b < B; b++) {
        const x = M[b * PH_B + k] - mm;
        const y = S[b * PH_B + k] - sm;
        mv += x * x;
        sv += y * y;
      }
      if (!(mm > 0) || !(mv > 0)) continue;
      // bandets tydlighet i minnet
      const w = Math.sqrt(mv / B) / mm;
      wt += w;
      if (!(sv > 0)) continue;
      const g = w / Math.sqrt(mv * sv);
      for (let r = 0; r < B; r++) {
        let a = 0;
        for (let b = 0; b < B; b++) a += (S[b * PH_B + k] - sm) * (M[((b - r + B) % B) * PH_B + k] - mm);
        C[r] += g * a;
      }
    }
    if (!(wt > 0)) {
      this.pmR = NaN;
      return 0;
    }
    let rb = 0;
    let cb = -1e9;
    for (let r = 0; r < B; r++) {
      if (C[r] > cb) {
        cb = C[r];
        rb = r;
      }
    }
    const rr = rb > B / 2 ? rb - B : rb;
    let pre = 0;
    for (let i = 0; i < 16; i++) {
      const dt = now - this.pmHt[i];
      if (dt >= PM_PRE1 && dt <= PM_PRE0 && this.pmHc[i] > pre) pre = this.pmHc[i];
    }
    // före hoppet satt mönstret på klockan
    this.pmHt[this.pmHp] = now;
    this.pmHc[this.pmHp] = C[0] / wt;
    this.pmHp = (this.pmHp + 1) & 15;
    if (Math.abs(rr) / B < PM_JUMP || cb / wt < PM_MIN || (cb - C[0]) / wt < PM_GAP || pre < PM_PRE || cb / wt < PM_RAT * pre) {
      this.pmR = NaN;
      return 0;
    }
    const a = C[(rb + B - 1) % B];
    const d = C[(rb + 1) % B];
    const den = a - 2 * cb + d;
    const e = (rr + (den < 0 ? 0.5 * (a - d) / den : 0)) / B;
    const p = this.pmR;
    this.pmR = e;
    if (!(p === p) || Math.abs(p - e) > 2 / B) return 0;
    this.pmR = NaN;
    return e;
  }

  /** Fasens minne glöms. */
  private lmClear(): void {
    this.lm.fill(0);
    this.pmM.fill(0);
  }

  /** Minnet vid en fas, bästa av fem fack. */
  private lmAt(ph: number): number {
    const c = Math.round(ph * ONSET_BINS);
    let v = 0;
    for (let d = -2; d <= 2; d++) {
      const x = this.lm[(((c + d) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS];
      if (x > v) v = x;
    }
    return v;
  }

  /** Minnet vrids med ankaret efter ett hopp. */
  private lmTurn(err: number): void {
    const r = Math.round(err * ONSET_BINS);
    const L = this.lm;
    const T = this.lmTmp;
    T.set(L);
    for (let b = 0; b < ONSET_BINS; b++) L[b] = T[(((b + r) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS];
    const M = this.pmM;
    const U = this.pmS;
    U.set(M);
    for (let b = 0; b < ONSET_BINS; b++) {
      const s = ((((b + r) % ONSET_BINS) + ONSET_BINS) % ONSET_BINS) * PH_B;
      for (let k = 0; k < PH_B; k++) M[b * PH_B + k] = U[s + k];
    }
  }

  /** Ett värde in i minnet på rutnätets fas. */
  private lmAdd(now: number, b: Beat, v: number, q: number): void {
    const per = 60000 / b.bpm;
    let p = (now - b.anchorMs) / per;
    p -= Math.floor(p);
    const dec = this.lmT > 0 && now > this.lmT ? Math.exp(-(now - this.lmT) / LM_TAU_MS) : 1;
    this.lmT = now;
    // lat dämpning: tabellen = L x lmS, jämförelserna (lmAt mot lmAt) tar ut skalan
    const L = this.lm;
    this.lmS *= dec;
    if (this.lmS < 1e-200) {
      for (let i = 0; i < ONSET_BINS; i++) L[i] *= this.lmS;
      for (let i = 0; i < ONSET_BINS * PH_B; i++) this.pmM[i] *= this.lmS;
      this.lmS = 1;
    }
    const bi = Math.floor(p * ONSET_BINS) % ONSET_BINS;
    L[bi] += v / this.lmS;
    for (let k = 0; k < PH_B; k++) this.pmM[bi * PH_B + k] += this.ring.bands[q + k] / this.lmS;
  }
}
