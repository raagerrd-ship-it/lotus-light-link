/**
 * EFFEKTRAMEN (ritningen steg 14, 2026-12-01): övergången mellan dirigentens effekter, så att den gamla effekten klingar ut i stället
 * för att klippas. SAMMA FIL I BÅDA REPONA (lotus-light-link pi/src/kedjan/ och dmx-control pi-dmx/engine/src/kedjan/, md5 i
 * KEDJAN_SHARED.md5). Ägaren 12-01: "vi har en inställning lookFadeMs redan väl? Skulle vi inte kunna sätta den på något för lotus och
 * 0 för DMX?".
 *
 * Kurvan är lotus (effekt.ts 11-29): varje effekt som syns har en vikt som glider mot målet (1 för den valda, 0 för de andra),
 * w += (mål - w) × glid(tickMs, inMs), där inMs är intoningstiden för effekten som tonas IN (systemet ger den per tick; DMX cfg.lookFadeMs.
 * Lotus använder inte filen sedan 12-20: bytet mellan hjärtslag och tv är direkt). inMs <= 0 = direkt byte. SMÄLLEN AVBRYTER: en valfri signal per tick
 * (DMX drop/minidrop) ger direkt byte. Vikterna summerar till 1.
 *
 * Ramen vet ingenting om ljuset: BLANDNINGEN är systemets egen (lotus blandar två tal, DMX färg per lampa ur flera looks), som i
 * motor.ts. E = vad systemet kallar en effekt (namnet/looken).
 */

/** Glidningen per tick mot målet över ms (ms <= ticket eller ogiltigt = direkt). */
export const glid = (tickMs: number, ms: number): number => Math.min(1, tickMs / Math.max(tickMs, +ms || 0));

/** En effekt som syns och dess vikt (0..1). */
export interface RamPost<E> {
  readonly effekt: E;
  w: number;
}

export class EffektRam<E> {
  /** Effekterna som syns, med vikt. nu = den valda (en av posterna). */
  readonly poster: RamPost<E>[] = [];
  nu: RamPost<E> | null = null;
  /** start = effekten som syns från början (utan = den första valda syns direkt). slapp = en utgående effekt under den vikten
   *  släpps (och den valda får 1); 0 = ingen släpps (lotus: två effekter, vikterna lever vidare). */
  constructor(start?: E, private readonly slapp = 0) {
    if (start !== undefined) { this.nu = { effekt: start, w: 1 }; this.poster.push(this.nu); }
  }
  /** Ett tick: effekten som valts, tickets längd (ms), intoningstiden för den valda (ms) och smällen (sann = direkt byte). */
  steg(effekt: E, tickMs: number, inMs: number, small = false): RamPost<E>[] {
    const ps = this.poster;
    let p = this.nu;
    if (p === null || p.effekt !== effekt) {
      p = null;
      for (let i = 0; i < ps.length; i++) if (ps[i].effekt === effekt) { p = ps[i]; break; }
      if (p === null) { p = { effekt, w: ps.length ? 0 : 1 }; ps.push(p); }
      this.nu = p;
    }
    if (small || !(+inMs > 0)) {
      ps.length = 0; ps.push(p); p.w = 1;
      return ps;
    }
    const g = glid(tickMs, inMs);
    for (let i = 0; i < ps.length; i++) { const q = ps[i]; q.w += ((q === p ? 1 : 0) - q.w) * g; }
    if (this.slapp > 0) {
      for (let i = ps.length - 1; i >= 0; i--) if (ps[i] !== p && ps[i].w < this.slapp) ps.splice(i, 1);
      if (ps.length === 1) p.w = 1;
    }
    return ps;
  }
  /** Vikten för en effekt (0 om den inte syns). */
  vikt(effekt: E): number {
    const ps = this.poster;
    for (let i = 0; i < ps.length; i++) if (ps[i].effekt === effekt) return ps[i].w;
    return 0;
  }
}
