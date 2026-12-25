/** KLOCKAN, DEL 3: ETTAN. Vilket av fyra slag takten börjar på: basens stigning, kickens återkomst och virveln på 2 och 4,
 *  bokfört per slag.
 *  Varför talen är som de är: docs/analysator/analyserClockBar.md */
import type { Frame } from "./analyser.js";
import type { Beat } from "./analyserClock.js";
import { stabilise } from "./analyserFack.js";

const BAR_DECAY = 0.99, BAR_MIN = 16, BAR_MARGIN = 0.06;   // glömska per slag, slag före första beskedet, ledning för att byta etta
const BAR_WIN0 = -0.2, BAR_WIN1 = 0.3, BAR_RISE_HOPS = 6;   // fönstret kring slaget (delar av slaget), stigningens hopp
const BAR_W_BASS = 0.5, BAR_W_BEAT = 0.25, BAR_R_MAX = 2;   // vikter: basgången och virveln mot kicken, tak för kickens återkomst
const BAR_Q = 8, BAR_BEAT_Q = 2;   // delar av slaget för virveln, varav slagets början
export class BarCount {
  constructor() { stabilise(this); }
  barOff = 0;   // slag från ankaret till ettan
  barShifts = 0;   // räknare för bänken
  // poängen per plats i takten: kick, basgång, kickens återkomst, virvel
  private readonly barK = new Float64Array(4);
  private readonly barL = new Float64Array(4);
  private readonly barR = new Float64Array(4);
  private readonly barX = new Float64Array(4);
  // slag räknade, slaget som mäts, platsen som är ettan
  private barN = 0;
  private barIdx = NaN;
  private barM = 0;
  // slag som rutnätet hoppat (platsen följer musiken), förra slagets tid och nummer
  private barJ = 0;
  private barJr = 0;
  private barPT = 0;
  private barPI = NaN;
  // slagets toppar, de två förra slagens kick, medel
  private bK = 0;
  private bL = 0;
  private bE = 0;
  private bE1 = 0;
  private bE2 = 0;
  private bEm = 0;
  // diskanten i slagets delar
  private readonly barV = new Float64Array(BAR_Q);
  private readonly barVc = new Float64Array(BAR_Q);
  private barTi = NaN;
  private barTe = 0;
  private readonly linK = new Float64Array(BAR_RISE_HOPS);
  private readonly linL = new Float64Array(BAR_RISE_HOPS);
  private linPos = 0;

  /** Har ettan tillräckligt underlag? */
  barKnown(): boolean { return this.barN >= BAR_MIN; }

  /** Börja om. Ettan står kvar där den är tills nytt underlag finns. */
  barReset(): void {
    this.barK.fill(0);
    this.barL.fill(0);
    this.barR.fill(0);
    this.barX.fill(0);
    this.barTi = NaN;
    this.bE1 = 0;
    this.bE2 = 0;
    this.bEm = 0;
    this.barN = 0;
    this.barIdx = NaN;
    this.barM = this.barOff & 3;
    this.barJ = 0;
    this.barJr = 0;
    this.barPI = NaN;
  }

  /** Hoppet: slagets toppar samlas, och ett färdigt slag bokförs. */
  barStep(frame: Frame, beat: Beat, now: number): void {
    const sa = frame.specAbs;
    const p = this.linPos;
    const k = (sa?.sub ?? 0) + (sa?.kick ?? 0);
    const l = sa?.bass ?? 0;
    const rk = k - this.linK[p];
    const rl = l - this.linL[p];
    this.linK[p] = k;
    this.linL[p] = l;
    this.linPos = (p + 1) % BAR_RISE_HOPS;
    if (!(beat.bpm > 40)) return;
    const per = 60000 / beat.bpm;
    const pos = (now - beat.anchorMs) / per;
    const idx = Math.floor(pos - BAR_WIN0);
    if (idx !== this.barIdx) {
      if (idx === this.barIdx + 1) this.barCommit(beat.anchorMs + this.barIdx * per, per);
      this.barIdx = idx;
      this.bK = 0;
      this.bL = 0;
      this.bE = 0;
    }
    if (pos - idx <= BAR_WIN1) {
      if (rk > this.bK) this.bK = rk;
      if (k > this.bE) this.bE = k;
      if (rl > this.bL) this.bL = rl;
    }
    {
      const ti = Math.floor(pos);
      if (ti !== this.barTi) {
        if (ti === this.barTi + 1) this.barBack();
        this.barTi = ti;
        this.barV.fill(0);
        this.barVc.fill(0);
      }
      const q = Math.min(BAR_Q - 1, Math.floor((pos - ti) * BAR_Q));
      this.barV[q] += sa?.treble ?? 0;
      this.barVc[q]++;
    }
    {
      const d = ((((this.barM + this.barJr - this.barOff) % 4) + 4) % 4);
      if (d) this.barOff += d;
    }
  }

  /** Virveln: diskantens anslag i slagets början mot resten, på slagets plats. */
  private barBack(): void {
    const V = this.barV;
    const C = this.barVc;
    const e = this.barTe;
    let m = 0;
    let a = 0;
    let b = 0;
    for (let q = 0; q < BAR_Q; q++) {
      if (!(C[q] > 0)) return;
      m += V[q] / C[q];
    }
    m /= BAR_Q;
    if (e > 0) {
      for (let q = 0; q < BAR_Q; q++) {
        const v = V[q] / C[q];
        const z = Math.log((v > 0.3 * e ? v : 0.3 * e) / e);
        if (q < BAR_BEAT_Q) {
          a += z;
        } else {
          b += z;
        }
      }
      this.barX[(((this.barTi - this.barJr) % 4) + 4) % 4] += a / BAR_BEAT_Q - b / (BAR_Q - BAR_BEAT_Q);
    }
    this.barTe = e > 0 ? e + 0.05 * (m - e) : m;
  }

  /** Slaget barIdx är färdigmätt: bokför det och välj ettan. */
  private barCommit(tb: number, per: number): void {
    if (this.barPI === this.barPI) {
      const j = this.barJ + (this.barIdx - this.barPI) - (tb - this.barPT) / per;
      this.barJ = j - 4 * Math.floor(j / 4);
    }
    this.barPT = tb;
    this.barPI = this.barIdx;
    const jr = this.barJr = Math.floor(this.barJ + 0.5);
    const K = this.barK;
    const L = this.barL;
    const R = this.barR;
    const slot = (((this.barIdx - jr) % 4) + 4) % 4;
    for (let i = 0; i < 4; i++) {
      K[i] *= BAR_DECAY;
      L[i] *= BAR_DECAY;
      R[i] *= BAR_DECAY;
      this.barX[i] *= BAR_DECAY;
    }
    K[slot] += this.bK;
    L[slot] += this.bL;
    {
      const e = this.bE;
      const pm = this.bE1 > this.bE2 ? this.bE1 : this.bE2;
      if (this.bEm > 0 && e > pm) R[slot] += Math.min(BAR_R_MAX, (e - pm) / this.bEm);
      this.bE2 = this.bE1;
      this.bE1 = e;
      this.bEm += (e - this.bEm) / 16;
    }
    if (this.barN < 1000) this.barN++;
    if (this.barN < BAR_MIN) return;
    const sK = K[0] + K[1] + K[2] + K[3];
    const sL = L[0] + L[1] + L[2] + L[3];
    const sR = R[0] + R[1] + R[2] + R[3];
    const X = this.barX;
    const sX = Math.abs(X[0]) + Math.abs(X[1]) + Math.abs(X[2]) + Math.abs(X[3]);
    if (!(sK > 0)) return;
    let bi = 0;
    let best = -1e9;
    let second = -1e9;
    for (let i = 0; i < 4; i++) {
      const v = K[i] / sK + (sR > 0 ? R[i] / sR : 0) + (sL > 0 ? BAR_W_BASS * L[i] / sL : 0)
        + (sX > 0 ? BAR_W_BEAT * (X[(i + 1) & 3] + X[(i + 3) & 3] - X[i] - X[(i + 2) & 3]) / sX : 0);
      if (v > best) {
        second = best;
        best = v;
        bi = i;
      } else if (v > second) {
        second = v;
      }
    }
    if (bi !== this.barM && best - second >= BAR_MARGIN) {
      this.barM = bi;
      this.barShifts++;
    }
  }
}
