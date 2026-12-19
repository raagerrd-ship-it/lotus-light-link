/**
 * EFFEKTEN HJÄRTSLAG (lotus; pulsen flyttad hit ur heartbeat-blocket 2026-12-19, ägaren: "Kör på det. Jag vill ju att allt som vi kan
 * köra lika skall vara lika och kunna användas på båda"). Som i ladan: EFFEKTEN formar ljuset (slagets puls), HEARTBEAT lägger bara
 * på låtens energi (taket). Effekten lämnar pulsen 0..1 (vilonivån mellan slagen, 1 på slagets topp) och slagets stigtid.
 * EN FADE per slag, två starter:
 *   KLOCKAN  med takt startar klockan fadern en lead före slaget (analysatorns klocka), så toppen landar på slaget.
 *   KICKEN   utan takt startar basens kick samma fade när den hörs, så toppen kommer en lead efter.
 * Samma stigning, höjd och fall (kärnan kedjan/hjartslag.ts, delad med DMX). FÖRSKJUTNINGEN mellan de två starterna glider över
 * GLID_SLAG slag åt båda hållen.
 */
import type { LotusInfo } from './input.js';
import type { DirigentVal } from './dirigent.js';
import { glid } from './effektram.js';   // glidningen per tick (samma fil som DMX, ritningen steg 14)
import { Hjartslag, HJARTSLAG } from './hjartslag.js';

/** KLOCKANS FAS (förr PHASE_BIAS_MS i motorn): konsumentens offset mot analysatorns klocka - klockans fas ligger 20 ms sent mot
 *  Beat This! (bänk, 136 låtar). En offset, ingen kopia av klockan. */
export const KLOCKFAS_MS = 20;
/**
 * SLAGTIDER (förr klockans puls; pulsens envelope formade inte ljuset sedan 12-01 och togs bort 12-15). Kvar är det hjärtslaget
 * och statusen läser, räknat varje tick ur analysatorns klocka (frame.bpm och frame.beatPhaseMs):
 *   LEAD OCH STIGNING  cal.beatLeadMs / onsetRiseMs, med FADE IN UR TEMPOT (onsetRiseK, ägaren 11-12): stigtiden = K × slaget, aldrig
 *                      under onsetRiseMs, i 4 ms-steg; leaden följer med (lead = beatLeadMs + 2 × ökningen, par-regeln lead = 2 × rise).
 *   FAS                fasen i takten med effektens lead (status, frame-inspelningen).
 *   SLAGSTARTERNA      slagets tid − lead vid paketets visningsögonblick (info.visasMs), ett per slag: status slagstarter och
 *                      inspelarens events.pulses (PC-analysens slagfas). Samma tider som pulsstarterna förr.
 * Takten tappad: inga nya starter. Tystnad: börjar om, och efter tystnaden (eller när takten kommer tillbaka) räknas starterna från
 * slaget som pågår.
 */
/** Stigtiden ur slagets längd (FADE IN UR TEMPOT): K × slaget, aldrig under onsetRiseMs, i 4 ms-steg. En formel för klockans slag
 *  (slaget ur tempot) och kickens slag (slaget ur kickarnas avstånd), så fadern är lika lång med och utan takt. */
export function stigMs(cal: LotusInfo['cal'], per: number): number {
  const b = cal.onsetRiseMs ?? 0, K = +cal.onsetRiseK || 0;
  return K > 0 && per > 0 ? Math.max(b, Math.round(K * per / 4) * 4) : b;
}
export class Slagtider {
  /** Effektens stigtid och lead denna tick (ms). */
  riseMs = 0; leadMs = 0;
  /** Antal slagstarter (status slagstarter). */
  antal = 0;
  private readonly ring = new Float64Array(256); private ringPos = 0;   // slagstarterna (väggtid) för PC-analysens slagfas
  private golv = -Infinity;   // tidigaste start som räknas (sätts när takten kommer / efter tystnad)
  private harTakt = false;
  private senT = NaN;   // senaste starten

  /** Tystnad, paus, ny anslutning: börjar om. */
  nollstall(): void { this.golv = -Infinity; this.harTakt = false; this.senT = NaN; }
  /** Slagstarter sedan sinceMs, kronologiskt (index.ts events.pulses). */
  sedan(sinceMs: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < 256; i++) { const t = this.ring[i]; if (t >= sinceMs && t > 0) out.push(t); }
    return out.sort((a, b) => a - b);
  }
  /** Fasen i takten (0 = på slaget) vid nowMs med effektens lead, -1 utan takt (status, frame-inspelningen). */
  fas(info: LotusInfo, nowMs: number): number {
    if (!info.takt || !info.frame) return -1;
    const per = 60000 / info.bpm, since = nowMs - (info.frame.beatPhaseMs - KLOCKFAS_MS) + this.leadMs;
    return (((since % per) + per) % per) / per;
  }

  steg(info: LotusInfo, tyst: boolean): void {
    const cal = info.cal, f = info.frame, takt = info.takt && f !== null;
    // FADE IN + LEAD ur tempot (förr dirigentens tempoFade i motorn).
    const b = cal.onsetRiseMs ?? 0;
    this.riseMs = takt ? stigMs(cal, 60000 / info.bpm) : b;
    this.leadMs = (cal.beatLeadMs ?? 0) + 2 * (this.riseMs - b);
    if (tyst) { this.nollstall(); return; }
    if (!takt) { this.harTakt = false; return; }
    const t = info.visasMs;
    const per = 60000 / info.bpm, ankare = f!.beatPhaseMs - KLOCKFAS_MS, lead = this.leadMs;
    const k0 = Math.floor((t + lead - ankare) / per);   // slaget som pågår vid visningen
    if (!this.harTakt) { this.harTakt = true; this.golv = ankare + k0 * per - lead; }
    // Senaste starten som har börjat, inte ligger före golvet och inte är SAMMA slag som redan är räknat (inom ett halvt slag från
    // senT: klockan har rättat fasen - slaget räknas inte om).
    const tol = per / 4, halv = per / 2;
    let ny = -Infinity;
    for (let k = k0; k > k0 - 8; k--) {
      const s = ankare + k * per - lead;
      if (s < this.golv - tol) break;
      if (s > t) continue;
      if (this.senT === this.senT && Math.abs(s - this.senT) < halv) continue;
      if (s > ny) ny = s;
    }
    if (ny > -Infinity && !(ny <= this.senT)) { this.ring[this.ringPos] = ny; this.ringPos = (this.ringPos + 1) & 255; this.antal++; this.senT = ny; }
  }
}

/**
 * PULSENS TAL (arenan stämning1, ägaren 11-30):
 *   VREDET       cal.mjukhet (0..1): fallets form glider fallHard..fallMjuk upp till 0,5 = BRYGGKVÄLL, och över 0,5 mot LUGN KVÄLL
 *                vid 1 (fallLugn).
 *   KLOCKAN      toppMs: slagets topp mot klockslaget.
 *   KICKARNA     slagets start och längd utan takt: ett språng över kickSteg från dalen sedan förra kicken, högst en per
 *                kickAvstand × slaget; uteblir kicken räknas tiden vidare efter kickVakt × slaget.
 */
export const PULS = {
  toppMs: 15, kickSteg: 0.20, kickAvstand: 0.9, kickVakt: 1.15,
  fallHard: 3.5, fallMjuk: 1.2, fallLugn: 0.4,
};

/** FÖRSKJUTNINGEN GLIDER (ägaren 12-19: "förskjutningen skall fadas in på tex 5 slag"): när klockan tar över från kicken, och när
 *  kicken tar över från klockan, flyttas slagets start en femtedel av avståndet per slag i stället för allt på ett slag. */
export const GLID_SLAG = 5;

export class HjartslagEffekt {
  /** Pulsen denna tick (0..1) och slagets stigtid (ms). */
  puls = 0; H = 0;
  /** EN FADE (ägaren 12-19): ljudets egna lyft är av (anslag oändligt), så slagets fade är det enda som lyfter ljuset. */
  readonly hjartslag = new Hjartslag({ ...HJARTSLAG, anslag: Infinity });
  /** Slagtiderna (stigtid, lead, fas, slagstarter), räknade här varje tick ur analysatorns klocka. */
  readonly tider = new Slagtider();
  /** TAKTENS VIKT (0..1): in över cal.dirigentInMs när takten låser, ut över cal.dirigentUtMs när den tappas. Oklippt (diagnostiken). */
  private _taktW = 0;
  get effW(): number { return this._taktW; }
  /** Slaget som gäller nu: klockans med takt, kickens utan (visningstid, ms; NaN = inget än). */
  private _slagStart = NaN;
  // FÖRSKJUTNINGEN: _gN = hur långt slagets start har glidit från kickens tid (0) till klockans (GLID_SLAG); _d = kickens tid mot
  // klockans start (ms, mätt medan båda finns); _gAnk/_gPer = klockans startrutnät (står kvar när takten tappas, medan den glider ut).
  private _gN = 0; private _d = 0; private _gAnk = 0; private _gPer = 0;
  private _kLo = 1; private _kSen = -1e12; private _kIntervall = 469; private _kVakt = NaN;   // kickarna: dalen sedan förra kicken, dess tid, intervallet, senaste räknade slaget

  /** Ny session (play/anslutning): pulsen börjar om. */
  nollstallSession(): void { this.hjartslag.nollstall(); this.tider.nollstall(); this._slagStart = NaN; this._gN = 0; this._gPer = 0; this._kVakt = NaN; }

  /** Ett tick: pulsen (0..1) och slagets stigtid. Räknas alltid, även när en annan effekt lyser, så att pulsen kan ta över utan hopp. */
  steg(info: LotusInfo, _val: DirigentVal, tyst: boolean): void {
    const cal = info.cal, _f = info.frame;
    // ── SLAGTIDERNA ur analysatorns klocka (börjar om i tystnad) ──
    this.tider.steg(info, tyst);
    const tickMs = info.tickMs || 18;
    // TAKTENS VIKT w (0..1): in över cal.dirigentInMs (0,3 s) när takten låser, ut över cal.dirigentUtMs (1,5 s) när den tappas.
    // Klockans slag gäller först när w nått hälften, så en takt som bara blinkar till tänder inga slag.
    // TAKTEN SÄKER: dirigentens nyckel takt (kedjan/effekt.ts TAKT_SAKER: låst 2 s i följd med stabilt tempo, släpper direkt).
    const takt = info.takt && _val.nycklar.takt === true;
    { const _mal = takt ? 1 : 0, _ms = takt ? cal.dirigentInMs : cal.dirigentUtMs;
      this._taktW = +_ms > 0 ? this._taktW + (_mal - this._taktW) * glid(tickMs, _ms) : _mal; }
    const w = this._taktW < 0.001 ? 0 : this._taktW;
    // VREDET (cal.mjukhet 0..1): upp till 0,5 bryggkväll (fallets form), över 0,5 mot lugn kväll (lugn = 0..1).
    const mj = Math.max(0, Math.min(1, +(cal.mjukhet ?? 0.5))), mh = Math.min(mj, 0.5), lugn = Math.max(0, 2 * mj - 1);
    // HÖRS PULSEN (ägaren: "hörs ingen puls vill jag inte se en puls men den skall ju fortfarande 'räkna' i bakgrunden"): basenergins
    // sväng (topp - dal), räknad i kärnan (hjartslag.ts horbarhet).
    const hor0 = this.hjartslag.horbarhet(info.visasMs, _f ? _f.bassEnergy : 0), hor = tyst ? 0 : hor0;
    // VREDET: fallets form (lugn = 0 ger exakt bryggkvällens värden).
    let kk = PULS.fallHard + (PULS.fallMjuk - PULS.fallHard) * mh;
    if (lugn > 0) kk += (PULS.fallLugn - kk) * lugn;
    const t = info.visasMs;
    // Slagets tider (fade in och lead ur tempot) - toppen landar där den alltid gjort. Utan tempo: kickarnas intervall.
    const per = info.bpm > 40 ? 60000 / info.bpm : this._kIntervall;
    const H = stigMs(cal, per) * (cal.onsetRiseHoldK ?? 2.0);
    // EN FADE, TVÅ STARTER (ägaren 12-19: "den enda direkta skillnaden skall vara latensen"). Med takt startar KLOCKAN fadern en lead
    // före slaget (analysatorns klocka, KLOCKFAS_MS), så toppen landar på slaget. Utan takt startar KICKEN samma fade när den hörs
    // (nedan), så toppen kommer en lead efter. Klockan gäller först när taktens vikt nått hälften.
    const klocka = takt && w >= 0.5 && _f !== null && !tyst;
    if (klocka) {
      const var_ = this._gPer > 0;
      this._gAnk = _f!.beatPhaseMs - KLOCKFAS_MS - (this.tider.leadMs - PULS.toppMs); this._gPer = per;
      // Klockan kommer: mät var kickens slag ligger mot klockans start. Utan ett färskt kickslag finns inget att glida från.
      if (this._gN === 0 && !var_) {
        if (t - this._slagStart < 2 * per) this._d = this._slagStart - (this._gAnk + Math.round((this._slagStart - this._gAnk) / per) * per);
        else this._gN = GLID_SLAG;
      }
    }
    if (tyst) { this._gN = 0; this._gPer = 0; }
    // Slagets start ur klockans rutnät, förskjuten mot kickens tid med det som är kvar av glidningen. Varje slag flyttar en
    // femtedel: mot klockan med takt, mot kicken utan. Framme vid kicken (0) startar kicken slagen (nedan).
    if (this._gPer > 0 && (klocka || this._gN > 0)) {
      const P = this._gPer, fs = (1 - this._gN / GLID_SLAG) * this._d;
      const sk = this._gAnk + Math.floor((t - fs - this._gAnk) / P) * P + fs;
      if (!(this._slagStart === this._slagStart) || sk - this._slagStart > P / 2) {
        this._slagStart = sk;
        if (klocka) { if (this._gN < GLID_SLAG) this._gN++; } else if (--this._gN === 0) this._gPer = 0;
      }
    }
    // SLAGETS LÄNGD UTAN TAKT: basenergins kickar (ett språng över PULS.kickSteg från dalen sedan förra kicken, högst en per
    // kickAvstand × slaget) ger intervallet. Uteblir kicken räknas tiden vidare efter kickVakt × slaget.
    { const raw = _f ? _f.bassEnergy : 0;
      if (raw < this._kLo) this._kLo = raw;
      if (!tyst && raw - this._kLo > PULS.kickSteg && t - this._kSen > PULS.kickAvstand * per) {
        const d = t - this._kSen; if (d > 0 && d < 2000) this._kIntervall += 0.2 * (d - this._kIntervall);
        this._kSen = t; this._kLo = raw; this._kVakt = t;
        if (!(this._gPer > 0)) { if (!(t - this._slagStart < per / 2)) this._slagStart = t; }   // utan klockans rutnät: kicken startar slagets fade
        // Med klockan framme: kickens tid mot klockans start, det som förskjutningen glider över.
        else if (klocka && this._gN === GLID_SLAG) { const P = this._gPer; this._d += 0.2 * (t - (this._gAnk + Math.round((t - this._gAnk) / P) * P) - this._d); }
      } else if (!(this._kVakt === this._kVakt) || t - this._kVakt > PULS.kickVakt * per) { this._kSen = t; this._kVakt = t; }
    }
    // HJÄRTSLAG: slagets fade (klockans eller kickens start). Taket lägger heartbeat på.
    this.puls = this.hjartslag.steg(_f ? _f.bassEnergy : 0, this._slagStart, 0, per, H, t, tickMs, 1, hor, kk, lugn, tyst);
    this.H = H;
  }
}
