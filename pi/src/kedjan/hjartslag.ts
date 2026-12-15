/**
 * HJÄRTSLAG (lotus, 2026-12-01, ägaren: "nu en som är mer som heartbeat, fast optimerad efter nya motorn"). Den gamla
 * heartbeat-känslan: ljuset slår till direkt med basen och klingar av. Byggd på nya motorn i tre delar:
 *   KLOCKAN    när takten är låst tänds slaget i förväg ur analysatorns klocka (start, stigtid och lead ur slagtiderna i lotus kedjan/heartbeat.ts), så
 *              toppen landar PÅ slaget. Gamla heartbeat kunde bara reagera och kom alltid kedjans latens efter ljudet. Slagets
 *              höjd är de senaste slagens verkliga höjd (HJARTSLAG.minne), så klockans slag och ljudets slag möts på samma nivå.
 *              PER PLATS I TAKTEN (energilagret steg 4, 2026-12-02): höjden minns för varje plats för sig (HJARTSLAG.platser;
 *              platsen ger anroparen ur analysatorns klocka), så klockan förutsäger betoningen och vilka slag basen brukar
 *              hoppa över. Slagets verkliga höjd mäts nära klockslaget (matMs) och bara medan basen slår (matAnslag): ett slag
 *              mellan rutnätets slag räknas inte som det här slagets höjd. platser 1, matMs oändlig, matAnslag 0 = ett
 *              gemensamt minne över hela slaget (lotus, samma ljus som före steg 4).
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
 * Vågen i heartbeat-blocket (lotus kedjan/heartbeat.ts lägger taket på). Ingen egen klocka och ingen egen
 * mätning av ljudet: bara analysatorns ram.
 */
export const HJARTSLAG = {
  vila: 0.30, vilaLugn: 0.36,   // ljuset mellan slagen, andel av taket (bryggkväll och hårdare / lugn kväll)
  minne: 0.3,                  // hur fort klockans slaghöjd följer de verkliga slagens höjd (per slag på samma plats)
  platser: 1,                  // klockans slaghöjd minns per plats i takten (1 = ett gemensamt minne för alla slag)
  matMs: Infinity,             // slagets verkliga höjd mäts så här länge efter klockslaget (oändlig = hela slaget)
  matAnslag: 0,                // ... och bara medan basens energi stigit minst så här mycket (0 = alltid)
  startHojd: 0.7,              // klockans slaghöjd innan något slag är mätt
  minFall: 1.4,                // fallets form blir aldrig långsammare än så (lugn kväll ger 0,4: då syntes ingen puls, ägaren 12-01: "nästan ingen dynamik")
  minLyft: 0.05, minLyftLugn: 0.08,   // minsta lyft ur ljudet som släpps igenom (andel av pulsen; lugn kväll faller sakta och kräver mer)
  stigMs: 45,                  // ljudets lyft stiger över den här tiden (inget hopp på ett tick)
  hallMs: 70,                  // klockans slag står kvar på toppen så här länge, tills ljudets slag hunnit fram (kedjans latens)
  anslag: 0.10,                // så mycket måste basens energi ha stigit på ~110 ms för att få lyfta ljuset
  spannMs: 1500,               // dalen och toppen följer energin över den här tiden
  minSpann: 0.15,              // under det spannet finns inget slag att visa
  horMs: 1500, horLo: 0.20, horHi: 0.35,   // HÖRS PULSEN: basenergins sväng (topp - dal) över horMs; under horLo syns ingen puls, över horHi full puls
};
/** Talen är systemets egna (känslan): lotus ger HJARTSLAG, ett annat system sina egna. Logiken är densamma. */
export type HjartslagTal = typeof HJARTSLAG;
const STIG_NORM = 1 - Math.exp(-2);

export class Hjartslag {
  constructor(private readonly p: HjartslagTal = HJARTSLAG) { this._hojd = new Float64Array(Math.max(1, p.platser)).fill(p.startHojd); }
  /** Pulsen denna tick (0..1), över vilonivån. */
  e = 0;
  private _start = NaN; private _p0 = 0; private _H = 96; private readonly _hojd: Float64Array; private _plats = 0; private _topp = 0; private _harTopp = false;
  private _lyft = 0; private _lyftKvar = 0; private _lo = NaN; private _hi = NaN; private readonly _ring = new Float64Array(6); private _rp = 0; private _rn = 0;

  private readonly _hT = new Float64Array(256); private readonly _hE = new Float64Array(256); private _hPos = 0;   // basenergin, horMs bakåt
  /** HÖRS PULSEN (ägaren: "hörs ingen puls vill jag inte se en puls men den skall ju fortfarande 'räkna' i bakgrunden"): basenergins
   *  sväng (topp - dal) över horMs, mappad horLo..horHi -> 0..1. t = visningstiden (ms), e = basens energi nu. En gång per tick. */
  horbarhet(t: number, e: number): number {
    this._hT[this._hPos] = t; this._hE[this._hPos] = e; this._hPos = (this._hPos + 1) & 255;
    let hi = e, lo = e;
    for (let i = 0; i < 256; i++) { if (this._hT[i] > 0 && this._hT[i] >= t - this.p.horMs && this._hT[i] <= t) { const v = this._hE[i]; if (v > hi) hi = v; if (v < lo) lo = v; } }
    return Math.max(0, Math.min(1, (hi - lo - this.p.horLo) / (this.p.horHi - this.p.horLo)));
  }

  nollstall(): void { this.e = 0; this._start = NaN; this._p0 = 0; this._topp = 0; this._harTopp = false; this._lo = NaN; this._hi = NaN; this._rn = 0; this._lyft = 0; this._lyftKvar = 0; }

  /**
   * Ett tick. ra = basens energi nu (0..1), slagStart = klockans slag som gäller nu (visningstid, ms; NaN = ingen takt), plats =
   * slagets plats i takten (heltal ur analysatorns klocka; läses bara med platser > 1), per/H = slagets längd och stigtid, t = visningstiden, tak = taket vågen nått, hor = hörs pulsen (0..1), fall = fallets form (vredet),
   * lugn = 0..1. Ger ljuset (0..1).
   */
  steg(ra: number, slagStart: number, plats: number, per: number, H: number, t: number, tickMs: number, tak: number, hor: number, fall: number, lugn: number, tyst: boolean): number {
    // Energin mot sitt eget spann: dalen och toppen följer direkt åt sitt håll och släpper över spannMs.
    const g = Math.min(1, tickMs / this.p.spannMs);
    if (!(this._lo === this._lo)) { this._lo = ra; this._hi = ra; }
    this._lo = ra < this._lo ? ra : this._lo + (ra - this._lo) * g;
    this._hi = ra > this._hi ? ra : this._hi + (ra - this._hi) * g;
    const sp = this._hi - this._lo;
    let r = sp >= this.p.minSpann ? (ra - this._lo) / sp : 0;
    r = r * r;
    // Anslaget: energin har stigit minst anslag sedan sitt lägsta de senaste sex tickarna.
    let mn = ra; for (let i = 0; i < this._rn; i++) if (this._ring[i] < mn) mn = this._ring[i];
    this._ring[this._rp] = ra; this._rp = (this._rp + 1) % 6; if (this._rn < 6) this._rn++;
    const anslag = ra - mn >= this.p.anslag;
    // Slagets verkliga höjd: nära klockslaget (matMs) och bara medan basen slår (matAnslag).
    if (r > this._topp && ra - mn >= this.p.matAnslag && !(t - this._start >= this.p.matMs)) this._topp = r;
    // Nytt klockslag: förra slagets verkliga höjd in i minnet för sin plats, och slaget tänds från där ljuset är.
    if (slagStart === slagStart && slagStart !== this._start) {
      if (this._harTopp) this._hojd[this._plats] += this.p.minne * (this._topp - this._hojd[this._plats]);
      const n = this._hojd.length; this._plats = n > 1 ? ((plats % n) + n) % n : 0;
      this._topp = 0; this._harTopp = true;
      this._start = slagStart; this._p0 = this.e; this._H = Math.max(1, H);
    }
    // FALLET: gränsen nedåt.
    let e = this.e * Math.exp(-tickMs * Math.max(fall, this.p.minFall) / Math.max(1, per));
    if (tyst) e = 0;
    else {
      // KLOCKAN: slaget stiger mot minnets höjd över H (bara där pulsen hörs, och bara uppåt).
      if (slagStart === slagStart) {
        const dt = t - this._start, mal = this._hojd[this._plats] * hor;
        if (dt >= 0 && dt < this._H + this.p.hallMs && mal > this._p0) {
          const pv = dt < this._H ? this._p0 + (mal - this._p0) * (1 - Math.exp(-2 * dt / this._H)) / STIG_NORM : mal;
          if (pv > e) e = pv;
        }
      }
      // LJUDET: lyfter direkt, om lyftet är värt att visa.
      const rh = r * hor;
      if (anslag && rh > e + this.p.minLyft + (this.p.minLyftLugn - this.p.minLyft) * lugn) { if (rh > this._lyft) this._lyft = rh; this._lyftKvar = 2 * this.p.stigMs; }
      // Lyftet är en stigning som tar slut (2 × stigMs), inte en nivå som hålls: sedan faller ljuset fritt igen.
      if (this._lyftKvar > 0) { if (this._lyft > e) e += (this._lyft - e) * Math.min(1, tickMs / this.p.stigMs); this._lyftKvar -= tickMs; if (this._lyftKvar <= 0) this._lyft = 0; }
    }
    if (e > 1) e = 1; else if (e < 0) e = 0;
    this.e = e;
    const vila = this.p.vila + (this.p.vilaLugn - this.p.vila) * lugn;
    return tak * (vila + (1 - vila) * e);
  }
}
