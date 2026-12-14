/**
 * HEARTBEAT = ENERGILAGRET (lotus, 2026-12-01; ägaren: "skulle vi ju egentligen aktivera den i lotus och effekten mest bara sätta
 * färg?" - "Kör"). Ligger EFTER effekten: effekten lämnar sitt fulla ljus (form = 1), och här läggs låtens energi på: TAKET × VÅGEN.
 * Vågen är hjärtslag (kedjan/hjartslag.ts, kärnan som ska delas med DMX). Allt nedan är flyttat ORDAGRANT ur effekt.ts (df4ed2dd)
 * och bevisat byte-lika. "Nej"-vägen: pa = 0 släpper effektens ljus orört förbi. I den äldre texten nedan betyder "effekten" det
 * här blocket.
 *
 * (förr) EFFEKT (lotus, ritningen 2026-11-29): ALLT som formar ljuset ur analysatorns information ligger här - ägaren: "Information om
 * låten. Sen kan vi ju lägga på vad vi vill i effekten för att göra det mjukare". Motorn (motor.ts) skickar analysatorns
 * information rakt hit; före effekten finns ingen utjämning, inget fönster och ingen tystnadsgrind.
 *
 * Flyttat ORDAGRANT ur piEngine (tickInner steg 1-5 och energyStep, HEAD 61925843) - bit-identiskt ljus, se det deterministiska
 * beviset i LAGET.md 11-29. Ordningen inne i effekten:
 *   1. FORMEN   musik: frame.bassEnergy × frame.bassLevel, uppgång cal.lightRiseMs / nedgång cal.lightSmoothMs.
 *               TV: eget dB-fönster mot ett auto-ankare på bandens nivå (TV-läget, oförändrat).
 *   2. TYSTNAD  ingångsnivån under cal.tickEnergyFloor = rumsbrus -> formen 0 (inte i klapp-läget). Effektens egen, se tystnad().
 *   3. UTJÄMNING cal.shapeSmoothUpMs / shapeSmoothDownMs.
 *   4. ATTACK/SLÄPP cal.attackAlpha / releaseAlpha / lowSoftFloor (förr kallat "HEARTBEAT" steg 4 - det är effektens mjukhet, inte
 *               ritningens heartbeat som ligger efter effekten i heartbeat.ts).
 *   5. TAKET    ceilingFrom: nivåformen × uppbyggnad, ettan, sektionsdynamik; låtminnets energikurva, sektioner och drops (bara
 *               med useRecording och ett känt låtminne).
 *   6. EFFEKTEN HJÄRTSLAG (kedjan/hjartslag.ts), den enda sedan 12-01. Ut: ljuset (0..1) och heartbeat (andel på).
 * PULSEN (SNABB, se AndningPuls): en funktion av tiden ur analysatorns klocka plus effektens lead och form. Den ger stigtiden och
 * leaden till hjärtslagets klockslag, och statusens puls och fas.
 */
import { ceilingFrom, pulseSplit, pulseEnvelope, pulseAmpFor, PULSE_NOMINAL, type PulseSplitOut, type PulseShapeParams } from './puls.js';
import type { HeartbeatBlock } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal } from './dirigent.js';
import type { LotusLjus } from './effekt.js';
import { glid } from './effektram.js';   // glidningen per tick (samma fil som DMX, ritningen steg 14)
import { Hjartslag } from './hjartslag.js';   // vågen (12-01): slår med basen, klockan tänder i förväg; hörbarheten

/** TAKET OCH KLOCKANS FAS (namnet är kvar från effekten andning, borttagen 12-01): golv = basenergin där taket är släckt, slowMs =
 *  takets fall, fasMs = konsumentens offset mot analysatorns klocka (se AndningPuls). medelMs och uppMs läses inte. */
export const ANDNING = { medelMs: 1000, golv: 0.45, uppMs: 200, slowMs: 2500, fasMs: 20 };
/**
 * KLOCKANS PULS (förr effekten andnings puls, ägaren 11-30 "Starta"; före det gridpulsen i piEngine). Sedan 12-01 formar den inte
 * ljuset: hjärtslag tar stigtiden och leaden härifrån, och statusen läser pulsen och fasen. Pulsen är en
 * FUNKTION AV TIDEN: varje tick räknas den för paketets visningsögonblick (info.visasMs) ur analysatorns klocka (frame.bpm och
 * frame.beatPhaseMs = slagens tid och intervall) - ingen trigger från band-ramen, inget eget slagindex, ingen egen klocka.
 * Effektens egna delar (samma värden som förut):
 *   LEAD OCH STIGNING  cal.beatLeadMs / onsetRiseMs, med FADE IN UR TEMPOT (onsetRiseK, ägaren 11-12): stigtiden = K × slaget, aldrig
 *                      under onsetRiseMs, i 4 ms-steg; leaden följer med (lead = beatLeadMs + 2 × ökningen, par-regeln lead = 2 × rise).
 *   FORMEN             heartbeat.ts pulseEnvelope: EMA-stigning, hållning riseHoldK × rise, fall med tau = fadeIntervalK × pulsintervallet
 *                      (fadeMode 2, fadeTauMin..Max). Pulsernas svansar staplas (största värdet av de senaste 8 slagen).
 *   FAS                ANDNING.fasMs (20 ms, förr PHASE_BIAS_MS i motorn): konsumentens offset mot klockan - klockans fas ligger 20 ms
 *                      sent mot Beat This! (bank, 136 låtar). En offset, ingen kopia av klockan.
 *   EFFEKTVAL          pulser per slag (cal.beatMultiplier >= 2, eller under cal.beatDoubleBelowBpm: en extra puls mitt i slaget, utan
 *                      accent) och accent på ettan (cal.barAccent > 1 på slag där (index + frame.barShift) % 4 = 0; analysatorns
 *                      rutnät står på ettan, barShift = 0 när ettan är känd, -1 annars).
 * Takten tappad: inga nya slag, den sista pulsen klingar ut med sin egen fade (11-10). Tystnad: pulsen nollas, och efter tystnaden
 * (eller när takten kommer tillbaka) börjar pulserna på slaget som pågår - inga svansar från slag som aldrig visades.
 */
export class AndningPuls {
  /** Pulsens värde denna tick (0,45 nominellt, 0,45 × accent på ettan). */
  varde = 0;
  /** Effektens stigtid och lead denna tick (ms). */
  riseMs = 0; leadMs = 0;
  /** Pulser per slag (1, eller 2 med dubbelpuls). */
  perSlag = 1;
  /** Antal pulser som börjat (status gridPulses). */
  antal = 0;
  private readonly ring = new Float64Array(256); private ringPos = 0;   // pulsstarterna (väggtid) för PC-analysens slagfas
  private golv = -Infinity;   // tidigaste pulsstart som räknas (sätts när takten kommer / efter tystnad)
  private harTakt = false;
  private senT = NaN; private senA = 0;   // senast startade pulsen: klingar ut när takten tappas
  private readonly p: PulseShapeParams = { riseMs: 0, riseHoldK: 0, fadeMode: 0, pulseIntervalMs: 0, shapeRel: 1, fadeEnergyCalm: 1, fadeEnergyIntense: 1, fadeTauMin: 0, fadeTauMax: 0, fadeIntervalK: 0 };

  /** Tystnad, paus, ny anslutning: pulsen börjar om. */
  nollstall(): void { this.varde = 0; this.golv = -Infinity; this.harTakt = false; this.senT = NaN; this.senA = 0; }
  /** Pulsstarter sedan sinceMs, kronologiskt (index.ts events.pulses). */
  pulser(sinceMs: number): number[] {
    const out: number[] = [];
    for (let i = 0; i < 256; i++) { const t = this.ring[i]; if (t >= sinceMs && t > 0) out.push(t); }
    return out.sort((a, b) => a - b);
  }
  /** Fasen i takten (0 = på slaget) vid nowMs med effektens lead, -1 utan takt (status, frame-inspelningen). */
  fas(info: LotusInfo, nowMs: number): number {
    if (!info.takt || !info.frame) return -1;
    const per = 60000 / info.bpm, since = nowMs - (info.frame.beatPhaseMs - ANDNING.fasMs) + this.leadMs;
    return (((since % per) + per) % per) / per;
  }
  private notera(t: number): void { this.ring[this.ringPos] = t; this.ringPos = (this.ringPos + 1) & 255; this.antal++; }

  steg(info: LotusInfo, tyst: boolean): number {
    const cal = info.cal, f = info.frame, takt = info.takt && f !== null;
    // FADE IN + LEAD ur tempot (förr dirigentens tempoFade i motorn).
    const b = cal.onsetRiseMs ?? 0, K = +cal.onsetRiseK || 0;
    this.riseMs = K > 0 && takt ? Math.max(b, Math.round(K * 60000 / info.bpm / 4) * 4) : b;
    this.leadMs = (cal.beatLeadMs ?? 0) + 2 * (this.riseMs - b);
    if (tyst) { this.nollstall(); return 0; }
    const p = this.p;
    p.riseMs = this.riseMs; p.riseHoldK = cal.onsetRiseHoldK ?? 2.0; p.fadeMode = cal.fadeMode ?? 0;
    p.fadeTauMin = cal.fadeTauMin ?? 0.12; p.fadeTauMax = cal.fadeTauMax ?? 1.2; p.fadeIntervalK = cal.fadeIntervalK ?? 0.35;
    const t = info.visasMs;
    if (!takt) {
      this.harTakt = false;
      this.varde = this.senT === this.senT ? pulseEnvelope(t - this.senT, this.senA, p) : 0;
      return this.varde;
    }
    const per = 60000 / info.bpm, ankare = f!.beatPhaseMs - ANDNING.fasMs, lead = this.leadMs;
    const mult = cal.beatMultiplier ?? 1, dbl = cal.beatDoubleBelowBpm ?? 105;
    this.perSlag = mult >= 2 || (dbl > 0 && info.bpm < dbl) ? 2 : 1;
    p.pulseIntervalMs = per / this.perSlag;
    const accent = cal.barAccent ?? 1, skift = f!.barShift ?? -1;
    const k0 = Math.floor((t + lead - ankare) / per);   // slaget vars puls pågår vid visningen
    if (!this.harTakt) { this.harTakt = true; this.golv = ankare + k0 * per - lead; }
    let v = this.senT === this.senT ? pulseEnvelope(t - this.senT, this.senA, p) : 0;
    this.nyT = -Infinity; this.nyA = 0; this.tol = per / 4; this.halv = p.pulseIntervalMs / 2;
    for (let k = k0; k > k0 - 8; k--) {
      const s = ankare + k * per - lead;
      if (s < this.golv - this.tol) break;
      const e = this.prova(s, pulseAmpFor(k, 0, accent, skift), t); if (e > v) v = e;
      if (this.perSlag === 2) { const eh = this.prova(s + per / 2, PULSE_NOMINAL, t); if (eh > v) v = eh; }
    }
    if (this.nyT > -Infinity && !(this.nyT <= this.senT)) { this.notera(this.nyT); this.senT = this.nyT; this.senA = this.nyA; }
    this.varde = v;
    return v;
  }
  private nyT = -Infinity; private nyA = 0; private tol = 0; private halv = 0;
  /** En pulsstart s ur klockan: dess värde vid visningen t, 0 om den inte har börjat, ligger före golvet eller är SAMMA puls som redan
   *  går (inom ett halvt pulsintervall från senT: klockan har rättat fasen - pulsen startas inte om, förr slagindexets uppgift). */
  private prova(s: number, a: number, t: number): number {
    if (s > t || s < this.golv - this.tol) return 0;
    if (this.senT === this.senT && Math.abs(s - this.senT) < this.halv) return 0;
    if (s > this.nyT) { this.nyT = s; this.nyA = a; }
    return pulseEnvelope(t - s, a, this.p);
  }
}

/**
 * STÄMNINGENS TAL (arenan stämning1, ägaren 11-30; slagens envelope för andning och nivå borttagen 12-01, hjärtslag formar ljuset):
 *   HÖRS PULSEN  basenergins sväng över horMs: under horLo syns ingen puls, över horHi full puls.
 *   VREDET       cal.mjukhet (0..1): fallets form glider fallHard..fallMjuk upp till 0,5 = BRYGGKVÄLL, och över 0,5 mot LUGN KVÄLL
 *                vid 1 (fallLugn; ljuset × (1 − ljusLugn) så att det inte blir ljusare av att falla mindre).
 *   KLOCKAN      toppMs: slagets topp mot klockslaget.
 *   KICKARNA     slagets längd utan takt: ett språng över kickSteg från dalen sedan förra kicken, högst en per kickAvstand × slaget;
 *                uteblir kicken räknas tiden vidare efter kickVakt × slaget.
 *   JÄMN KURVA   ljus = takets skala; hystPct = minsta vändning uppåt i lampans procent (2,5 %, syns aldrig som trappsteg).
 * takMs och takLugnMs läses inte sedan 12-01 (taket går upp direkt).
 */
/** Nivån ska ha legat under cal.tickEnergyFloor så här länge innan det räknas som tystnad (12-14). */
export const TYST_EFTER_MS = 1000;

/** TRÖGT VID LÅG VOLYM (12-14, ägaren: "är det lågt så är det ju bara bakgrundsmusik. Ökar jag volymen så är det för att lyssna";
 *  "trögt kan vara ökande när den går under 15"). trog = 0 från volym 15 och uppåt (som förut), stiger linjärt till 1 vid volym 5 och
 *  under. Vid trog 1 är hörbarheten × (1 − pulsMinus): klockans slag och ljudets lyft blir hälften så höga, ljuset ligger lugnare
 *  kring vilan. Fallet rörs inte (kärnans minFall 1,4 är redan golvet i lugn kväll), stigningen och leaden inte heller: toppen landar
 *  där den alltid gjort. TV-läget rörs inte. */
export const TROG_VOLYM = { fran: 15, full: 5, pulsMinus: 0.5, hystPct: 6 };

/** Takten räknas som säker efter ms i följd låst med tempot inom andel (12-14). */
export const TAKT_SAKER = { ms: 2000, andel: 0.05 };

export const STAMNING = {
  takMs: 400, toppMs: 15, kickSteg: 0.20, kickAvstand: 0.9, kickVakt: 1.15,
  fallHard: 3.5, fallMjuk: 1.2,
  fallLugn: 0.4, takLugnMs: 400, ljusLugn: 0.15,
  ljus: 1.2, hystPct: 2.5,
};

/** INGEN SKILLNAD MELLAN LÅTENS DELAR (ägaren 11-30 i källaren: "i källaren behöver effekten inte köra refräng" och "i refräng kom
 *  dynamik, så kör bara den i effekten"): effekten beter sig alltid som i refrängen, och lotus
 *  bryr sig bara om takt och energi ("vi skulle ju inte bry oss om vers eller inte i lotus"). Energin = frame.bassEnergy och bärs av
 *  heartbeat. Borta: basens partinivå (bassLevel), sektionsdynamiken mot refrängen (sectionLevelVsHighDb), förvarningen före refrängen (expectHighInMs) och sektionstabellen
 *  ur låtminnet (tak och pulsdjup per del). */
/**
 * UPPSPELNING: låtens EGEN energikurva driver taket (låtminnet). Offline är HELA låtens dynamik känd, så fönstret sätts mot låtens
 * egen 95-percentil - en gång, korrekt - i stället för att gissa taket ur de senaste sekunderna.
 *
 * DROPS UR MINNET, FYRADE I FÖRVÄG: realtidsanalysen upptäcker en drop först när energin redan stigit; med en tidslinje kan den
 * fyras FÖRE. 120 ms är samma värde som pi-dmx kommit fram till för samma sak.
 */
const DROP_PRE_MS = 120;
/**
 * FÖRVÄNTAN: med dropen känd i förväg kan ljuset BYGGA UPP mot den. Formen är den klassiska: en DIPP först, sedan en stigning -
 * utan dippen märks inte uppbyggnaden.
 *
 * PROVAT OCH BORTTAGET 2026-09-02: dubbla presentationstakten när det lagrade tempot var långsamt (78.9 -> 158). Den verkliga
 * orsaken till "blinkar inte" var sektionsbuggen (en låt vars enda sektion hette `intro` dämpades permanent), och dubblingen lade
 * varannan puls MELLAN slagen ("bara fladdrig"). Minnet lagrar det tempo modellen hittade slagen på - presentera i det.
 */
const BUILD_MS = 5000;   // ~4 takter i 120 BPM
const BUILD_DIP = 0.45;  // hur djupt det sjunker vid start
const BUILD_TOP = 0.35;  // hur högt det är precis före dropen

/** Diagnostikfälten TV-formen skriver (DiagSnapshot i diagnostik.ts). */
export interface EffektDiag { wlevel?: number; wdb?: number; wdbSlow?: number; anchorDb?: number }

export class LotusHeartbeat implements HeartbeatBlock<LotusInfo, DirigentVal, LotusLjus> {
  /** Nivån ut denna tick (diagnostiken energyForm). */
  form = 0;
  /** HJÄRTSLAG: vågen som formar ljuset. */
  readonly hjartslag = new Hjartslag();
  /** Klockans puls (SNABB), räknad här varje tick ur analysatorns klocka. */
  readonly puls = new AndningPuls();
  /** TAKTENS VIKT (0..1): in över cal.dirigentInMs när takten låser, ut över cal.dirigentUtMs när den tappas. Oklippt (diagnostiken). */
  private _taktW = 0;
  get effW(): number { return this._taktW; }
  // ── formen ──
  private _bassSm?: number;     // BASEN UR ANALYSATORN, utjämnad (lightRiseMs/lightSmoothMs)
  private _wlevelSm?: number;   // TV: asymmetrisk EMA av frekvensviktad nivå före dB-mappning
  private _wdbSlow?: number;    // TV: långsamt dB-ankare; följer uppåt tre gånger långsammare
  private _lastShape?: number;
  private _clipRunMs = 0;
  /** TV: ankaret följer med tau/10 fram till denna tid (play-start/anslutning). */
  ankareSnabbtTill = 0;
  /** Utjämnad form (steg 3), läses av pulsens energigrind i piEngine och /api/status. */
  shapeSm?: number;
  /** Attack/släpp-formen (steg 4), läses som reserv av pulsens energigrind och /api/status (energySm). */
  smoothed = 0;
  /** Steg 4 klampad 0..1 (diagnostiken shape). */
  shapeUt = 0;
  /** Effektens tystnad denna tick. */
  tyst = false;
  // ── taket och effekterna ──
  private readonly _psOut: PulseSplitOut = { p: 0, pn: 0, one: 0 };
  private _pbShape = 0;
  private _ceilMedel = 0;
  /** Taket som ljusvågen har nått (v5): vågen tonar upp till taket över slagets halva stigtid, ner följer den taket direkt. */
  private _takV = 0;
  /** Klockans slag som gäller nu (visningstid, ms; NaN = inget än). */
  private _slagStart = NaN;
  private _visT = NaN; private _formUt = -1; private _hDir = 0;   // jämna kurvan (j1): senaste visning, ljuset ut, riktningen
  private _kLo = 1; private _kSen = -1e12; private _kIntervall = 469; private _kVakt = NaN;   // kickarna: dalen sedan förra kicken, dess tid, intervallet, senaste räknade slaget
  /** Alltid 1 (ingen sektionsskala sedan 11-30), kvar för diagnostiken i show.ts. */
  readonly secScale = 1;
  dropIdx = 0;
  dropBoost = 0;
  // ── låtminnet (sätts vid låtbyte) ──
  private _parts: any[] | undefined;
  private _drops: any[] | undefined;
  private _pbEnergy: number[] | null = null;   // 0..255, 100 ms-raster
  private _pbRef = 0;                          // låtens 95-percentil

  private _taktSedan = NaN;    // när takten blev låst med nuvarande tempo (NaN = olåst)
  private _taktBpm = 0;
  private _underSedan = NaN;   // när nivån gick under tystnadsgrinden (NaN = över)
  constructor(private readonly periodMs: number, private readonly diag: EffektDiag) {}

  /** Effektens tystnad: ingångsnivån under cal.tickEnergyFloor är rumsbrus, inte musik (inte i klapp-läget).
   *  Kvar som nivågrind (inte frame.silent): analysatorns tystnad mäts på den AGC-utjämnade nivån mot en annan gräns, så
   *  ljuset skulle ändras - se LAGET.md 11-29. */
  tystnad(info: LotusInfo): boolean {
    const tickFloor = info.cal.tickEnergyFloor;
    const under = !info.klapp && tickFloor > 0 && info.level < tickFloor;
    // TYST FÖRST EFTER EN STUND (12-14, ägaren: fladder vid låg volym; mätt vol 8: grinden slog till 14 ggr/170 s mitt i lugna
    // partier, 0,2-0,5 s åt gången, ljuset -10..-25 pp). Nivån skiljer inte musik från maskinerna vid låg volym (pausat: bakgrund
    // p50 -50 dBFS, lugna partier -62..-55), varaktigheten gör det: låtbyten är tysta i sekunder, dippar i musiken kortare.
    if (!under) { this._underSedan = NaN; return false; }
    if (!(this._underSedan === this._underSedan)) this._underSedan = info.tickStart;
    return info.tickStart - this._underSedan >= TYST_EFTER_MS;
  }

  /** Ny session (play/anslutning): formen och pulsen börjar om. TV-ankaret behålls (09-21). */
  nollstallSession(): void { this._underSedan = NaN; this._taktSedan = NaN; this.hjartslag.nollstall(); this.puls.nollstall(); this._slagStart = NaN; this._kVakt = NaN; this._formUt = -1; this._hDir = 0; this.smoothed = 0; this._wlevelSm = undefined; this._bassSm = undefined; this.shapeSm = undefined; }
  /** Ny tickperiod/initiering (initOnsetBuffer). */
  nollstallForm(): void { this._wlevelSm = undefined; this._bassSm = undefined; this._wdbSlow = undefined; this.shapeSm = undefined; }
  sanera(): void {
    if (!Number.isFinite(this.smoothed)) this.smoothed = 0;
    if (!Number.isFinite(this._wlevelSm)) this._wlevelSm = undefined;
    if (!Number.isFinite(this._bassSm)) this._bassSm = undefined;
  }
  /** Låtbyte: nollställ låtminnets del; hit = minnesposten (null = okänd låt). */
  nyLat(hit: any | null): void {
    this._pbEnergy = null; this._pbRef = 0; this._pbShape = 0;
    this.dropIdx = 0; this.dropBoost = 0;
    this._parts = hit?.parts; this._drops = hit?.drops;
    if (!hit) return;
    // Referensnivå ur låtens EGEN fördelning (95-percentilen, inte maxvärdet).
    const e: number[] | undefined = hit.energy;
    if (e && e.length > 50) {
      const srt = [...e].sort((x, y) => x - y);
      this._pbRef = srt[Math.floor(srt.length * 0.95)] || 0;
      this._pbEnergy = this._pbRef > 0 ? e : null;
    } else { this._pbEnergy = null; this._pbRef = 0; }
  }

  steg(ljus: LotusLjus, pa: number, info: LotusInfo, _val: DirigentVal): LotusLjus {
    const cal = info.cal, P = this.periodMs;
    // ── 1. FORMEN ──
    let shape: number;
    if (!info.tv) {
      // BASEN UR ANALYSATORN: energin = frame.bassEnergy (basens tryck 0..1 mot frasens tak), utan partinivån sedan 11-30.
      // Uppgången (lightRiseMs) och utjämningen nedåt (lightSmoothMs) är effektens.
      const _fb = info.frame;
      const raw = _fb ? _fb.bassEnergy : 0;   // analysatorn ger 0 i tystnad; låtens energi, som heartbeat lägger på (11-30, ingen bassLevel)
      const downMs = Math.max(1, cal.lightSmoothMs ?? 60);
      const upMs = cal.lightRiseMs ?? 0;
      const rising = this._bassSm !== undefined && raw > this._bassSm;
      const aSm = rising && upMs <= 0 ? 1 : 1 - Math.exp(-P / (rising ? Math.max(1, upMs) : downMs));
      this._bassSm = this._bassSm === undefined ? raw : this._bassSm + (raw - this._bassSm) * aSm;
      shape = this._bassSm < 0 ? 0 : this._bassSm > 1 ? 1 : this._bassSm;
      this._lastShape = shape;
    } else {
      // TV-LÄGET: eget dB-fönster mot ett auto-ankare (TV_CAL_DEFAULTS: offset 12, fönster 10), på bandens nivå (FREKVENSVIKTAD:
      // bredbandssignalen är i praktiken en basmätare - mid/diskant bär ~3× mer).
      const bands = info.bands;
      const wlevelRaw = bands.midHiRms * (cal.lightHiWeight ?? 1.0)
                      + bands.bassRms  * (cal.lightBassWeight ?? 0.0);
      // AVBRUSA: kort EMA (~lightSmoothMs) tar bort frame-brus utan att sakta riktiga stegringar märkbart.
      const downMs = Math.max(1, cal.lightSmoothMs ?? 60);
      const upMs = cal.lightRiseMs ?? 0;
      const rising = this._wlevelSm !== undefined && wlevelRaw > this._wlevelSm;
      const aSm = rising && upMs <= 0 ? 1 : 1 - Math.exp(-P / (rising ? Math.max(1, upMs) : downMs));
      this._wlevelSm = this._wlevelSm === undefined
        ? wlevelRaw
        : this._wlevelSm + (wlevelRaw - this._wlevelSm) * aSm;
      const wlevel = this._wlevelSm;
      const wdb = 20 * Math.log10(Math.max(wlevel, 1e-4));
      let anchorDb = cal.anchorDb ?? -4;
      if ((cal.autoAnchor ?? 0) > 0) {
        // ANKARET SÄS BARA UR SIGNAL (2026-09-20): ingen uppdatering under tystnadsgränsen, första sådd = första ram med signal,
        // och ligger signalen > windowDb över ankaret (helt utanför fönstret) snäpper ankaret med tau/10.
        const tauMs = Math.max(1000, (cal.autoAnchorSec ?? 60) * 1000);
        const tickFloorA = cal.tickEnergyFloor ?? 0;
        const silentA = tickFloorA > 0 && info.level < tickFloorA;
        if (!silentA) {
          const anchorUp = this._wdbSlow !== undefined && wdb > this._wdbSlow;
          const winDb = Math.max(1, cal.windowDb ?? 18);
          // SNABBT LÄGE (09-21): signalen helt utanför fönstret åt NÅGOT håll, eller första 20 s efter play-start/anslutning.
          const farAbove = this._wdbSlow !== undefined && wdb - this._wdbSlow > winDb;
          const farBelow = this._wdbSlow !== undefined && this._wdbSlow - wdb > winDb;
          // Klippt (>= 98 %) eller släckt (<= 2 %) i > 10 s i sträck = volymen har bytts: följ snabbt tills vi är i fönstret igen.
          const prevShape = this._lastShape ?? 0.5;
          if (prevShape >= 0.98 || prevShape <= 0.02) { this._clipRunMs += P; if (this._clipRunMs > 10_000) this.ankareSnabbtTill = Date.now() + 5_000; }
          else this._clipRunMs = 0;
          const fast = farAbove || farBelow || Date.now() < this.ankareSnabbtTill;
          const anchorAlpha = 1 - Math.exp(-P / (fast ? tauMs / 10 : anchorUp ? tauMs * 3 : tauMs));
          this._wdbSlow = this._wdbSlow === undefined ? wdb : this._wdbSlow + anchorAlpha * (wdb - this._wdbSlow);
        }
        anchorDb = (this._wdbSlow ?? wdb) + (cal.anchorOffsetDb ?? 4);
        this.diag.wdbSlow = this._wdbSlow;
        this.diag.anchorDb = anchorDb;
      }
      // FAST dB-fönster; auto-ankaret följer långsamt så sektionsdynamiken bevaras.
      const windowDb = Math.max(1, cal.windowDb ?? 18);
      shape = (wdb - (anchorDb - windowDb)) / windowDb;
      shape = shape < 0 ? 0 : shape > 1 ? 1 : shape;
      this._lastShape = shape;
      this.diag.wlevel = wlevel; this.diag.wdb = wdb;
    }

    // ── 2. TYSTNAD: rumsbrus -> formen 0 ──
    const tyst = this.tystnad(info);
    this.tyst = tyst;
    if (tyst) shape = 0;

    // ── 3. UTJÄMNING (formen uppdateras ~15 Hz medan motorn renderar ~57-75 Hz: stora hopp fördelas över flera ticks) ──
    const shapeUpMs = cal.shapeSmoothUpMs ?? 300;
    const shapeDownMs = cal.shapeSmoothDownMs ?? 120;
    if (shapeUpMs > 0 || shapeDownMs > 0) {
      if (this.shapeSm === undefined) this.shapeSm = shape;
      else {
        const shapeMs = shape > this.shapeSm ? shapeUpMs : shapeDownMs;
        const shapeAlpha = shapeMs > 0 ? 1 - Math.exp(-P / shapeMs) : 1;
        this.shapeSm += shapeAlpha * (shape - this.shapeSm);
      }
      shape = this.shapeSm;
    }

    // ── 4. ATTACK/SLÄPP: snabb attack, mjuk logaritmisk release; tidsbaserad alfa (info.dtMs) så fade-takten är densamma när ticks hoppar ──
    const _eRatio = info.dtMs / 125;
    if (shape < this.smoothed) {
      const alpha = 1 - Math.pow(1 - cal.releaseAlpha, _eRatio);
      const _lo = 1e-4;
      const _c = this.smoothed < _lo ? _lo : this.smoothed;
      const _t = shape < _lo ? _lo : shape;
      this.smoothed = _c * Math.pow(_t / _c, alpha);
    } else {
      const alpha = 1 - Math.pow(1 - cal.attackAlpha, _eRatio);
      // MJUK attack vid låg energi (brus snäpper inte → inget flimmer), full SNAP vid hög energi.
      const _softFloor = cal.lowSoftFloor;
      const _softK = _softFloor + (1 - _softFloor) * Math.min(1, shape / 0.5);
      this.smoothed += alpha * _softK * (shape - this.smoothed);
    }
    let shapeSm = this.smoothed;
    if (shapeSm < 0) shapeSm = 0;
    if (shapeSm > 1) shapeSm = 1;
    this.shapeUt = shapeSm;

    // ── SNABB: klockans puls ur analysatorns klocka (nollas i tystnad) ──
    const puls = this.puls.steg(info, tyst);

    // ── 5. TAKET: takten är grunden, energin sätter taket (multiplikativt). Pulsen normeras mot sitt nominella mål 0,45:
    // pn = djupet inom taket, one = ettans överskott. ──
    const tickMs = info.tickMs || 18;
    const { one } = pulseSplit(0, puls, cal.barAccent ?? 1, this._psOut);
    // buildUp OCH ettan höjer TAKET (adderas inte ovanpå — då klampar de bort pulsen)
    const _f = info.frame;
    const bu = (_f && (_f as any).buildUp) ? (_f as any).buildUp : 0;
    // UPPSPELNING: taket ur låtens egen energikurva (låtminnet). Faller tillbaka på micen så fort klockan tappar.
    let shapeUse = shapeSm;
    if (this._pbEnergy) {
      const _p = info.pos();
      if (_p != null && _p >= 0) {
        // INTERPOLERA MELLAN FACKEN (kurvan har 100 ms upplösning; trappstegen syntes genom fönstret som fladder).
        const fi = _p / 100;
        const i = Math.floor(fi);
        if (i >= 0 && i + 1 < this._pbEnergy.length) {
          const fr = fi - i;
          const e0 = this._pbEnergy[i], e1 = this._pbEnergy[i + 1];
          const v = (e0 + (e1 - e0) * fr) / this._pbRef;
          const db = 20 * Math.log10(Math.max(v, 1e-4));
          const win = Math.max(1, cal.windowDb ?? 10);
          let sh = (db + win) / win;
          if (sh < 0) sh = 0; else if (sh > 1) sh = 1;
          // Egen tidskonstant (80 ms): signalen är redan slät och interpolerad.
          const a2 = Math.min(1, tickMs / 80);
          this._pbShape += (sh - this._pbShape) * a2;
          shapeUse = this._pbShape;
        }
      }
    }
    // TAKET (kedjan/puls.ts ceilingFrom): nivåform × uppbyggnad, ettan lyfter. Ingen sektionsdynamik (11-30).
    const ceil = ceilingFrom(shapeUse, bu, cal.buildUpGain ?? 0, one, cal.barAccentLift ?? 0.30, 0, 0, 1);

    // DROPS UR MINNET: fyras DROP_PRE_MS före sin tidpunkt. Index går bara framåt; hoppar positionen bakåt (seek) söks det om.
    const _drops = this._drops;
    if (_drops && _drops.length) {
      const _pos = info.pos();
      if (_pos != null) {
        if (this.dropIdx > 0 && _drops[this.dropIdx - 1] && _pos < _drops[this.dropIdx - 1].t - 2000) {
          this.dropIdx = 0;                       // spolat bakåt
          while (this.dropIdx < _drops.length && _drops[this.dropIdx].t + DROP_PRE_MS < _pos) this.dropIdx++;
        }
        while (this.dropIdx < _drops.length && _pos >= _drops[this.dropIdx].t - DROP_PRE_MS) {
          const _d = _drops[this.dropIdx++];
          // Bara om vi är NÄRA i tiden: en klocka som just hittat rätt får inte spela upp hela låtens drops på en gång.
          if (Math.abs(_pos - _d.t) < 1500) this.dropBoost = Math.max(this.dropBoost, _d.s ?? 0.5);
        }
      }
    }
    // FÖRVÄNTAN: bygg upp mot nästa drop (dipp först, stigning sedan).
    let _build = 1;
    if (_drops && this.dropIdx < _drops.length) {
      const _p2 = info.pos();
      if (_p2 != null) {
        const _dt = _drops[this.dropIdx].t - _p2;
        if (_dt > 0 && _dt < BUILD_MS) {
          const _u = 1 - _dt / BUILD_MS;      // 0 vid start, 1 vid dropen
          const _sh = _drops[this.dropIdx].s ?? 0.5;
          _build = 1 - BUILD_DIP * _sh * (1 - _u)
                     + BUILD_TOP * _sh * (_u * _u);
        }
      }
    }
    // Avklingning: ~350 ms till halva.
    if (this.dropBoost > 0) {
      this.dropBoost *= Math.exp(-tickMs / 500);
      if (this.dropBoost < 0.01) this.dropBoost = 0;
    }

    // ── 6. EFFEKTEN HJÄRTSLAG. ──
    // TAKTENS VIKT w (0..1): in över cal.dirigentInMs (0,3 s) när takten låser, ut över cal.dirigentUtMs (1,5 s) när den tappas.
    // Klockans slag gäller först när w nått hälften, så en takt som bara blinkar till tänder inga slag.
    // TAKTEN SÄKER (12-14, ägaren: fladder "mellan att den inte visste takten till att den visste den"; mätt efter ett låtbyte: låst/olåst
    // 12 gånger och tempot 86-150 BPM på 30 s). Klockan gäller först när takten varit låst TAKT_SAKER.ms i följd med tempot inom
    // TAKT_SAKER.andel; den släpps direkt när takten tappas, som förut.
    if (!info.takt) this._taktSedan = NaN;
    else if (!(this._taktSedan === this._taktSedan) || Math.abs(info.bpm - this._taktBpm) > TAKT_SAKER.andel * this._taktBpm) { this._taktSedan = info.visasMs; this._taktBpm = info.bpm; }
    const takt = info.takt && info.visasMs - this._taktSedan >= TAKT_SAKER.ms;
    { const _mal = takt ? 1 : 0, _ms = takt ? cal.dirigentInMs : cal.dirigentUtMs;
      this._taktW = +_ms > 0 ? this._taktW + (_mal - this._taktW) * glid(tickMs, _ms) : _mal; }
    const w = this._taktW < 0.001 ? 0 : this._taktW;
    // EFFEKTEN STYR NIVÅN SJÄLV OCH HOPPAR ÖVER HEARTBEAT (ägaren 11-30 i källaren: "Kanske bättre att effekten styr även nivån? och
    // skippar heartbeat"). Lotus bryr sig bara om takt och energi, inte om vers eller refräng.
    // VREDET (cal.mjukhet 0..1): upp till 0,5 bryggkväll (fallets form), över 0,5 mot lugn kväll (lugn = 0..1).
    const mj = Math.max(0, Math.min(1, +(cal.mjukhet ?? 0.5))), mh = Math.min(mj, 0.5), lugn = Math.max(0, 2 * mj - 1);
    // TAKET FÖLJER LÅTENS ENERGI (ägaren 11-30: "jag vill ju att taket skall följa låtens energi"; 12-01: "en är taket som skall
    // instant kunna gå upp och sjunker sedan sakta över flera sekunder. Nästa är hur lampan lyser och formar vågen"): upp direkt, ner
    // över ANDNING.slowMs (2,5 s), räknat från golvet (ANDNING.golv = släckt tak). Förväntan och dropen lyfter som förut.
    this._ceilMedel = (this._ceilMedel <= 0 || ceil >= this._ceilMedel) ? ceil : this._ceilMedel + (ceil - this._ceilMedel) * Math.min(1, tickMs / ANDNING.slowMs);
    let tak: number;
    { const _g = ANDNING.golv, _m = this._ceilMedel > _g ? (this._ceilMedel - _g) / (1 - _g) : 0;
      tak = Math.max(0.001, _m * _build * STAMNING.ljus * (1 - STAMNING.ljusLugn * lugn)); }
    if (this.dropBoost > 0) tak += this.dropBoost * (1 - tak);
    if (tak > 1) tak = 1; else if (tak < 0) tak = 0;
    // HÖRS PULSEN (ägaren: "hörs ingen puls vill jag inte se en puls men den skall ju fortfarande 'räkna' i bakgrunden"): basenergins
    // sväng (topp - dal), räknad i kärnan (hjartslag.ts horbarhet).
    const v = info.sonosVol, T = TROG_VOLYM;
    const trog = info.tv || !(v > 0) ? 0 : Math.max(0, Math.min(1, (T.fran - v) / (T.fran - T.full)));
    const hor0 = this.hjartslag.horbarhet(info.visasMs, _f ? _f.bassEnergy : 0), hor = tyst ? 0 : hor0 * (1 - T.pulsMinus * trog);
    // VREDET: fallets form (lugn = 0 ger exakt bryggkvällens värden).
    let kk = STAMNING.fallHard + (STAMNING.fallMjuk - STAMNING.fallHard) * mh;
    if (lugn > 0) kk += (STAMNING.fallLugn - kk) * lugn;
    const t = info.visasMs;
    // Slagets tider ur klockans puls (fade in och lead ur tempot) - toppen landar där den alltid gjort. Utan tempo: kickarnas intervall.
    const per = info.bpm > 40 ? 60000 / info.bpm : this._kIntervall;
    const H = this.puls.riseMs * (cal.onsetRiseHoldK ?? 2.0);
    // KLOCKANS SLAG: ett per klockslag (analysatorns klocka, ANDNING.fasMs). Utan takt eller i tystnad räknas tiden vidare.
    if (takt && _f && !tyst) {
      const ankare = _f.beatPhaseMs - ANDNING.fasMs, lead = this.puls.leadMs - STAMNING.toppMs;
      const sk = ankare + Math.floor((t + lead - ankare) / per) * per - lead;
      if (!(this._slagStart === this._slagStart) || sk - this._slagStart > per / 2) this._slagStart = sk;
    } else if (!(this._slagStart === this._slagStart) || t - this._slagStart > per) this._slagStart = t;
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
      } else if (!(this._kVakt === this._kVakt) || t - this._kVakt > STAMNING.kickVakt * per) { this._kSen = t; this._kVakt = t; }
    }
    // HJÄRTSLAG: klockans slag (bara med takt) och basens energi ur analysatorn.
    let form = this.hjartslag.steg(_f ? _f.bassEnergy : 0, w >= 0.5 && takt ? this._slagStart : NaN, 0, per, H, t, tickMs, this._takV, hor, kk, lugn, tyst);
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
        // Under volym TROG_VOLYM.fran gäller TROG_VOLYM.hystPct (12-14, ägaren: "B": små ryck mitt i fallet, 7 per s vid volym 8).
        const hyst = trog > 0 ? TROG_VOLYM.hystPct : STAMNING.hystPct;
        if (sg === this._hDir || sg < 0 || Math.abs(d) * 95 >= hyst) this._hDir = sg; else form = this._formUt;
      }
    }
    this._visT = t; this._formUt = form;
    const energi = tak;

    // LÄGG PÅ: effektens fulla ljus × (taket × vågen). pa = 1 ger exakt form; pa = 0 släpper effektens ljus orört förbi.
    const f = ljus.form * (1 - pa + pa * form);
    ljus.form = f; ljus.energi = energi; ljus.tyst = tyst; ljus.takt = w; this.form = f;
    return ljus;
  }
}
