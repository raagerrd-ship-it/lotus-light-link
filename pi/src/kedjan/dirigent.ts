/**
 * DIRIGENT (ritningen 2026-11-29): läser analysatorns långsamma information och väljer en effekt ur LISTAN som systemet ger den.
 * Dirigenten vet ingenting om effekterna. Den kör med NYCKLAR (ägarens nyckelmodell 11-22, samma tänk som DMX-dirigentens knippor):
 * varje effekt i listan har en nyckelknippa, och effekten låses upp när ALLA nycklar i knippan hålls. En nyckel är ett villkor på
 * informationen och en hålltid (hur länge nyckeln får inneha upplåsningen efter att villkoret släppt, 0 = bara medan det gäller).
 * Listan står i företrädesordning: första upplåsta effekten väljs. Effekten med TOM knippa är reserven (fallback) och gäller när
 * ingen annan är upplåst. Ägaren: "dirigent och effekt borde vara samma i båda också. Bara vilka effekter skall ju skilja" och
 * (lotus 11-29) "att andning är fallback, nivå låses upp". Filen är generell (inga lotus- eller DMX-detaljer).
 *
 * Övergången mellan effekterna (glidningen, så sista pulsen klingar ut i stället för att klippas) är effektdelens, inte dirigentens.
 */
import type { DirigentBlock } from './motor.js';

/** En nyckel: villkoret och hålltiden (ms). */
export interface Nyckel<I> {
  namn: string;
  villkor(info: I): boolean;
  hallMs?: number;
}

/** En effekt så som dirigenten ser den: namnet och nyckelknippan som låser upp den (tom = reserven). */
export interface EffektVal<I> {
  namn: string;
  knippa: ReadonlyArray<Nyckel<I>>;
}

/** Dirigentens val: effektens namn, plats i listan, och vilka nycklar som hölls (för loggen: vilken nyckel saknades). */
export interface DirigentVal {
  effekt: string;
  index: number;
  nycklar: Record<string, boolean>;
}

export class Dirigent<I> implements DirigentBlock<I, DirigentVal> {
  readonly val: DirigentVal;
  private readonly reserv: number;
  private readonly alla: Nyckel<I>[] = [];
  private readonly sist = new Map<Nyckel<I>, number>();   // nyckel -> senaste tid villkoret gällde
  /** nu(info): tiden i ms som hålltiderna räknas i. */
  constructor(readonly effekter: ReadonlyArray<EffektVal<I>>, private readonly nu: (info: I) => number) {
    if (!effekter.length) throw new Error('dirigenten behöver minst en effekt');
    let r = effekter.findIndex((e) => e.knippa.length === 0); if (r < 0) r = effekter.length - 1;
    this.reserv = r;
    for (const e of effekter) for (const n of e.knippa) if (!this.alla.includes(n)) this.alla.push(n);
    const ny: Record<string, boolean> = {}; for (const n of this.alla) ny[n.namn] = false;
    this.val = { effekt: effekter[r].namn, index: r, nycklar: ny };
  }
  valj(info: I): DirigentVal {
    const t = this.nu(info), v = this.val;
    for (let k = 0; k < this.alla.length; k++) {
      const n = this.alla[k];
      if (n.villkor(info)) this.sist.set(n, t);
      const s = this.sist.get(n);
      v.nycklar[n.namn] = s !== undefined && t - s <= (n.hallMs ?? 0);
    }
    let i = this.reserv;
    for (let e = 0; e < this.effekter.length; e++) {
      const kn = this.effekter[e].knippa;
      if (!kn.length) continue;
      let ok = true; for (let k = 0; k < kn.length && ok; k++) ok = v.nycklar[kn[k].namn];
      if (ok) { i = e; break; }
    }
    v.index = i; v.effekt = this.effekter[i].namn;
    return v;
  }
}
