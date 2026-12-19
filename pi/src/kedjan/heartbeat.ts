/**
 * HEARTBEAT = ENERGILAGRET (lotus). Ligger EFTER effekten: effekten lämnar sitt fulla ljus (form = 1) och färgen, och här läggs
 * låtens energi på: ljuset = effektens ljus × TAKET × VÅGEN. "Nej"-vägen: pa = 0 släpper effektens ljus orört förbi.
 * Ordningen varje tick:
 *   1. NIVÅN    frame.bassEnergy rakt av (låtens energi ur analysatorn).
 *   2. TYSTNAD  effektens tystnad (ljus.tyst, räknas i kedjan/effekt.ts) -> nivån 0.
 *   3. SLAGTIDERNA (se Slagtider): stigtiden och leaden ur tempot, klockans fas och slagstarterna (status, inspelaren).
 *   4. TAKET    följer nivån i ETT steg (TAKET): upp över uppMs, ner över nerMs.
 *   5. VÅGEN    hjärtslaget (kedjan/hjartslag.ts, kärnan som delas med DMX): EN fade per slag. Med takt startar klockan den en lead
 *               före slaget, utan takt startar basens kick den när den hörs. Samma stigning, höjd och fall: bara tiden skiljer.
 * TV-läget är en egen effekt (kedjan/effektTv.ts) som säger nej till heartbeat: då räknar blocket vidare men släpper ljuset orört.
 */
import type { HeartbeatBlock } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal } from './dirigent.js';
import type { LotusLjus } from './effekt.js';
import { glid } from './effektram.js';   // glidningen per tick (samma fil som DMX, ritningen steg 14)
import { Hjartslag, HJARTSLAG } from './hjartslag.js';   // vågen (12-01): slår med basen, klockan tänder i förväg; hörbarheten

/** TAKET (musik): följer frame.bassEnergy i ETT steg (12-15; förr fyra steg i rad: basens utjämning, formens utjämning,
 *  attack/släpp och takets fall). golv = basenergin där taket är släckt. uppMs = hur fort taket följer uppåt: 400 ms gör att
 *  taket lägger sig på basens medelnivå och inte på varje kicks topp (kortare = ljusare tak, 120 gav +6 procentenheter i bänken).
 *  nerMs = takets fall. */
export const TAKET = { golv: 0.45, uppMs: 400, nerMs: 2500 };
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
 * STÄMNINGENS TAL (arenan stämning1, ägaren 11-30):
 *   HÖRS PULSEN  basenergins sväng över horMs: under horLo syns ingen puls, över horHi full puls.
 *   VREDET       cal.mjukhet (0..1): fallets form glider fallHard..fallMjuk upp till 0,5 = BRYGGKVÄLL, och över 0,5 mot LUGN KVÄLL
 *                vid 1 (fallLugn; ljuset × (1 − ljusLugn) så att det inte blir ljusare av att falla mindre).
 *   KLOCKAN      toppMs: slagets topp mot klockslaget.
 *   KICKARNA     slagets längd utan takt: ett språng över kickSteg från dalen sedan förra kicken, högst en per kickAvstand × slaget;
 *                uteblir kicken räknas tiden vidare efter kickVakt × slaget.
 *   JÄMN KURVA   ljus = takets skala; hystPct = minsta vändning uppåt i lampans procent (2,5 %, syns aldrig som trappsteg).
 */

/** FÖRSKJUTNINGEN GLIDER (ägaren 12-19: "förskjutningen skall fadas in på tex 5 slag"): när klockan tar över från kicken, och när
 *  kicken tar över från klockan, flyttas slagets start en femtedel av avståndet per slag i stället för allt på ett slag. */
export const GLID_SLAG = 5;

export const STAMNING = {
  toppMs: 15, kickSteg: 0.20, kickAvstand: 0.9, kickVakt: 1.15,
  fallHard: 3.5, fallMjuk: 1.2,
  fallLugn: 0.4, ljusLugn: 0.15,
  ljus: 1.2, hystPct: 2.5,
};

/** INGEN SKILLNAD MELLAN LÅTENS DELAR (ägaren 11-30 i källaren: "i källaren behöver effekten inte köra refräng" och "i refräng kom
 *  dynamik, så kör bara den i effekten"): effekten beter sig alltid som i refrängen, och lotus
 *  bryr sig bara om takt och energi ("vi skulle ju inte bry oss om vers eller inte i lotus"). Energin = frame.bassEnergy och bärs av
 *  heartbeat. Borta: basens partinivå (bassLevel), sektionsdynamiken mot refrängen (sectionLevelVsHighDb), förvarningen före refrängen (expectHighInMs) och sektionstabellen
 *  ur låtminnet (tak och pulsdjup per del). */

export class LotusHeartbeat implements HeartbeatBlock<LotusInfo, DirigentVal, LotusLjus> {
  /** Nivån ut denna tick (diagnostiken energyForm). */
  form = 0;
  /** HJÄRTSLAG: vågen som formar ljuset. */
  /** EN FADE (ägaren 12-19): ljudets egna lyft är av (anslag oändligt), så slagets fade är det enda som lyfter ljuset. */
  readonly hjartslag = new Hjartslag({ ...HJARTSLAG, anslag: Infinity });
  /** Slagtiderna (stigtid, lead, fas, slagstarter), räknade här varje tick ur analysatorns klocka. */
  readonly tider = new Slagtider();
  /** TAKTENS VIKT (0..1): in över cal.dirigentInMs när takten låser, ut över cal.dirigentUtMs när den tappas. Oklippt (diagnostiken). */
  private _taktW = 0;
  get effW(): number { return this._taktW; }
  // ── formen ──
  /** Nivån in i taket (ram-inspelarens kolumn shape). */
  shapeSm = 0;
  /** Effektens tystnad denna tick. */
  tyst = false;
  // ── taket och effekterna ──
  private _ceilMedel = 0;
  /** Taket som ljusvågen har nått (v5): vågen tonar upp till taket över slagets halva stigtid, ner följer den taket direkt. */
  private _takV = 0;
  /** Slaget som gäller nu: klockans med takt, kickens utan (visningstid, ms; NaN = inget än). */
  private _slagStart = NaN;
  // FÖRSKJUTNINGEN: _gN = hur långt slagets start har glidit från kickens tid (0) till klockans (GLID_SLAG); _d = kickens tid mot
  // klockans start (ms, mätt medan båda finns); _gAnk/_gPer = klockans startrutnät (står kvar när takten tappas, medan den glider ut).
  private _gN = 0; private _d = 0; private _gAnk = 0; private _gPer = 0;
  private _visT = NaN; private _formUt = -1; private _hDir = 0;   // jämna kurvan (j1): senaste visning, ljuset ut, riktningen
  private _kLo = 1; private _kSen = -1e12; private _kIntervall = 469; private _kVakt = NaN;   // kickarna: dalen sedan förra kicken, dess tid, intervallet, senaste räknade slaget

  /** Ny session (play/anslutning): pulsen börjar om. */
  nollstallSession(): void { this.hjartslag.nollstall(); this.tider.nollstall(); this._slagStart = NaN; this._gN = 0; this._gPer = 0; this._kVakt = NaN; this._formUt = -1; this._hDir = 0; }
  steg(ljus: LotusLjus, pa: number, info: LotusInfo, _val: DirigentVal): LotusLjus {
    const cal = info.cal;
    // ── 1-2. NIVÅN som taket ska följa, och TYSTNADEN (rumsbrus -> nivån 0) ──
    const tyst = ljus.tyst;
    this.tyst = tyst;
    const _f = info.frame;
    // Låtens energi rakt ur analysatorn (frame.bassEnergy, 0..1 mot frasens tak; 0 i tystnad). All följning gör TAKET.
    const raw = _f && !tyst ? _f.bassEnergy : 0;
    const ceil = raw < 0 ? 0 : raw > 1 ? 1 : raw;
    this.shapeSm = ceil;

    // ── SLAGTIDERNA ur analysatorns klocka (börjar om i tystnad) ──
    this.tider.steg(info, tyst);

    const tickMs = info.tickMs || 18;

    // ── 6. EFFEKTEN HJÄRTSLAG. ──
    // TAKTENS VIKT w (0..1): in över cal.dirigentInMs (0,3 s) när takten låser, ut över cal.dirigentUtMs (1,5 s) när den tappas.
    // Klockans slag gäller först när w nått hälften, så en takt som bara blinkar till tänder inga slag.
    // TAKTEN SÄKER: dirigentens nyckel takt (kedjan/effekt.ts TAKT_SAKER: låst 2 s i följd med stabilt tempo, släpper direkt).
    const takt = info.takt && _val.nycklar.takt === true;
    { const _mal = takt ? 1 : 0, _ms = takt ? cal.dirigentInMs : cal.dirigentUtMs;
      this._taktW = +_ms > 0 ? this._taktW + (_mal - this._taktW) * glid(tickMs, _ms) : _mal; }
    const w = this._taktW < 0.001 ? 0 : this._taktW;
    // EFFEKTEN STYR NIVÅN SJÄLV OCH HOPPAR ÖVER HEARTBEAT (ägaren 11-30 i källaren: "Kanske bättre att effekten styr även nivån? och
    // skippar heartbeat"). Lotus bryr sig bara om takt och energi, inte om vers eller refräng.
    // VREDET (cal.mjukhet 0..1): upp till 0,5 bryggkväll (fallets form), över 0,5 mot lugn kväll (lugn = 0..1).
    const mj = Math.max(0, Math.min(1, +(cal.mjukhet ?? 0.5))), mh = Math.min(mj, 0.5), lugn = Math.max(0, 2 * mj - 1);
    // ── 4. TAKET FÖLJER LÅTENS ENERGI (ägaren 11-30: "jag vill ju att taket skall följa låtens energi"; 12-01: taket "sjunker sedan
    // sakta över flera sekunder. Nästa är hur lampan lyser och formar vågen"). ETT steg (12-15): upp över TAKET.uppMs,
    // ner över TAKET.nerMs, räknat från golvet (TAKET.golv = släckt tak). Ingen sektionsdynamik (11-30), ingen ettans accent och
    // inget lyft av uppbyggnaden (12-15): lotus bryr sig bara om takt och energi.
    { const c = this._ceilMedel;
      if (c <= 0) this._ceilMedel = ceil;
      else this._ceilMedel = c + (ceil - c) * (ceil >= c ? 1 - Math.exp(-tickMs / TAKET.uppMs) : Math.min(1, tickMs / TAKET.nerMs)); }
    let tak: number;
    { const _g = TAKET.golv, _m = this._ceilMedel > _g ? (this._ceilMedel - _g) / (1 - _g) : 0;
      tak = Math.max(0.001, _m * STAMNING.ljus * (1 - STAMNING.ljusLugn * lugn)); }
    if (tak > 1) tak = 1; else if (tak < 0) tak = 0;
    // HÖRS PULSEN (ägaren: "hörs ingen puls vill jag inte se en puls men den skall ju fortfarande 'räkna' i bakgrunden"): basenergins
    // sväng (topp - dal), räknad i kärnan (hjartslag.ts horbarhet).
    const hor0 = this.hjartslag.horbarhet(info.visasMs, _f ? _f.bassEnergy : 0), hor = tyst ? 0 : hor0;
    // VREDET: fallets form (lugn = 0 ger exakt bryggkvällens värden).
    let kk = STAMNING.fallHard + (STAMNING.fallMjuk - STAMNING.fallHard) * mh;
    if (lugn > 0) kk += (STAMNING.fallLugn - kk) * lugn;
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
      this._gAnk = _f!.beatPhaseMs - KLOCKFAS_MS - (this.tider.leadMs - STAMNING.toppMs); this._gPer = per;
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
    // LJUS = TAKET × VÅGEN i varje tick. Fade-in har vågen, inte taket (ägaren 12-01: "taket skall inte ha det. utan ljusvågen"):
    // stiger taket tonar ljuset upp till det över slagets halva stigtid, ner direkt.
    if (!(this._takV > 0) || tak <= this._takV) this._takV = tak; else this._takV += (tak - this._takV) * Math.min(1, tickMs / Math.max(1, H / 2));
    // SLAGETS LÄNGD UTAN TAKT: basenergins kickar (ett språng över STAMNING.kickSteg från dalen sedan förra kicken, högst en per
    // kickAvstand × slaget) ger intervallet. Uteblir kicken räknas tiden vidare efter kickVakt × slaget.
    { const raw = _f ? _f.bassEnergy : 0;
      if (raw < this._kLo) this._kLo = raw;
      if (!tyst && raw - this._kLo > STAMNING.kickSteg && t - this._kSen > STAMNING.kickAvstand * per) {
        const d = t - this._kSen; if (d > 0 && d < 2000) this._kIntervall += 0.2 * (d - this._kIntervall);
        this._kSen = t; this._kLo = raw; this._kVakt = t;
        if (!(this._gPer > 0)) { if (!(t - this._slagStart < per / 2)) this._slagStart = t; }   // utan klockans rutnät: kicken startar slagets fade
        // Med klockan framme: kickens tid mot klockans start, det som förskjutningen glider över.
        else if (klocka && this._gN === GLID_SLAG) { const P = this._gPer; this._d += 0.2 * (t - (this._gAnk + Math.round((t - this._gAnk) / P) * P) - this._d); }
      } else if (!(this._kVakt === this._kVakt) || t - this._kVakt > STAMNING.kickVakt * per) { this._kSen = t; this._kVakt = t; }
    }
    // HJÄRTSLAG: slagets fade (klockans eller kickens start) över taket.
    let form = this.hjartslag.steg(_f ? _f.bassEnergy : 0, this._slagStart, 0, per, H, t, tickMs, this._takV, hor, kk, lugn, tyst);
    // JÄMN KURVA (jokern j1). 1) Samma visningsögonblick = samma ljus (a3b del C): två ticks för samma paket fick förut olika
    // övergångsvikt/slag och fladdrade 1 enhet mitt i en stigning (47, 46). 2) Riktningsspärren (a2 D1): samma riktning följs direkt,
    // en vändning först när den är minst STAMNING.hystPct procent; toppar och dalar ligger kvar exakt. Tystnad och 0 går rakt igenom.
    if (!tyst && this._formUt >= 0 && Math.abs(t - this._visT) < 1) form = this._formUt;
    else if (tyst || this._formUt < 0 || form <= 0) this._hDir = 0;
    else {
      const d = form - this._formUt;
      if (d !== 0) {
        const sg = d > 0 ? 1 : -1;
        // Bara vändningar UPPÅT spärras (12-01): toppens fall släpps direkt, annars stod ljuset still efter toppen och föll sedan
        // ett snäpp (flimmer i lugn kvälls långsamma fall, ägaren: "lotus flimrar lite").
        if (sg === this._hDir || sg < 0 || Math.abs(d) * 95 >= STAMNING.hystPct) this._hDir = sg; else form = this._formUt;
      }
    }
    this._visT = t; this._formUt = form;

    // LÄGG PÅ: effektens fulla ljus × (taket × vågen). pa = 1 ger exakt form; pa = 0 släpper effektens ljus orört förbi.
    const f = ljus.form * (1 - pa + pa * form);
    ljus.form = f; this.form = f;
    return ljus;
  }
}
