/**
 * DIRIGENT (ritningen 2026-11-29): läser analysatorns långsamma information och väljer en effekt ur LISTAN som systemet ger den.
 * Dirigenten vet ingenting om effekterna: varje effekt i listan bär sin egen regel för när den passar (passar(info)), och listan
 * står i prioritetsordning - första effekten som passar väljs; passar ingen väljs den sista (reserven). Ägaren: "dirigent och
 * effekt borde vara samma i båda också. Bara vilka effekter skall ju skilja". Filen är generell (inga lotus- eller DMX-detaljer).
 *
 * Övergången mellan effekterna (glidningen, så sista pulsen klingar ut i stället för att klippas) är effektdelens, inte dirigentens.
 */
import type { DirigentBlock } from './motor.js';

/** En effekt så som dirigenten ser den: ett namn och regeln för när den passar. */
export interface EffektVal<I> {
  namn: string;
  passar(info: I): boolean;
}

/** Dirigentens val: effektens namn och plats i listan. */
export interface DirigentVal {
  effekt: string;
  index: number;
}

export class Dirigent<I> implements DirigentBlock<I, DirigentVal> {
  readonly val: DirigentVal;
  constructor(readonly effekter: ReadonlyArray<EffektVal<I>>) {
    if (!effekter.length) throw new Error('dirigenten behöver minst en effekt');
    this.val = { effekt: effekter[effekter.length - 1].namn, index: effekter.length - 1 };
  }
  valj(info: I): DirigentVal {
    const L = this.effekter;
    let i = 0;
    while (i < L.length - 1 && !L[i].passar(info)) i++;
    this.val.index = i; this.val.effekt = L[i].namn;
    return this.val;
  }
}
