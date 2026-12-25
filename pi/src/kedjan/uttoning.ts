/**
 * UTTONINGEN (delad lotus + DMX, 2026-12-25): håll och fall för en nivå, samma regel i båda systemen. Upp direkt, en nådd nivå hålls
 * hallMs, sedan faller den med anroparens faktor per tick. Färgen, hålltiden per färgkanal och lampans kurva (DMX) och den jämna
 * kurvan (lotus) är systemets egna och ligger i respektive heartbeat.ts.
 */
export class Uttoning {
  /** När nivån senast nåddes, per lampa (ms i anroparens tid). */
  private readonly toppAt: Float64Array;
  private haller = false;

  /** niva = nivån per lampa. Anroparen väljer talens upplösning. */
  constructor(readonly niva: Float32Array | Float64Array) { this.toppAt = new Float64Array(niva.length); }

  /** Lampan börjar om från noll. */
  nolla(i: number): void {
    this.niva[i] = 0;
    this.toppAt[i] = 0;
  }

  /** Nivån lampan har kvar denna tick om inget nytt ljus kommer. k = fallets faktor för ticken. */
  fall(i: number, nu: number, hallMs: number, k: number): number {
    this.haller = nu - this.toppAt[i] < hallMs;
    return this.haller ? this.niva[i] : this.niva[i] * k;
  }

  /** Effekten vill ha minst så mycket som är kvar (vill >= fall): upp direkt. Anropas efter fall för samma lampa. */
  upp(i: number, nu: number, vill: number): void {
    if (vill > this.niva[i] + 0.005 || !this.haller) this.toppAt[i] = nu;
    this.niva[i] = vill;
  }
}
