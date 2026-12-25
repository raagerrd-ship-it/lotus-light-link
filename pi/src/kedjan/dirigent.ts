/**
 * DIRIGENT (ritningen 2026-11-29): läser analysatorns långsamma information och väljer en effekt ur LISTAN som systemet ger den.
 * Dirigenten vet ingenting om effekterna. Den kör med NYCKLAR (ägarens nyckelmodell 11-22, samma tänk som DMX-dirigentens knippor):
 * varje post i listan har en nyckelknippa, och posten låses upp när ALLA nycklar i knippan hålls. En nyckel är ett villkor på
 * informationen och en hålltid (hur länge nyckeln får inneha upplåsningen efter att villkoret släppt, 0 = bara medan det gäller).
 * Listan står i företrädesordning: första upplåsta posten väljs. Posten med TOM knippa är reserven (fallback) och gäller när
 * ingen annan är upplåst. Ägaren: "dirigent och effekt borde vara samma i båda också. Bara vilka effekter skall ju skilja" och
 * (lotus 11-29) "att andning är fallback, nivå låses upp" (effekterna hette så då; i dag är hjärtslag reserven och tv låses upp). Filen är generell (inga lotus- eller DMX-detaljer).
 *
 * SAMMA FIL I BÅDA REPONA (ritningen steg 14, 2026-11-30): lotus-light-link pi/src/kedjan/ och dmx-control pi-dmx/engine/src/kedjan/,
 * md5 i KEDJAN_SHARED.md5, deployspärren kedjan_shared.py. Tre tillägg för ladan, som lotus inte använder (lotus väljer som förut):
 *   (a) LÄGET: villkoren får se dirigentens läge (valet förra ticken, och när effekten senast byttes).
 *   (b) VÄNTNYCKEL (vantaMs): väntan börjar när resten av en knippa med nyckeln hålls; nyckeln öppnar när villkoret gäller eller när
 *       väntan varat längre än vantaMs (ladan: SLAG, bytet väntar in ettan högst ett par slag).
 *   (c) TVÅ STEG: knippan väljer SKÄLET (postens namn), sedan väljer systemets egen lista effekten (valjEffekt). Utan valjEffekt är
 *       skälet effekten (lotus).
 *
 * Övergången mellan effekterna (glidningen, så sista pulsen klingar ut i stället för att klippas) är effektdelens, inte dirigentens.
 */
import type { DirigentBlock } from './motor.js';

/** Dirigentens läge som villkoren får se (a): valet förra ticken och när effekten senast byttes (nu-tiden, ms). */
export interface DirigentLage {
  readonly effekt: string;
  readonly skal: string;
  readonly index: number;
  readonly byttMs: number;
}

/** En nyckel: villkoret och hålltiden (ms). vantaMs = väntnyckel (b), se filhuvudet. */
export interface Nyckel<I> {
  namn: string;
  villkor(info: I, lage: DirigentLage): boolean;
  hallMs?: number;
  vantaMs?(info: I): number;
}

/** En post så som dirigenten ser den: namnet (skälet, i lotus effekten) och nyckelknippan som låser upp den (tom = reserven). */
export interface EffektVal<I> {
  namn: string;
  knippa: ReadonlyArray<Nyckel<I>>;
}

/** Dirigentens val: effekten, skälet (postens namn) och dess plats i listan, när effekten byttes, och vilka nycklar som hölls
 *  (för loggen: vilken nyckel saknades). */
export interface DirigentVal extends DirigentLage {
  effekt: string;
  skal: string;
  index: number;
  byttMs: number;
  nycklar: Record<string, boolean>;
}

export class Dirigent<I> implements DirigentBlock<I, DirigentVal> {
  readonly val: DirigentVal;
  private readonly reserv: number;
  private readonly alla: Nyckel<I>[] = [];
  private readonly sist: Float64Array;   // nyckel (plats i alla) -> senaste tid villkoret gällde (NaN = aldrig)
  private readonly vant: number[] = [];   // väntnycklarnas platser i alla
  private readonly vantAt: Float64Array;   // när väntan började (-1 = ingen knippa väntar)
  /** nu(info): tiden i ms som hålltiderna räknas i. valjEffekt (c): systemets val av effekt för skälet; utan = skälet är effekten. */
  constructor(readonly effekter: ReadonlyArray<EffektVal<I>>, private readonly nu: (info: I) => number,
    private readonly valjEffekt?: (val: DirigentVal, info: I) => string) {
    if (!effekter.length) throw new Error('dirigenten behöver minst en effekt');
    let r = effekter.findIndex((e) => e.knippa.length === 0); if (r < 0) r = effekter.length - 1;
    this.reserv = r;
    for (const e of effekter) for (const n of e.knippa) if (!this.alla.includes(n)) this.alla.push(n);
    this.sist = new Float64Array(this.alla.length).fill(NaN);
    for (let k = 0; k < this.alla.length; k++) if (this.alla[k].vantaMs) this.vant.push(k);
    this.vantAt = new Float64Array(this.vant.length).fill(-1);
    const ny: Record<string, boolean> = {}; for (const n of this.alla) ny[n.namn] = false;
    this.val = { effekt: effekter[r].namn, skal: effekter[r].namn, index: r, byttMs: -Infinity, nycklar: ny };
  }
  valj(info: I): DirigentVal {
    const t = this.nu(info), v = this.val;
    for (let k = 0; k < this.alla.length; k++) {
      const n = this.alla[k];
      if (n.vantaMs) continue;   // väntnycklarna sist, när resten är känd
      if (n.villkor(info, v)) this.sist[k] = t;
      v.nycklar[n.namn] = t - this.sist[k] <= (n.hallMs ?? 0);
    }
    for (let w = 0; w < this.vant.length; w++) {
      const n = this.alla[this.vant[w]];
      let rest = false;   // resten av en knippa med väntnyckeln hålls
      for (let e = 0; e < this.effekter.length && !rest; e++) {
        const kn = this.effekter[e].knippa;
        if (!kn.includes(n)) continue;
        rest = true; for (let k = 0; k < kn.length && rest; k++) if (!kn[k].vantaMs && !v.nycklar[kn[k].namn]) rest = false;   // andra väntnycklar väntar samtidigt
      }
      if (!rest) this.vantAt[w] = -1; else if (this.vantAt[w] < 0) this.vantAt[w] = t;
      v.nycklar[n.namn] = n.villkor(info, v) || (this.vantAt[w] >= 0 && t - this.vantAt[w] > n.vantaMs!(info));
    }
    let i = this.reserv;
    for (let e = 0; e < this.effekter.length; e++) {
      const kn = this.effekter[e].knippa;
      if (!kn.length) continue;
      let ok = true; for (let k = 0; k < kn.length && ok; k++) ok = v.nycklar[kn[k].namn];
      if (ok) { i = e; break; }
    }
    v.index = i;
    v.skal = this.effekter[i].namn;
    const eff = this.valjEffekt ? this.valjEffekt(v, info) : v.skal;
    if (eff !== v.effekt) { v.effekt = eff; v.byttMs = t; }
    return v;
  }
}
