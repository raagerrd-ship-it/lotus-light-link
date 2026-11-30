/**
 * HEARTBEAT (ritningen 2026-11-29, ägaren 11-30: "så effekten skall köra fullt, sen heartbeat på output, så vi får med när låten
 * går upp och ner i energi"). Ligger EFTER effekten: effekten lämnar sitt fulla ljus (`form`) och låtens energi just nu (`energi`),
 * och heartbeat lägger energin på ljuset. Energin får gå upp direkt men faller högst med en tidskonstant (fallets tid, ms), som
 * systemet ger som inställning; koden här är densamma för alla.
 *
 * "Nej"-vägen: effektens heartbeat-andel pa (1 = på, 0 = av). Vid 0 går effektens fulla ljus orört förbi; mellan 0 och 1 blandas.
 * Energin följs även då, så heartbeat kan ta över utan hopp. Filen är generell (inga lotus/DMX-detaljer).
 */
import type { HeartbeatBlock } from './motor.js';

export class Heartbeat<I, V, L extends { form: number; energi: number }> implements HeartbeatBlock<I, V, L> {
  /** Fallets tidskonstant denna tick (ms, 0 = av). */
  fallMs = 0;
  /** Energin efter fallet denna tick. */
  energi = 0;
  /** Nivån ut denna tick. */
  form = 0;
  /** fallTid: fallets tid (ms) ur inställningen; tickMs: tickens längd (ms). */
  constructor(private readonly fallTid: (ljus: L, info: I, val: V) => number, private readonly tickMs: (info: I) => number) {}
  steg(ljus: L, pa: number, info: I, val: V): L {
    this.fallMs = this.fallTid(ljus, info, val);
    let e = ljus.energi;
    const _ms = this.fallMs;
    if (_ms > 0) { const _g = this.energi * Math.exp(-this.tickMs(info) / _ms); if (e < _g) e = _g; }
    this.energi = e;
    const f = ljus.form * (1 - pa + pa * e);
    ljus.form = f; this.form = f;
    return ljus;
  }
}
