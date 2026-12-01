/**
 * HJÄRTSLAG (lotus, 2026-12-01, ägaren: "nu en som är mer som heartbeat, fast optimerad efter nya motorn"). Den gamla
 * heartbeat-känslan: ljuset slår till direkt med basen och klingar av. Byggd på nya motorn i tre delar:
 *   KLOCKAN    när takten är låst tänds slaget i förväg ur analysatorns klocka (samma start, stigtid och lead som andningen), så
 *              toppen landar PÅ slaget. Gamla heartbeat kunde bara reagera och kom alltid kedjans latens efter ljudet. Slagets
 *              höjd är de senaste slagens verkliga höjd (HJARTSLAG.minne), så klockans slag och ljudets slag möts på samma nivå.
 *              Toppen står kvar HJARTSLAG.hallMs, tills ljudets slag hunnit fram: annars blir det två bumpar per slag (mätt 12-01).
 *   LJUDET     basens energi ur analysatorn (frame.bassEnergy) lyfter ljuset direkt när den går över det som redan lyser: ett
 *              hårdare slag lyser starkare, och synkoper och fill utanför rutnätet syns. Utan takt är det här hela effekten.
 *              Energin ligger högt och vaggar mellan slagen (mätt 0,5-1,0), så den räknas mot sitt eget spann de senaste
 *              sekunderna (dal -> 0, topp -> 1, i kvadrat så att topparna står ut), och den får bara lyfta i ett ANSLAG: när
 *              den stigit minst HJARTSLAG.anslag på de senaste ~110 ms. En platå som vaggar blir då inte fladder.
 *   FALLET     exponentiellt med slagets längd som mått (tau = slaget / fallets form): mjukhetsvredet styr det, och det följer
 *              tempot. Fallet är en gräns nedåt, som heartbeat alltid varit: ljudet får hålla ljuset uppe, aldrig trycka ner det
 *              snabbare.
 * Små lyft (under HJARTSLAG.minLyft) släpps inte igenom, så bruset mellan slagen blir inte fladder. Tystnad = vilonivån.
 * HÖRS INGEN PULS SYNS INGEN (ägarens regel; 12-01 "är mycket fladder på lotus" på en ballad utan takt): ljudets lyft skalas med
 * hörbarheten, precis som klockans slag. Förut räknades energin upp mot sitt eget spann även när spannet bara var brus.
 * Effekten styr nivån själv (nej-vägen förbi motorns heartbeat-block, som lotus andra effekter). Ingen egen klocka och ingen egen
 * mätning av ljudet: bara analysatorns ram.
 */
export const HJARTSLAG = {
  vila: 0.30, vilaLugn: 0.36,   // ljuset mellan slagen, andel av taket (bryggkväll och hårdare / lugn kväll)
  minne: 0.3,                  // hur fort klockans slaghöjd följer de verkliga slagens höjd (per slag)
  startHojd: 0.7,              // klockans slaghöjd innan något slag är mätt
  minFall: 1.4,                // fallets form blir aldrig långsammare än så (lugn kväll ger 0,4: då syntes ingen puls, ägaren 12-01: "nästan ingen dynamik")
  minLyft: 0.05, minLyftLugn: 0.08,   // minsta lyft ur ljudet som släpps igenom (andel av pulsen; lugn kväll faller sakta och kräver mer)
  stigMs: 45,                  // ljudets lyft stiger över den här tiden (inget hopp på ett tick)
  hallMs: 70,                  // klockans slag står kvar på toppen så här länge, tills ljudets slag hunnit fram (kedjans latens)
  anslag: 0.10,                // så mycket måste basens energi ha stigit på ~110 ms för att få lyfta ljuset
  spannMs: 1500,               // dalen och toppen följer energin över den här tiden
  minSpann: 0.15,              // under det spannet finns inget slag att visa
  inMs: 1200,                  // effekten tonar in och ut över den här tiden
};
const STIG_NORM = 1 - Math.exp(-2);

export class Hjartslag {
  /** Pulsen denna tick (0..1), över vilonivån. */
  e = 0;
  private _start = NaN; private _p0 = 0; private _H = 96; private _hojd = HJARTSLAG.startHojd; private _topp = 0; private _harTopp = false;
  private _lyft = 0; private _lyftKvar = 0; private _lo = NaN; private _hi = NaN; private readonly _ring = new Float64Array(6); private _rp = 0; private _rn = 0;

  nollstall(): void { this.e = 0; this._start = NaN; this._p0 = 0; this._topp = 0; this._harTopp = false; this._lo = NaN; this._hi = NaN; this._rn = 0; this._lyft = 0; this._lyftKvar = 0; }

  /**
   * Ett tick. ra = basens energi nu (0..1), slagStart = klockans slag som gäller nu (visningstid, ms; NaN = ingen takt), per/H =
   * slagets längd och stigtid, t = visningstiden, tak = taket vågen nått, hor = hörs pulsen (0..1), fall = fallets form (vredet),
   * lugn = 0..1. Ger ljuset (0..1).
   */
  steg(ra: number, slagStart: number, per: number, H: number, t: number, tickMs: number, tak: number, hor: number, fall: number, lugn: number, tyst: boolean): number {
    // Energin mot sitt eget spann: dalen och toppen följer direkt åt sitt håll och släpper över spannMs.
    const g = Math.min(1, tickMs / HJARTSLAG.spannMs);
    if (!(this._lo === this._lo)) { this._lo = ra; this._hi = ra; }
    this._lo = ra < this._lo ? ra : this._lo + (ra - this._lo) * g;
    this._hi = ra > this._hi ? ra : this._hi + (ra - this._hi) * g;
    const sp = this._hi - this._lo;
    let r = sp >= HJARTSLAG.minSpann ? (ra - this._lo) / sp : 0;
    r = r * r;
    // Anslaget: energin har stigit minst anslag sedan sitt lägsta de senaste sex tickarna.
    let mn = ra; for (let i = 0; i < this._rn; i++) if (this._ring[i] < mn) mn = this._ring[i];
    this._ring[this._rp] = ra; this._rp = (this._rp + 1) % 6; if (this._rn < 6) this._rn++;
    const anslag = ra - mn >= HJARTSLAG.anslag;
    if (r > this._topp) this._topp = r;
    // Nytt klockslag: förra slagets verkliga höjd in i minnet, och slaget tänds från där ljuset är.
    if (slagStart === slagStart && slagStart !== this._start) {
      if (this._harTopp) this._hojd += HJARTSLAG.minne * (this._topp - this._hojd);
      this._topp = 0; this._harTopp = true;
      this._start = slagStart; this._p0 = this.e; this._H = Math.max(1, H);
    }
    // FALLET: gränsen nedåt.
    let e = this.e * Math.exp(-tickMs * Math.max(fall, HJARTSLAG.minFall) / Math.max(1, per));
    if (tyst) e = 0;
    else {
      // KLOCKAN: slaget stiger mot minnets höjd över H (bara där pulsen hörs, och bara uppåt).
      if (slagStart === slagStart) {
        const dt = t - this._start, mal = this._hojd * hor;
        if (dt >= 0 && dt < this._H + HJARTSLAG.hallMs && mal > this._p0) {
          const pv = dt < this._H ? this._p0 + (mal - this._p0) * (1 - Math.exp(-2 * dt / this._H)) / STIG_NORM : mal;
          if (pv > e) e = pv;
        }
      }
      // LJUDET: lyfter direkt, om lyftet är värt att visa.
      const rh = r * hor;
      if (anslag && rh > e + HJARTSLAG.minLyft + (HJARTSLAG.minLyftLugn - HJARTSLAG.minLyft) * lugn) { if (rh > this._lyft) this._lyft = rh; this._lyftKvar = 2 * HJARTSLAG.stigMs; }
      // Lyftet är en stigning som tar slut (2 × stigMs), inte en nivå som hålls: sedan faller ljuset fritt igen.
      if (this._lyftKvar > 0) { if (this._lyft > e) e += (this._lyft - e) * Math.min(1, tickMs / HJARTSLAG.stigMs); this._lyftKvar -= tickMs; if (this._lyftKvar <= 0) this._lyft = 0; }
    }
    if (e > 1) e = 1; else if (e < 0) e = 0;
    this.e = e;
    const vila = HJARTSLAG.vila + (HJARTSLAG.vilaLugn - HJARTSLAG.vila) * lugn;
    return tak * (vila + (1 - vila) * e);
  }
}
