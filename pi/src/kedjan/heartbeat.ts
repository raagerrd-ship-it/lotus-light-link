/**
 * HEARTBEAT (ritningen 2026-11-29): ligger EFTER effekten - ägaren: "Hjärtslaget ligger efter effekten, och effekten får stänga
 * av den". Ljuset får gå upp direkt men faller högst med en tidskonstant (fallets tid, ms). Fallets tid är en INSTÄLLNING som
 * systemet ger (lotus: ur tempot och dirigentens vikt, se effekt.ts heartbeatFallMs); koden här är densamma för alla.
 *
 * "Nej"-vägen: effektens heartbeat-andel pa (1 = på, 0 = av) skalar tidskonstanten; vid 0 går ljuset orört förbi. Heartbeat följer
 * ljuset även då, så den kan ta över utan hopp när en effekt med heartbeat på tar vid. Filen är generell (inga lotus/DMX-detaljer):
 * ljuset är vilket objekt som helst med en nivå `form` (0..1).
 */
import type { HeartbeatBlock } from './motor.js';

export class Heartbeat<I, V, L extends { form: number }> implements HeartbeatBlock<I, V, L> {
  /** Fallets tidskonstant denna tick (ms, 0 = av). */
  fallMs = 0;
  /** Nivån ut denna tick. */
  form = 0;
  private _fall = 0;
  /** fallTid: fallets tid (ms) ur inställningen; tickMs: tickens längd (ms). */
  constructor(private readonly fallTid: (ljus: L, info: I, val: V) => number, private readonly tickMs: (info: I) => number) {}
  steg(ljus: L, pa: number, info: I, val: V): L {
    this.fallMs = this.fallTid(ljus, info, val) * pa;
    let e = ljus.form;
    const _ms = this.fallMs;
    if (_ms > 0) { const _g = this._fall * Math.exp(-this.tickMs(info) / _ms); if (e < _g) e = _g; }
    this._fall = e;
    ljus.form = e; this.form = e;
    return ljus;
  }
}
