/**
 * GLÖD (lotus, 2026-12-01, ägaren: "se om du kan göra ny effekt i lotus. Med fria händer ... Sen att man manuellt aktiverar den" och
 * "effekten har ju även ljusstyrka och det är jag mer intresserad av. Få en profesionell känsla"). Ljusstyrkan körs som en
 * ljustekniker kör en ensam lampa till musik - fyra saker, alla i takt med analysatorns klocka:
 *   BETONING   slagen är inte lika: ettan slår fullt, trean medel, tvåan och fyran lätt (GLOD.vikt). Utan känd etta räknas takten
 *              från första slaget. Utan takt (energins kickar) är alla slag lika (GLOD.viktKick).
 *   GLÖDTRÅD   varje slag tänds snabbt (stigtiden H, toppen där den alltid legat) och faller i två steg: en kort gnista (GLOD.gnista
 *              av slaget, borta på en bråkdel av slaget) och en lång efterglöd som fallets form (mjukhetsvredet) styr. Så faller en
 *              halogenlampa: först fort, sedan länge. Toppen drar färgen en aning mot vitt (GLOD.vitt), som en het glödtråd.
 *   SVALL      genom takten växer ljuset sakta mot nästa etta (GLOD.svall), så ettan har något att landa i.
 *   ANDHÄMTNING före var fjärde takts etta sänks ljuset under sista halva slaget (GLOD.andas) - luften före ettan.
 * Hörs ingen puls syns inga slag: ljuset glöder stilla på vilonivån (GLOD.vila av taket) och följer bara taket.
 * Läser bara det effekten redan har (slagens start ur andningens eller nivåns envelope, slagets plats i takten, hörbarheten, taket).
 * Ingen egen klocka och ingen egen mätning av ljudet.
 */
export const GLOD = {
  vila: 0.42, vilaLugn: 0.55,          // ljuset mellan slagen, andel av taket (bryggkväll och hårdare / lugn kväll)
  vikt: [1.0, 0.45, 0.7, 0.45],        // slagets styrka efter plats i takten (ettan, tvåan, trean, fyran)
  viktKick: 0.7,                       // utan takt: varje kick
  viktLugn: 0.6,                       // lugn kväll: alla slag × detta
  gnista: 0.55, gnistFall: 7, gnistFallLugn: 3,   // gnistans andel av slaget och dess fall (exp per slag)
  svall: 0.22,                         // svallets topp (andel av utrymmet över vilonivån) precis före ettan; borta i lugn kväll
  andas: 0.35, andasLugn: 0.2,         // andhämtningens djup före var fjärde takts etta
  takterPerFras: 4,
  vitt: 0.12,                          // toppens dragning mot vitt
  inMs: 1200,                          // effekten tonar in och ut över den här tiden
};
const STIG_NORM = 1 - Math.exp(-2);

export class Glod {
  /** Slaget denna tick (0..1): betoningen × glödtrådskurvan, efter hörbarheten. */
  slag = 0;
  private _start = NaN; private _h0 = 0; private _h = 0; private _mal = 0; private _per = 469; private _H = 96;
  private _q = 0; private _egen = 0; private _takt = 0; private _kick = false;

  nollstall(): void { this._start = NaN; this._h0 = 0; this._h = 0; this._mal = 0; this._egen = 0; this._takt = 0; }

  /**
   * Ett tick. slagStart = starten (visningstid, ms) för slaget som gäller nu (ändras den är det ett nytt slag), q = slagets plats i
   * takten (0 = ettan .. 3; -1 = ettan okänd, -2 = kick utan takt), per/H = slagets längd och stigtid, t = visningstiden,
   * tak = taket vågen nått, hor = hörs pulsen (0..1), fall = efterglödens fall (vredet), lugn = 0..1. Ger ljuset (0..1).
   */
  steg(slagStart: number, q: number, per: number, H: number, t: number, tak: number, hor: number, fall: number, lugn: number, tyst: boolean): number {
    if (slagStart === slagStart && slagStart !== this._start) {
      this._start = slagStart; this._h0 = this._h; this._per = per; this._H = Math.max(1, H);
      this._kick = q === -2;
      if (q === -1) { q = this._egen; this._egen = (this._egen + 1) & 3; } else if (q >= 0) this._egen = (q + 1) & 3;
      this._q = q < 0 ? 0 : q;
      if (!this._kick && this._q === 0) this._takt = (this._takt + 1) % GLOD.takterPerFras;
      this._mal = (this._kick ? GLOD.viktKick : GLOD.vikt[this._q]) * (1 - (1 - GLOD.viktLugn) * lugn);
    }
    let h = this._h;
    const dt = this._start === this._start ? t - this._start : -1;
    if (dt >= 0) {
      if (dt < this._H) h = this._h0 + (this._mal - this._h0) * (1 - Math.exp(-2 * dt / this._H)) / STIG_NORM;
      else {
        const u = (dt - this._H) / Math.max(1, this._per - this._H);
        const gf = GLOD.gnistFall + (GLOD.gnistFallLugn - GLOD.gnistFall) * lugn;
        h = this._mal * (GLOD.gnista * Math.exp(-gf * u) + (1 - GLOD.gnista) * Math.exp(-fall * u));
      }
    }
    if (h < 0) h = 0; else if (h > 1) h = 1;
    this._h = h;
    const s = tyst ? 0 : h * hor;
    this.slag = s;
    const vila = GLOD.vila + (GLOD.vilaLugn - GLOD.vila) * lugn;
    let lyft = s, andas = 0;
    if (!this._kick && !tyst && hor > 0 && dt >= 0) {
      // SVALLET: platsen i takten 0..1 (ettan = 0), växer kvadratiskt mot nästa etta.
      const p = Math.min(1, (this._q + dt / this._per) / 4);
      lyft = s + (1 - s) * GLOD.svall * (1 - lugn) * p * p * hor;
      // ANDHÄMTNINGEN: sista halva slaget före frasens etta.
      if (this._q === 3 && this._takt === GLOD.takterPerFras - 1) {
        const x = Math.max(0, Math.min(1, (dt / this._per - 0.5) * 2));
        andas = (GLOD.andas + (GLOD.andasLugn - GLOD.andas) * lugn) * hor * 0.5 * (1 - Math.cos(Math.PI * x));
      }
    }
    return tak * (vila + (1 - vila) * lyft) * (1 - andas);
  }
}
