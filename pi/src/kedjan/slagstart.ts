/**
 * SLAGSTART (delad lotus + DMX, 2026-12-19; ägaren: "när takt inte är låst [skall] den enda direkta skillnaden vara latensen" och
 * "förskjutningen skall fadas in på tex 5 slag"). EN puls per slag, två starter:
 *   KLOCKAN  med takt startar klockans rutnät slaget (anroparen ger rutnätet med sitt försprång, så toppen landar på slaget).
 *   KICKEN   utan takt startar kicken slaget när den hörs: samma puls, bara senare.
 * FÖRSKJUTNINGEN mellan de två starterna glider GLID_SLAG slag åt båda hållen: när klockan tar över från kicken, och när kicken tar
 * över från klockan, flyttas slagets start en femtedel av avståndet per slag. Avståndet (kickens tid mot klockans start) mäts medan
 * båda finns. När takten tappas går klockans rutnät vidare medan starten glider ut, sedan startar kicken slagen.
 * Här finns bara NÄR slaget startar. Pulsens form (stigning, höjd, fall) är systemets egen: lotus kedjan/effektHjartslag.ts, DMX effects.ts.
 */
export const GLID_SLAG = 5;

export class Slagstart {
  /** Slaget som gäller nu (ms i anroparens tid; NaN = inget än). */
  start = NaN;
  // _gN = hur långt slagets start har glidit från kickens tid (0) till klockans (GLID_SLAG); _d = kickens tid mot klockans start
  // (ms, mätt medan båda finns); _gAnk/_gPer = klockans startrutnät (står kvar när takten tappas, medan starten glider ut).
  private _gN = 0; private _d = 0; private _gAnk = 0; private _gPer = 0;

  /** Klockan startar slagen utan förskjutning (glidningen är framme). */
  get framme(): boolean { return this._gN === GLID_SLAG; }

  /** Ny session: slaget börjar om. */
  nollstall(): void { this.start = NaN; this._gN = 0; this._gPer = 0; }

  /**
   * Ett tick. t = nu, klocka = klockans slag gäller, ank = ett slags start i klockans rutnät (med anroparens försprång; läses bara
   * med klocka), per = slagets längd (ms), kick = en kick hördes nu, tyst = tystnad. Ger slagets start.
   */
  steg(t: number, klocka: boolean, ank: number, per: number, kick: boolean, tyst: boolean): number {
    if (klocka) {
      const var_ = this._gPer > 0;
      this._gAnk = ank; this._gPer = per;
      // Klockan kommer: mät var kickens slag ligger mot klockans start. Utan ett färskt kickslag finns inget att glida från.
      if (this._gN === 0 && !var_) {
        if (t - this.start < 2 * per) this._d = this.start - (this._gAnk + Math.round((this.start - this._gAnk) / per) * per);
        else this._gN = GLID_SLAG;
      }
    }
    if (tyst) { this._gN = 0; this._gPer = 0; }
    // Slagets start ur klockans rutnät, förskjuten mot kickens tid med det som är kvar av glidningen. Varje slag flyttar en
    // femtedel: mot klockan med takt, mot kicken utan. Framme vid kicken (0) startar kicken slagen.
    if (this._gPer > 0 && (klocka || this._gN > 0)) {
      const P = this._gPer, fs = (1 - this._gN / GLID_SLAG) * this._d;
      const sk = this._gAnk + Math.floor((t - fs - this._gAnk) / P) * P + fs;
      if (!(this.start === this.start) || sk - this.start > P / 2) {
        this.start = sk;
        if (klocka) { if (this._gN < GLID_SLAG) this._gN++; } else if (--this._gN === 0) this._gPer = 0;
      }
    }
    if (kick) {
      if (!(this._gPer > 0)) { if (!(t - this.start < per / 2)) this.start = t; }   // utan klockans rutnät: kicken startar slaget
      // Med klockan framme: kickens tid mot klockans start, det som förskjutningen glider över.
      else if (klocka && this._gN === GLID_SLAG) {
        // Avståndet är ett läge på slagets cirkel: steget tas kortaste vägen runt den, så medlet inte dras mot 0 vid ett halvt slag.
        const P = this._gPer, d = t - this._gAnk - this._d;
        this._d += 0.2 * (d - Math.round(d / P) * P);
        this._d -= Math.round(this._d / P) * P;
      }
    }
    return this.start;
  }
}
