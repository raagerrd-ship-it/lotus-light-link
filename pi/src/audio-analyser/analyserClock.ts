/** KLOCKAN: takten i låten, ett ankare och ett tempo som förutsäger nästa slag. Fyra delar, i den ordning de körs:
 *    analyserClockTempo.ts  TEMPOT   hur fort
 *    analyserClockPhase.ts  FASEN    var slaget ligger
 *    analyserClockBar.ts    ETTAN    vilket slag som är etta
 *    analyserClockTrust.ts  TILLITEN om ljuset kan lita på det
 *  Den här filen kör delarna, hanterar låtgräns och tystnad och lämnar ut takten. Anteckningar: docs/analysator/analyserClock.md */
import type { Frame } from "./analyser.js";
import { BarCount } from "./analyserClockBar.js";
import { PhaseLock } from "./analyserClockPhase.js";
import { OnsetRing, TempoSearch } from "./analyserClockTempo.js";
import { BeatTrust } from "./analyserClockTrust.js";
import { stabilise } from "./analyserFack.js";
export { MIN_BEAT_CONFIDENCE, SYNC_ERR_FRAC, TRUST_TAU_MS, trustStep, setClockLog } from "./analyserClockTrust.js";

/** Ett rutnät: ett slags tid (ms) och tempot. */
export interface Beat { anchorMs: number; bpm: number; confidence?: number }
/** Klockans utfall: rutnätet (null = ingen takt) och kickarnas fasfel i delar av ett slag. */
export interface ClockCfg { beat?: Beat | null; beatErr?: number }
/** Det klockan läser och skriver hos analysatorn. */
export interface ClockHost { setClockGrid?(g: ClockCfg["beat"]): void; trackBoundaries?: number; quietMs?: number; boundSure?: boolean; bodyUnderDb?: number; setClock?(bpm: number, conf: number): void }

export const GRID_EARLY_MS = 20;   // rutnätet ut ligger så långt före vikningens topp: på anslagets början
const TG_GRID_EXTRA_MS = 5;   // och så mycket till
const KICK_PHASE_MS = 45;   // rutnätet till kicken och basen ligger så långt efter toppen
const BND_QUIET_BEATS = 1;   // så många tysta slag = låten tog slut
const QUIET_STOP_MS = 10000;   // efter så lång tystnad släpps klockan

/** Ramens fas och ettans plats ur rutnätet. */
export function publishPhase(f: { beatPhaseMs: number; beatPhaseConf: number; barShift: number }, b: ClockCfg["beat"], barKnown: boolean,
  ref: { anchorMs: number; bpm: number } | null | undefined, now: number, offsetMs: number): void {
  if (!b || !(b.bpm > 40)) { f.beatPhaseMs = 0; f.beatPhaseConf = 0; f.barShift = -1; return; }
  const per = 60000 / b.bpm, j = Math.floor((now - b.anchorMs) / per);
  f.beatPhaseMs = b.anchorMs - offsetMs; f.beatPhaseConf = 1 / Math.max(0.05, 1 - (b.confidence ?? 0));
  if (!barKnown) { f.barShift = -1; return; }
  const r = ref && ref.bpm > 40 && Math.abs(ref.bpm / b.bpm - 1) < 0.04 ? ref : b;
  const ir = Math.round((b.anchorMs + j * per - r.anchorMs) / (60000 / r.bpm));
  f.barShift = (((((j % 4) + 4) % 4) - ir) % 4 + 4) % 4;
}

export class BeatFeed {
  constructor() { stabilise(this); }
  readonly ring = new OnsetRing();
  readonly tempo = new TempoSearch(this.ring);
  readonly phase = new PhaseLock(this.ring, this.tempo);
  readonly bar = new BarCount();
  readonly trust = new BeatTrust(this.tempo);
  private innerAnchor = 0; private innerBpm = 0; private innerValid = false;   // klockans eget rutnät; det som lämnas ut är förskjutet
  private readonly anaGrid = { anchorMs: 0, bpm: 0, confidence: 0 };   // rutnätet till kicken och basen
  private boundSeen = 0; private quietAt = -1e12; private pend = false;   // sedd låtgräns, senaste tystnad, gräns som väntar på besked (break eller ny låt)

  barKnown(): boolean { return this.bar.barKnown(); }
  /** Inställningarna analysatorn byggs med: rutnätet kommer alltid från klockan. */
  static analyserCfg<T extends object>(cfg: T): T { return { ...cfg, beat: null }; }

  /** Ny låt. Klockan går vidare, men det som hör till förra låten glöms. */
  private relock(soft: boolean, now: number): void { this.phase.relock(now); this.tempo.reset(soft); this.bar.barReset(); this.trust.relock(); }

  /** Ett hopp: låtgränsen, klockan, och utfallet till ramen och analysatorn. */
  update(frame: Frame, cfg: ClockCfg, an: ClockHost, now = Date.now()): void {
    const { tempo } = this, quietMs = an.quietMs ?? 0;
    tempo.situation(!!an.boundSure, an.bodyUnderDb ?? 0, now);
    const nb = an.trackBoundaries ?? 0;
    const q = quietMs >= BND_QUIET_BEATS * 60000 / (this.innerBpm > 80 ? this.innerBpm : 80); if (q) this.quietAt = now;
    if (nb !== this.boundSeen) { this.boundSeen = nb; this.pend = tempo.sameSong(now, this.quietAt); if (!this.pend) this.relock(!tempo.boundarySure && !(quietMs > 0), now); }
    else if (this.pend && (q || tempo.breakOver(now))) { this.pend = false; if (q) this.relock(false, now); }   // tystnar låten i breaket var gränsen sann
    if (cfg.beat && this.innerValid) { cfg.beat.anchorMs = this.innerAnchor; cfg.beat.bpm = this.innerBpm; }
    this.updateInner(frame, cfg, now, quietMs);
    const b = cfg.beat;
    if (b) {
      this.innerAnchor = b.anchorMs; this.innerBpm = b.bpm; this.innerValid = true;
      const g = this.anaGrid; g.anchorMs = b.anchorMs + KICK_PHASE_MS; g.bpm = b.bpm; g.confidence = b.confidence ?? 0;
      an.setClockGrid?.(this.trust.gridWeakSince === 0 ? g : null);
      b.anchorMs += this.bar.barOff * (60000 / b.bpm) - GRID_EARLY_MS - TG_GRID_EXTRA_MS;
    } else { this.innerValid = false; an.setClockGrid?.(null); }
    frame.bpm = b ? b.bpm : 0; frame.bpmConfidence = b ? (b.confidence ?? 0) : 0;
    an.setClock?.(frame.bpm, frame.bpmConfidence);
    frame.beatTrust = this.trust.smooth(frame.bpmConfidence, cfg.beatErr ?? 0, now);
  }

  /** Delarna i ordning på klockans eget rutnät. */
  private updateInner(frame: Frame, cfg: ClockCfg, now: number, quietMs: number): void {
    const { ring, tempo, phase, bar, trust } = this, pllConf = trust.leak(cfg, now);
    if (quietMs > QUIET_STOP_MS) {
      if (cfg.beat || ring.count > 0) { bar.barReset(); cfg.beat = null; cfg.beatErr = 0; ring.count = 0; phase.stop(); trust.stop(); tempo.reset(); }
      return;
    }
    trust.kick(frame, cfg, now);
    if (ring.push(frame, now)) { tempo.witness(now); if (cfg.beat && cfg.beat.bpm > 0) phase.remember(now, cfg.beat); }
    tempo.searchStep(now);
    if (!cfg.beat && tempo.tempoBpm > 0) { cfg.beat = { anchorMs: frame.kickAnchorMs || now, bpm: tempo.tempoBpm, confidence: 0 }; phase.fresh(now); }
    phase.onsetStep(cfg, now);
    if (cfg.beat) { bar.barStep(frame, cfg.beat, now); cfg.beat.confidence = trust.confidence(cfg.beat, pllConf, now); }
  }
}
