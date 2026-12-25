/** KLOCKAN, DEL 4: TILLITEN. Stämmer kickarna mot rutnätet, är tempot tydligt, och hur länge får rutnätet rulla vidare utan bevis.
 *  Varför talen är som de är: docs/analysator/analyserClockTrust.md */
import type { Frame } from "./analyser.js";
import type { Beat, ClockCfg } from "./analyserClock.js";
import { JUMP_FRAC as JUMP } from "./analyserClockPhase.js";
import type { TempoSearch } from "./analyserClockTempo.js";
import { stabilise } from "./analyserFack.js";

const JUMP_FRAC = JUMP;   // egen kopia, som i fasdelen: V8 viker inte in importerade konstanter
export const MIN_BEAT_CONFIDENCE = 0.20;   // under detta finns ingen takt för ljuset
export const SYNC_ERR_FRAC = 0.2, TRUST_TAU_MS = 81;   // fasfel (delar av slaget) som börjar kosta tillit, och utjämningen
const GRID_ON_CONF = 0.35, GRID_COAST_MS = 4000;   // kickarna bär rutnätet från så hög träff; annars rullar det så länge på konfidensens golv
const TRUST_REPEAT_BEATS = 2, TRUST_REPEAT_TOL = 0.06;   // en kick räknas också om en kick kom två slag tidigare (så nära, delar av slaget)
const TRUST_UP = 0.12, TRUST_LEAK_MS = 4000;   // insteg per kick, och läckan när kicken är tyst
const BREAK_HOLD_MS = 20000, BREAK_RESTORE_MS = BREAK_HOLD_MS;   // tilliten från före ett break kommer tillbaka om kicken gör det inom denna tid
const STILL_MS = 5000, STILL_CLEAR = 0.6, STILL_TEMPO = 0.02;   // stilla rutnät: så länge ger minst den tydligheten; så mycket får tempot röra sig

let isLogOn: () => boolean = () => false;
/** Systemets loggbrytare. */
export function setClockLog(f: () => boolean): void { isLogOn = f; }

/** Tilliten till takten, 0..1 och utjämnad, ur konfidensen och fasfelet. */
export function trustStep(prev: number, conf: number, beatErr: number, dtMs: number): number {
  let raw = (conf - MIN_BEAT_CONFIDENCE) / 0.37; raw = raw > 0 ? (raw > 1 ? 1 : raw) : 0;
  const se = beatErr < 0 ? -beatErr : beatErr;
  if (se > SYNC_ERR_FRAC) { const m = 1 - (se - SYNC_ERR_FRAC) / SYNC_ERR_FRAC; raw *= m > 0 ? m : 0; }
  return dtMs > 0 ? prev + (raw - prev) * (1 - Math.exp(-dtMs / TRUST_TAU_MS)) : prev;
}

export class BeatTrust {
  constructor(private readonly tempo: TempoSearch) { stabilise(this); }
  onBeatRate = 0;   // andel kickar nära slaget
  repeatRate = 0;   // andel kickar nära slaget eller två slag efter en tidigare kick
  pllKicks = 0;   // kickar som andelarna vilar på (högst 40)
  gridWeakSince = 0;   // när kickarna slutade bära rutnätet, 0 = de bär
  private gridCoasting = false; private lastPllKickMs = 0; private lastTrustLog = 0;
  private readonly kickRing = new Float64Array(64); private kickRingPos = 0; private kickRingN = 0; private kickRingLast = 0;   // kickarnas tider
  private goodOn = 0; private goodRep = 0; private goodAt = 0;   // andelarna före ett break
  private stillAt = 0; private stillRef = 0; private stillA = 0; private stillB = 0;   // stilla sedan, tempot då, förra hoppets ankare och tempo (0 = inget rutnät)
  private trustSm = 0; private trustAt = 0;   // den utjämnade tilliten

  /** Låtgränsen: det som sparats från förra låten glöms. */
  relock(): void { this.goodRep = 0; this.goodOn = 0; this.stillB = 0; }
  /** Tystnad: rutnätet är borta. */
  stop(): void { this.stillB = 0; }

  /** Läckan när kicken är tyst. Ger kickarnas stöd för rutnätet, före hoppets egen kick. */
  leak(cfg: ClockCfg, now: number): number {
    if (cfg.beat && this.lastPllKickMs) {
      const quiet = now - this.lastPllKickMs;
      if (quiet > 1500) {
        this.onBeatRate *= Math.max(0, 1 - (quiet - 1500) / TRUST_LEAK_MS);
        this.repeatRate *= Math.max(0, 1 - (quiet - 1500) / TRUST_LEAK_MS);
        if (quiet > 8000) this.pllKicks = 0;
      }
    }
    if (now - this.lastTrustLog > 4000) { this.lastTrustLog = now; if (isLogOn()) console.log(`[tillit] mönster ${this.repeatRate.toFixed(2)} · fasträff ${this.onBeatRate.toFixed(2)} · bpm ${cfg.beat ? cfg.beat.bpm.toFixed(1) : 0}`); }
    return this.pllKicks >= 12 ? this.onBeatRate : 0;
  }

  /** Hoppets kick mot rutnätet: andelarna, fasfelet, och återstarten efter ett break. */
  kick(frame: Frame, cfg: ClockCfg, now: number): void {
    const beat0 = cfg.beat;
    if (frame.kickAtMs > 0 && beat0) {
      const beatMs = 60000 / beat0.bpm;
      const ph = ((((frame.kickAtMs - beat0.anchorMs) % beatMs) + beatMs) % beatMs) / beatMs;
      const err = ph < 0.5 ? ph : ph - 1;
      const onBeat = Math.abs(err) < 0.25;
      if (BREAK_RESTORE_MS > 0) {
        const quiet = this.lastPllKickMs ? now - this.lastPllKickMs : 0;
        if (quiet > 1500 && onBeat && this.goodRep > 0 && now - this.goodAt < BREAK_RESTORE_MS + 1500) {
          beat0.anchorMs += err * beatMs;
          this.onBeatRate = Math.max(this.onBeatRate, this.goodOn); this.repeatRate = Math.max(this.repeatRate, this.goodRep);
          if (this.pllKicks < 12) this.pllKicks = 12;
        }
      }
      if (onBeat) cfg.beatErr = (cfg.beatErr ?? 0) * 0.85 + err * 0.15;
      { const x = onBeat ? 1 : 0; this.onBeatRate += (x - this.onBeatRate) * (x > this.onBeatRate ? TRUST_UP : 0.12); }
      { const x = onBeat || this.kickRepeats(frame.kickAtMs, TRUST_REPEAT_BEATS * beatMs, TRUST_REPEAT_TOL * beatMs) ? 1 : 0; this.repeatRate += (x - this.repeatRate) * (x > this.repeatRate ? TRUST_UP : 0.12); }
      this.lastPllKickMs = now;
      if (this.pllKicks < 40) this.pllKicks++;
      if (BREAK_RESTORE_MS > 0 && this.pllKicks >= 12) { this.goodOn = this.onBeatRate; this.goodRep = this.repeatRate; this.goodAt = this.lastPllKickMs; }
    }
    if (frame.kickAtMs > 0 && frame.kickAtMs !== this.kickRingLast) { this.kickRingLast = frame.kickAtMs; this.kickRing[this.kickRingPos] = frame.kickAtMs; this.kickRingPos = (this.kickRingPos + 1) & 63; if (this.kickRingN < 64) this.kickRingN++; }
  }

  /** Kom en tidigare kick för lag ms sedan? */
  private kickRepeats(t: number, lag: number, tol: number): boolean {
    const want = t - lag;
    for (let i = 0; i < this.kickRingN; i++) {
      const k = this.kickRing[(this.kickRingPos - 1 - i + 64) & 63];
      if (k < want - tol) return false;
      if (Math.abs(k - want) < tol) return true;
    }
    return false;
  }

  /** Tempots tydlighet, minst STILL_CLEAR när rutnätet legat stilla i STILL_MS. */
  private stillClear(b: Beat, now: number): number {
    let e = this.stillB > 0 ? (now - b.anchorMs) * b.bpm / 60000 - (now - this.stillA) * this.stillB / 60000 : 0; e -= Math.round(e);
    if (!(this.stillB > 0) || e >= JUMP_FRAC || e <= -JUMP_FRAC || Math.abs(b.bpm / this.stillRef - 1) > STILL_TEMPO) { this.stillAt = now; this.stillRef = b.bpm; }
    this.stillA = b.anchorMs; this.stillB = b.bpm;
    return now - this.stillAt >= STILL_MS && this.tempo.clarity < STILL_CLEAR ? STILL_CLEAR : this.tempo.clarity;
  }

  /** Konfidensen: kickarnas upprepning gånger tempots tydlighet, med golv medan rutnätet rullar vidare. */
  confidence(beat: Beat, pllConf: number, now: number): number {
    if (pllConf >= GRID_ON_CONF) { this.gridWeakSince = 0; this.gridCoasting = false; }
    else if (pllConf < MIN_BEAT_CONFIDENCE) {
      if (this.gridWeakSince === 0) { this.gridWeakSince = now; this.gridCoasting = true; }
      else if (now - this.gridWeakSince >= GRID_COAST_MS) { this.gridCoasting = false; this.gridWeakSince = now; }
    }
    const live = this.repeatRate * this.stillClear(beat, now);
    return this.gridCoasting ? Math.max(live, MIN_BEAT_CONFIDENCE) : live;
  }

  /** Tilliten till dirigenterna, utjämnad i hoppets tid. */
  smooth(conf: number, beatErr: number, now: number): number {
    const dt = this.trustAt > 0 ? now - this.trustAt : 0; this.trustAt = now;
    return this.trustSm = trustStep(this.trustSm, conf, beatErr, dt > 250 ? 250 : dt);
  }
}
