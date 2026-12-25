/** KLOCKAN, DEL 1: TEMPOT. Tempogrammet över 80-160 bpm, vittnena som väljer mellan syskontempon, och anslagen som alla delar läser.
 *  Varför talen är som de är: docs/analysator/analyserClockTempo.md */
import type { Frame } from "./analyser.js";
import { stabilise } from "./analyserFack.js";

export const ONSET_BINS = 48, ONSET_RING = 1024;   // fack per slag i en vikning, platser i ringen (två hopp per plats)
export const PH_B = 6, RISE_HOPS = 6;   // band i ringen, och hur många hopp en stigning mäts över

// TEMPOGRAMMET
const TG_K = 139, TG_STEP = Math.pow(2, 1 / TG_K);   // en oktav i 139 steg från 80 bpm
const TG_PER_HOP = 1;   // steg som räknas per hopp
const TG_WIN_MS = 5000, TG_FULL_N = 900, TG_A = 0.21;   // långsamma minnet: fönster, fullt fönster (värden), insteg per varv
const TG_FWIN_MS = 3500, TG_FFULL_N = 630, TG_FA = 0.4;   // snabba minnet
const TG_LA = 0.04, TG_SONG_A = 1 / 160;   // låtens minne: insteg per varv, och när låtgränsen är säker
const TG_MIN_N = 300, TG_HALF = ONSET_BINS >> 1;
const TG_HOLD = 1.35;   // så mycket starkare ska en utmanare vara
const TG_SW_STEPS = 6, TG_SW_N = 2;   // tempobyte: så många steg bort, så många varv i rad
const TG_SIB = [Math.round(Math.log2(4 / 3) * 139), Math.round(Math.log2(3 / 2) * 139)];   // syskonen 4:3 och 3:2 i rutnätets steg
const TG_SNAP = 0.03;   // andel som räknas som samma tempo
// HÅLLNINGEN efter säker låsning
const TG_NOISE = 0.6, TG_NB = 2, TG_SW_P = 1, TG_SW_G = 2, TG_HL_A = 0.5, TG_LOCK_N = 8, TG_KNOWN = 0.5;
const TG_Q_SIM = 0.5, TG_Q_LEAD = 1;   // vad en utmanare måste visa: upprepat mönster, eller ett helt golvs ledning
const TG_BRK_DB = 24, TG_BRK_MAX_MS = 30000;   // break: basen så långt under låten håller tempot, högst så länge
// OKTAVKANTEN vid 80/160 bpm
const TG_EDGE = 1.03, TG_OCT_UP = 0.85, TG_OCT_DN = 0.4, TG_OCT_A = 0.1, TG_OCT_LO = 79.6, TG_OCT_LO_N = 8;
// TOPPRÖSTEN: syskontempot med spetsigast vikning, i början av låten
const HV_R = [4 / 3, 3 / 4, 3 / 2, 2 / 3, 5 / 4, 4 / 5], HV_K = 1.25, HV_N = 5, HV_AGE = 30;
// SJÄLVLIKHETEN: upprepar sig mönstret 2 och 4 slag bort?
const PW_RING = 4096, PW_WIN_MS = 10000, PW_MIN = 0.5, PW_Q = [4 / 3, 3 / 4, 3 / 2, 2 / 3];

/** ANSLAGEN: basens och diskantens stigning och sex bands stigning, vartannat hopp, de senaste sekunderna.
 *  Tempot och fasen läser härifrån. */
export class OnsetRing {
  constructor() { stabilise(this); }
  // tid, bas (dB), diskant
  readonly onT = new Float64Array(ONSET_RING);
  readonly onV = new Float32Array(ONSET_RING);
  readonly hiV = new Float32Array(ONSET_RING);
  readonly phV = new Float32Array(ONSET_RING * PH_B);   // bandens stigning
  // nästa plats, antal fyllda
  onPos = 0;
  onN = 0;
  private onHalf = false;
  private onPrev = 0;
  private hiPrev = 0;
  private readonly phA = new Float64Array(RISE_HOPS * PH_B);
  private readonly phP = new Float64Array(PH_B);
  private readonly riseDb = new Float64Array(RISE_HOPS);
  private risePos = 0;

  /** Senast skrivna plats. */
  get last(): number { return this.onPos === 0 ? ONSET_RING - 1 : this.onPos - 1; }

  /** Ett hopp in. Sant när en ny plats är skriven (vartannat hopp, det starkaste av de två). */
  push(frame: Frame, now: number): boolean {
    const sa = frame.specAbs;
    const db = 20 * Math.log10((sa?.sub ?? 0) + (sa?.kick ?? 0) + 1e-7);
    const H = this.phA;
    const P = this.phP;
    const o = this.risePos * PH_B;
    const w = this.onPos * PH_B;
    const V = this.phV;
    for (let k = 0; k < PH_B; k++) {
      const x = k === 0 ? sa?.sub ?? 0
        : k === 1 ? sa?.kick ?? 0
        : k === 2 ? sa?.bass ?? 0
        : k === 3 ? sa?.lowMid ?? 0
        : k === 4 ? sa?.mid ?? 0
        : (sa?.highMid ?? 0) + (sa?.treble ?? 0);
      const r = x - H[o + k];
      const u = r > 0 ? r : 0;
      H[o + k] = x;
      if (this.onHalf) V[w + k] = u > P[k] ? u : P[k];
      P[k] = u;
    }
    const old = this.riseDb[this.risePos];
    this.riseDb[this.risePos] = db;
    this.risePos = (this.risePos + 1) % RISE_HOPS;
    const ok = old !== 0 && db > old ? db - old : 0;
    const hi = (frame.onset?.highMid ?? 0) + (frame.onset?.treble ?? 0);
    const full = this.onHalf;
    if (full) {
      this.onT[this.onPos] = now;
      this.onV[this.onPos] = ok > this.onPrev ? ok : this.onPrev;
      this.hiV[this.onPos] = hi > this.hiPrev ? hi : this.hiPrev;
      this.onPos = (this.onPos + 1) % ONSET_RING;
      if (this.onN < ONSET_RING) this.onN++;
    }
    this.onPrev = ok;
    this.hiPrev = hi;
    this.onHalf = !this.onHalf;
    return full;
  }
}

/** TEMPOT: tempoBpm är svaret (0 = inget än), tgClear hur tydligt det är. */
export class TempoSearch {
  constructor(private readonly ring: OnsetRing) { stabilise(this); }
  tempoBpm = 0;
  tgClear = 1;   // 0..1: hur långt under vinnaren näst bästa tempot ligger
  // räknare och mått för bänken
  tgSwitches = 0;
  hvSwitches = 0;
  pwVetos = 0;
  pwFixes = 0;
  octR = 0;
  sure = false;   // låtgränsen är säker (Sonos)
  first = true;   // låten har ännu inte låst en gång
  // vikningens arbetsytor
  private readonly fullS = new Float64Array(ONSET_BINS);
  private readonly fullN = new Float64Array(ONSET_BINS);
  private readonly tgH = new Float64Array(ONSET_BINS);
  // steget som räknas nu, värden i fönstret, halvslagets andel av toppen
  private tgK = 0;
  private tgN = 0;
  private tgHalfR = 0;
  // långsamma och snabba minnet
  private readonly tgAcc = new Float64Array(TG_K).fill(-1);
  private readonly tgAccF = new Float64Array(TG_K).fill(-1);
  // låtens minne, dess varv, varv i rad för ett byte
  private readonly tgAccL = new Float64Array(TG_K).fill(-1);
  private tgLN = 0;
  private tgSw = 0;
  // hållningen: varvets poäng, grannarnas högsta, sorterad kopia, bevissumman, hållet steg, dess styrka, varv mot låsning, stegets kandidat
  private readonly tgF = new Float64Array(TG_K);
  private readonly tgW = new Float64Array(TG_K);
  private readonly tgQ = new Float64Array(TG_K);
  private readonly tgD = new Float64Array(TG_K);
  private tgR = -1;
  private tgHl = 0;
  private tgLk = 0;
  private tgLkK = -1;
  // senaste break, får hålla, hållet sedan
  private brkAt = -1e12;
  private brkArm = false;
  private brkFrom = 0;
  // topprösten
  private hvRun = 0;
  private hvAge = 0;
  private hvVoted = false;
  private hvKeep = 0;
  private hvEver = false;
  private hvT0 = 0;
  private hvBest = 0;
  // oktavkanten
  private octN = 0;
  private octHi = false;
  private octLoN = 0;
  // självlikhetens egen, längre ring
  private readonly pwE = new Float32Array(PW_RING);
  private readonly pwH = new Float32Array(PW_RING);
  private readonly pwT = new Float64Array(PW_RING);
  private pwPos = 0;
  private pwN = 0;
  private pwWn = 0;
  private pwDt = 0;
  private pwCand = 0;
  private pwRun = 0;
  private pwQuietAt = 0;

  /** Ringens nya plats in i självlikheten. */
  witness(now: number): void {
    const r = this.ring;
    const i = r.last;
    this.pwT[this.pwPos] = now;
    this.pwE[this.pwPos] = r.onV[i];
    this.pwH[this.pwPos] = r.hiV[i];
    this.pwPos = (this.pwPos + 1) & (PW_RING - 1);
    if (this.pwN < PW_RING) this.pwN++;
  }

  /** Läget före hoppets sökning: är låtgränsen säker, och ligger basen i ett break. */
  situation(sure: boolean, bodyUnderDb: number, now: number): void {
    this.sure = sure;
    if (bodyUnderDb >= TG_BRK_DB) this.brkAt = now;
  }

  /** Breaket är slut: basen har varit tillbaka ett helt fönster. */
  breakOver(now: number): boolean { return now - this.brkAt >= TG_WIN_MS; }

  /** Anslagen vikta på ett tempo: hur spetsig toppen är, bas gånger diskant. */
  private tgScore(bpm: number, now: number, win = TG_WIN_MS): number {
    const S = this.fullS;
    const N = this.fullN;
    const Hs = this.tgH;
    const { onT: oT, onV: oV, hiV: oH, onN, onPos } = this.ring;
    S.fill(0);
    N.fill(0);
    Hs.fill(0);
    let lo = 0;
    let hi = onN;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (now - oT[(onPos - 1 - m + 2 * ONSET_RING) % ONSET_RING] > win) {
        hi = m;
      } else {
        lo = m + 1;
      }
    }
    const n = lo;
    if (n < TG_MIN_N) {
      this.tgN = n;
      return 0;
    }
    const jo = (onPos - n + 2 * ONSET_RING) % ONSET_RING;
    let j = jo;
    const dt = (oT[(onPos + ONSET_RING - 1) % ONSET_RING] - oT[jo]) / (n - 1);
    const step = (dt * bpm / 60000) * ONSET_BINS;
    let tot = 0;
    let totH = 0;
    let ph = 0;
    for (let i = 0; i < n; i++) {
      const b = ph | 0;
      const v = oV[j];
      const h = oH[j];
      S[b] += v;
      Hs[b] += h;
      N[b]++;
      tot += v;
      totH += h;
      ph += step;
      if (ph >= ONSET_BINS) ph -= ONSET_BINS;
      j = j === ONSET_RING - 1 ? 0 : j + 1;
    }
    this.tgN = n;
    if (tot <= 0 || totH <= 0) return 0;
    let mx = 0;
    let mb = 0;
    let hx = 0;
    let hb = 0;
    for (let b = 0; b < ONSET_BINS; b++) {
      if (!N[b]) continue;
      const v = S[b] / N[b];
      const h = Hs[b] / N[b];
      if (v > mx) {
        mx = v;
        mb = b;
      }
      if (h > hx) {
        hx = h;
        hb = b;
      }
    }
    const q = (mb + TG_HALF) % ONSET_BINS;
    const qh = (hb + TG_HALF) % ONSET_BINS;
    this.tgHalfR = mx > 0 && N[q] ? S[q] / N[q] / mx : 0;
    const fb = (mx + (N[q] ? S[q] / N[q] : 0)) / 2 / (tot / n);
    const fh = (hx + (N[qh] ? Hs[qh] / N[qh] : 0)) / 2 / (totH / n);
    return fb * fh;
  }

  /** Hoppets sökning: ett steg i tempogrammet, och efter varje helt varv valet av tempo. */
  tgStep(now: number): void {
    const acc = this.tgAcc;
    for (let r = 0; r < TG_PER_HOP; r++) {
      const k = this.tgK;
      const bk0 = 80 * Math.pow(TG_STEP, k);
      const accF = this.tgAccF;
      const sf = this.tgScore(bk0, now, TG_FWIN_MS);
      this.tgF[k] = sf;
      if (sf > 0) accF[k] = accF[k] < 0 || this.tgN < TG_FFULL_N ? sf : accF[k] + TG_FA * (sf - accF[k]);
      const s = this.tgScore(bk0, now);
      if (s > 0) acc[k] = acc[k] < 0 || this.tgN < TG_FULL_N ? s : acc[k] + TG_A * (s - acc[k]);
      if (s > 0) {
        const L = this.tgAccL;
        L[k] = L[k] < 0 ? s : L[k] + (
          this.tgLN * TG_LA < 1 ? 1 / (this.tgLN + 1)
            : this.sure ? Math.max(1 / (this.tgLN + 1), TG_SONG_A)
            : TG_LA
        ) * (s - L[k]);
        if (k === TG_K - 1) this.tgLN++;
      }
      if (++this.tgK < TG_K) continue;
      this.tgK = 0;
      if (now - this.brkAt >= TG_WIN_MS) {
        this.brkArm = true;
        this.brkFrom = 0;
      } else if (this.brkArm && this.tempoBpm > 0) {
        if (this.brkFrom === 0) this.brkFrom = now;
        if (now - this.brkFrom < TG_BRK_MAX_MS) return;
        this.brkArm = false;
      }
      const F = this.tgF;
      const W = this.tgW;
      const Q = this.tgQ;
      const D = this.tgD;
      let any = false;
      let nc = 0;
      for (let i = 0; i < TG_K; i++) {
        Q[i] = F[i] > 0 ? Math.log(F[i]) : 0;
        if (F[i] > 0) any = true;
      }
      if (any) {
        for (let i = 0; i < TG_K; i++) {
          let v = Q[i];
          for (let d = 1; d <= TG_NB; d++) {
            const a = Q[(i + d) % TG_K];
            const b = Q[(i + TG_K - d) % TG_K];
            if (a > v) v = a;
            if (b > v) v = b;
          }
          W[i] = v;
        }
        Q.sort();
        nc = Q[TG_K >> 1] + TG_NOISE;
      }
      const song = this.sure && this.tgLN * TG_LA >= 1;
      if (song) {
        this.tgR = -1;
        this.tgLk = 0;
        this.tgLkK = -1;
        this.tgSw = 0;
        this.first = false;
      }
      if (this.tgR >= 0 && any) {
        const r0 = this.tgR;
        const e = Math.max(0, W[r0] - nc);
        let nk = r0;
        let mx = 0;
        this.tgHl += TG_HL_A * (e - this.tgHl);
        D[r0] += e;
        mx = D[r0];
        const fl = -(TG_SW_P + TG_SW_G * this.tgHl);
        for (let i = 0; i < TG_K; i++) {
          if (i === r0) continue;
          const d = Math.max(D[i], fl) + W[i] - nc;
          D[i] = d;
          if (d > mx) {
            mx = d;
            nk = i;
          }
        }
        for (let i = 0; i < TG_K; i++) D[i] -= mx;
        const d0 = Math.abs(nk - r0);
        if (Math.min(d0, TG_K - d0) > 2 && (-D[r0] >= TG_Q_LEAD || this.pwReal(nk, now))) {
          for (let i = 0; i < TG_K; i++) {
            if (F[i] > 0) {
              acc[i] = F[i];
              accF[i] = F[i];
            }
          }
          this.tgR = -1;
          this.tgLk = 0;
          this.tgLkK = -1;
          this.tgSw = 0;
          this.tgSwitches++;
        } else if (Math.min(d0, TG_K - d0) <= 2) {
          this.tgR = nk;
        }
      }
      if (this.tgR >= 0) {
        const r = this.tgR;
        const L = this.tgAccL;
        let fk = -1;
        let fv = 0;
        for (let i = 0; i < TG_K; i++) {
          if (accF[i] > fv) {
            fv = accF[i];
            fk = i;
          }
        }
        const d0 = fk < 0 ? 0 : Math.abs(fk - r);
        const dd = Math.min(d0, TG_K - d0);
        const fc = Math.max(accF[r], accF[(r + 1) % TG_K], accF[(r + TG_K - 1) % TG_K]);
        if (fk >= 0 && dd > TG_SW_STEPS && fv >= fc * TG_HOLD) {
          if (++this.tgSw >= TG_SW_N) {
            let lf = 0;
            let lr = 0;
            for (let d = -2; d <= 2; d++) {
              const a = L[(fk + d + TG_K) % TG_K];
              const b = L[(r + d + TG_K) % TG_K];
              if (a > lf) lf = a;
              if (b > lr) lr = b;
            }
            if (lf < TG_KNOWN * lr && this.pwReal(fk, now)) {
              acc.set(accF);
              this.tgSwitches++;
              this.tgR = -1;
              this.tgLk = 0;
              this.tgLkK = -1;
            }
            this.tgSw = 0;
          }
        } else {
          this.tgSw = 0;
        }
      }
      const held = this.tgR >= 0;
      const A = song ? this.tgAccL : acc;
      if (held || song) {
        /* minnena rörs inte */
      } else if (this.tgN < TG_FULL_N) {
        acc.set(accF);
      } else if (this.tempoBpm > 0) {
        let fk = -1;
        let fv = 0;
        for (let i = 0; i < TG_K; i++) {
          if (accF[i] > fv) {
            fv = accF[i];
            fk = i;
          }
        }
        const kc0 = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
        const d0 = fk < 0 ? 0 : ((fk - kc0) % TG_K + TG_K) % TG_K;
        const dd = Math.min(d0, TG_K - d0);
        const fc = Math.max(accF[kc0], accF[(kc0 + 1) % TG_K], accF[(kc0 + TG_K - 1) % TG_K]);
        if (fk >= 0 && dd > TG_SW_STEPS && fv >= fc * TG_HOLD) {
          if (++this.tgSw >= TG_SW_N) {
            acc.set(accF);
            this.tgSw = 0;
            this.tgSwitches++;
          }
        } else {
          this.tgSw = 0;
        }
      }
      let bk = -1;
      let bv = 0;
      if (held) {
        bk = this.tgR;
        bv = acc[bk];
        for (let d = -2, c0 = bk; d <= 2; d++) {
          const j = (c0 + d + TG_K) % TG_K;
          if (acc[j] > bv) {
            bv = acc[j];
            bk = j;
          }
        }
        if (!(bv > 0)) bk = -1;
      } else {
        for (let i = 0; i < TG_K; i++) {
          if (A[i] > bv) {
            bv = A[i];
            bk = i;
          }
        }
      }
      if (bk < 0) {
        this.tempoBpm = 0;
        return;
      }
      {
        let sv = 0;
        for (let i = 0; i < TG_K; i++) {
          const v = A[i];
          const dd = Math.abs(i - bk);
          const d = dd < TG_K - dd ? dd : TG_K - dd;
          if (d > 2 && v > sv && v >= A[(i + 1) % TG_K] && v >= A[(i + TG_K - 1) % TG_K]) sv = v;
        }
        this.tgClear = Math.max(0, Math.min(1, 3 * (1 - sv / bv)));
      }
      if (!held && !song && this.tempoBpm > 0) {
        const kc = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
        const cv = Math.max(acc[kc], acc[(kc + 1) % TG_K], acc[(kc + TG_K - 1) % TG_K]);
        const d = ((bk - kc) % TG_K + TG_K) % TG_K;
        const sib = TG_SIB.some((q) => Math.abs(d - q) <= 2 || Math.abs(d - (TG_K - q)) <= 2);
        if (sib && cv > 0 && bv < cv * TG_HOLD) {
          this.tgLk = 0;
          this.tempoBpm = this.pwJudge(this.tempoBpm, now);
          return;
        }
      }
      if (!held && !song) {
        const dl = Math.abs(bk - this.tgLkK);
        const same = this.tgLkK >= 0 && Math.min(dl, TG_K - dl) <= 2;
        const e = any ? W[bk] - nc : 0;
        this.tgLk = same && e > 0 && this.tgN >= TG_FULL_N ? this.tgLk + 1 : 0;
        this.tgLkK = bk;
        if (this.tgLk >= TG_LOCK_N) {
          this.tgR = bk;
          this.tgLk = 0;
          D.fill(0);
          this.tgHl = e;
          this.first = false;
        }
      }
      const a = A[(bk + TG_K - 1) % TG_K];
      const c = A[(bk + 1) % TG_K];
      const den = a - 2 * bv + c;
      const off = a >= 0 && c >= 0 && den < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / den)) : 0;
      let t = 80 * Math.pow(TG_STEP, bk + off);
      if (!(t < 80 * TG_EDGE || t > 160 / TG_EDGE)) this.octLoN = 0;
      if (t < 80 * TG_EDGE || t > 160 / TG_EDGE) {
        const lo = t < 120 ? t : t / 2;
        this.tgScore(lo, now);
        this.octLoN = lo < TG_OCT_LO ? this.octLoN + 1 : 0;
        this.octR = this.octN++ === 0 ? this.tgHalfR : this.octR + TG_OCT_A * (this.tgHalfR - this.octR);
        if (this.octN === 1) {
          this.octHi = this.octR >= TG_OCT_UP;
        } else if (this.octHi ? this.octR < TG_OCT_DN : this.octR >= TG_OCT_UP) {
          this.octHi = !this.octHi;
        }
        t = this.octHi || this.octLoN >= TG_OCT_LO_N ? 2 * lo : lo;
      }
      {
        const r0 = this.tempoBpm;
        const pc = Math.min(159.9, Math.max(80, this.peakVote(t, now)));
        const pj = this.pwJudge(pc, now);
        this.tempoBpm = pj;
        if (pj !== pc && this.first) this.tgLk = 0;
        if (pj !== pc && pj !== r0 && this.tgR >= 0) {
          this.tgR = ((Math.round(Math.log(pj / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
          this.tgD.fill(0);
        }
      }
      return;
    }
  }

  /** Topprösten: byter till ett syskontempo vars vikning är tydligt spetsigare, bara tidigt i låten. */
  private peakVote(t0: number, now: number): number {
    const open = this.hvAge++ < HV_AGE;
    if (!open) {
      if (this.hvAge === HV_AGE + 1) this.hvKeep = this.hvEver ? this.tempoBpm : 0;
      const k = this.hvKeep;
      if (k > 0 && Math.abs(t0 / k - 1) >= 0.02) {
        let sib = false;
        for (let i = 0; i < HV_R.length; i++) {
          let c = t0 * HV_R[i];
          while (c >= 160) c /= 2;
          while (c < 80) c *= 2;
          if (Math.abs(c / k - 1) < 0.02) sib = true;
        }
        if (sib && this.peakScore(k, now) * HV_K >= this.peakScore(t0, now)) return k;
        this.hvKeep = 0;
      }
      if (!this.hvVoted) return t0;
    }
    const p0 = this.peakScore(t0, now);
    if (!(p0 > 0)) {
      this.hvRun = 0;
      this.hvVoted = false;
      return t0;
    }
    const cur = this.tempoBpm;
    let best = t0;
    let bs = p0 * HV_K;
    for (let i = 0; i < HV_R.length; i++) {
      let c = t0 * HV_R[i];
      while (c >= 160) c /= 2;
      while (c < 80) c *= 2;
      const v = this.peakScore(c, now) * (this.hvEver && cur > 0 && Math.abs(c / cur - 1) < 0.02 ? HV_K : 1);
      if (v > bs) {
        bs = v;
        best = c;
      }
    }
    if (best === t0) {
      this.hvRun = 0;
      this.hvVoted = false;
      return t0;
    }
    if (this.hvEver && cur > 0 && Math.abs(best / cur - 1) < 0.02) {
      this.hvRun = 0;
      return best;
    }
    if (this.hvRun > 0 && (Math.abs(t0 / this.hvT0 - 1) >= 0.02 || Math.abs(best / this.hvBest - 1) >= 0.02)) this.hvRun = 0;
    this.hvT0 = t0;
    this.hvBest = best;
    if (open && ++this.hvRun >= HV_N) {
      this.hvRun = 0;
      this.hvSwitches++;
      this.hvVoted = true;
      this.hvEver = true;
      return best;
    }
    if (!open) this.hvVoted = false;
    return t0;
  }

  /** Toppröstens poäng: toppen mot medel, bas gånger diskant. */
  private peakScore(bpm: number, now: number): number {
    const S = this.fullS;
    const N = this.fullN;
    const Hs = this.tgH;
    const { onT: oT, onV: oV, hiV: oH, onN, onPos } = this.ring;
    S.fill(0);
    N.fill(0);
    Hs.fill(0);
    let lo = 0;
    let hi = onN;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (now - oT[(onPos - 1 - m + 2 * ONSET_RING) % ONSET_RING] > TG_WIN_MS) {
        hi = m;
      } else {
        lo = m + 1;
      }
    }
    const n = lo;
    if (n < TG_MIN_N) return 0;
    const jo = (onPos - n + 2 * ONSET_RING) % ONSET_RING;
    const dt = (oT[(onPos + ONSET_RING - 1) % ONSET_RING] - oT[jo]) / (n - 1);
    const step = (dt * bpm / 60000) * ONSET_BINS;
    let j = jo;
    let ph = 0;
    let tot = 0;
    let totH = 0;
    for (let i = 0; i < n; i++) {
      const b = ph | 0;
      const v = oV[j];
      const h = oH[j];
      S[b] += v;
      Hs[b] += h;
      N[b]++;
      tot += v;
      totH += h;
      ph += step;
      if (ph >= ONSET_BINS) ph -= ONSET_BINS;
      j = j === ONSET_RING - 1 ? 0 : j + 1;
    }
    if (tot <= 0 || totH <= 0) return 0;
    let mx = 0;
    let hx = 0;
    for (let b = 0; b < ONSET_BINS; b++) {
      if (!N[b]) continue;
      const v = S[b] / N[b];
      const h = Hs[b] / N[b];
      if (v > mx) mx = v;
      if (h > hx) hx = h;
    }
    return (mx / (tot / n)) * (hx / (totH / n));
  }

  /** Är a ett syskon till b? */
  private pwSib(a: number, b: number): boolean {
    for (let i = 0; i < PW_Q.length; i++) {
      let c = b * PW_Q[i];
      while (c >= 160) c /= 2;
      while (c < 80) c *= 2;
      if (Math.abs(a / c - 1) <= TG_SNAP) return true;
    }
    return false;
  }

  /** Seriens likhet med sig själv lag värden bort, över fönstret pwWn. */
  private pwCorr(x: Float32Array, lag: number): number {
    const n = this.pwWn;
    const m = n - lag;
    if (m < 200) return 0;
    const M = PW_RING - 1;
    const j0 = this.pwPos - n + 2 * PW_RING;
    let sa = 0;
    let sb = 0;
    let saa = 0;
    let sbb = 0;
    let sab = 0;
    for (let i = 0; i < m; i++) {
      const a = x[(j0 + i) & M];
      const b = x[(j0 + i + lag) & M];
      sa += a;
      sb += b;
      saa += a * a;
      sbb += b * b;
      sab += a * b;
    }
    const va = saa - sa * sa / m;
    const vb = sbb - sb * sb / m;
    return va > 0 && vb > 0 ? (sab - sa * sb / m) / Math.sqrt(va * vb) : 0;
  }

  /** Långsamma minnets poäng kring ett tempo. */
  private pwAt(bpm: number): number {
    const acc = this.tgAcc;
    const k = ((Math.round(Math.log(bpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
    let v = 0;
    for (let i = -2; i <= 2; i++) {
      const x = acc[(k + i + TG_K) % TG_K];
      if (x > v) v = x;
    }
    return v;
  }

  /** Mönstrets självlikhet 2 och 4 slag bort, bas och diskant. */
  private pwSim(bpm: number): number {
    const l2 = Math.round(120000 / bpm / this.pwDt);
    const l4 = Math.round(240000 / bpm / this.pwDt);
    return this.pwCorr(this.pwE, l2) + this.pwCorr(this.pwE, l4) + this.pwCorr(this.pwH, l2) + this.pwCorr(this.pwH, l4);
  }

  /** Självlikheten som domare mellan syskontempon: stoppar ett byte eller rättar ett fel. */
  private pwJudge(cand: number, now: number): number {
    const reg = this.tempoBpm;
    const fc = this.first;
    if (!(reg > 0)) {
      this.pwQuietAt = now + PW_WIN_MS;
      this.pwRun = 0;
      if (!fc) return cand;
    }
    const moved = reg > 0 && Math.abs(cand / reg - 1) > TG_SNAP;
    const sib = moved && this.pwSib(cand, reg);
    if (moved && !sib) {
      this.pwQuietAt = now + PW_WIN_MS;
      this.pwRun = 0;
      if (!fc) return cand;
    }
    if (!fc && now < this.pwQuietAt) return cand;
    const M = PW_RING - 1;
    let lo = 0;
    let hi = this.pwN;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (now - this.pwT[(this.pwPos - 1 - m + 2 * PW_RING) & M] > PW_WIN_MS) {
        hi = m;
      } else {
        lo = m + 1;
      }
    }
    if (lo < 1000) return cand;
    this.pwWn = lo;
    this.pwDt = (this.pwT[(this.pwPos - 1 + PW_RING) & M] - this.pwT[(this.pwPos - lo + 2 * PW_RING) & M]) / (lo - 1);
    if (!(this.pwDt > 0)) return cand;
    if (fc) {
      const sC = this.pwSim(cand);
      let bs = 0;
      let bb = 0;
      for (let i = 0; i < PW_Q.length; i++) {
        let c = cand * PW_Q[i];
        while (c >= 160) c /= 2;
        while (c < 80) c *= 2;
        const v = this.pwSim(c);
        if (v > bs) {
          bs = v;
          bb = c;
        }
      }
      if (!(bs >= PW_MIN && bs > (sC > 0 ? sC * TG_HOLD : 0))) return cand;
      this.pwWn = lo >> 1;
      return this.pwSim(bb) >= PW_MIN ? bb : cand;
    }
    const sR = this.pwSim(reg);
    if (sib) {
      const sC = this.pwSim(cand);
      if (sR >= PW_MIN && sR > (sC > 0 ? sC * TG_HOLD : 0)) {
        this.pwWn = lo >> 1;
        const sN = this.pwSim(reg);
        if (sN >= PW_MIN) {
          this.pwVetos++;
          this.pwRun = 0;
          return reg;
        }
      }
      this.pwRun = 0;
      return cand;
    }
    let bs = 0;
    let bb = 0;
    for (let i = 0; i < PW_Q.length; i++) {
      let c = cand * PW_Q[i];
      while (c >= 160) c /= 2;
      while (c < 80) c *= 2;
      const v = this.pwSim(c);
      if (v > bs) {
        bs = v;
        bb = c;
      }
    }
    if (bs >= PW_MIN && bs > (sR > 0 ? sR * TG_HOLD : 0) && this.pwAt(bb) * TG_HOLD >= this.pwAt(cand)) {
      if (this.pwRun > 0 && Math.abs(bb / this.pwCand - 1) <= TG_SNAP) {
        this.pwRun++;
      } else {
        this.pwCand = bb;
        this.pwRun = 1;
      }
      if (this.pwRun >= HV_N) {
        this.pwRun = 0;
        this.pwFixes++;
        return bb;
      }
    } else {
      this.pwRun = 0;
    }
    return cand;
  }

  /** Upprepar sig mönstret på steget k i fönstrets senare halva? */
  private pwReal(k: number, now: number): boolean {
    const M = PW_RING - 1;
    let lo = 0;
    let hi = this.pwN;
    while (lo < hi) {
      const m = (lo + hi) >> 1;
      if (now - this.pwT[(this.pwPos - 1 - m + 2 * PW_RING) & M] > PW_WIN_MS) {
        hi = m;
      } else {
        lo = m + 1;
      }
    }
    if (lo < 1000) return true;
    this.pwDt = (this.pwT[(this.pwPos - 1 + PW_RING) & M] - this.pwT[(this.pwPos - lo + 2 * PW_RING) & M]) / (lo - 1);
    if (!(this.pwDt > 0)) return true;
    this.pwWn = lo >> 1;
    return this.pwSim(80 * Math.pow(TG_STEP, k)) >= TG_Q_SIM;
  }

  /** Ny låt. Mjukt (soft): minnena och självlikheten får vara kvar. */
  tgReset(soft = false): void {
    if (!soft) {
      this.pwN = 0;
      this.tgAcc.fill(-1);
      this.tgAccF.fill(-1);
    }
    this.pwRun = 0;
    this.tgSw = 0;
    this.tgR = -1;
    this.brkArm = false;
    this.brkFrom = 0;
    this.tgLk = 0;
    this.tgLkK = -1;
    this.tgHl = 0;
    this.tgAccL.fill(-1);
    this.tgLN = 0;
    this.tgK = 0;
    this.tempoBpm = 0;
    this.octN = 0;
    this.hvRun = 0;
    this.hvAge = 0;
    this.hvVoted = false;
    this.hvKeep = 0;
    this.hvEver = false;
    this.first = true;
  }

  /** Var låtgränsen bara ett break i samma låt? quietAt = när låten senast var tyst. */
  sameSong(now: number, quietAt: number): boolean {
    // inte i ett hållet break, eller låten tystnade
    if (this.sure || this.brkAt !== now || !this.brkArm || !(this.tempoBpm > 0) || quietAt >= (this.brkFrom || now)) return false;
    const F = this.tgAccF;
    const kc = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
    let fk = kc;
    let fv = 0;
    for (let i = 0; i < TG_K; i++) {
      if (F[i] > fv) {
        fv = F[i];
        fk = i;
      }
    }
    const d0 = Math.abs(fk - kc);
    // breakets rytm säger inte emot det hållna tempot
    return Math.min(d0, TG_K - d0) <= TG_SW_STEPS
      || fv < Math.max(F[kc], F[(kc + 1) % TG_K], F[(kc + TG_K - 1) % TG_K]) * TG_HOLD;
  }
}
