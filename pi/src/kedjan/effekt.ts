/**
 * EFFEKT (lotus, ritningen 2026-11-29): ALLT som formar ljuset ur analysatorns information ligger här - ägaren: "Information om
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
 *   6. EFFEKTERNA NIVA / ANDNING, övergången w glider mot dirigentens val. Ut: ljuset (0..1) och heartbeat (andel på).
 * PULSEN (SNABB, andningens egen sedan 11-30, se AndningPuls): en funktion av tiden ur analysatorns klocka plus effektens lead och form.
 *
 * HEARTBEAT PÅ/AV PER EFFEKT (ägaren: "effekten får stänga av den"): båda effekterna hoppar över (11-30)
 * (standard på). Ut-värdet heartbeat = 1 − (summan av vikterna för effekter med heartbeat av), alltså exakt 1 när alla är på.
 */
import { ceilingFrom, pulseSplit, pulseEnvelope, pulseAmpFor, PULSE_NOMINAL, type PulseSplitOut, type PulseShapeParams } from '../heartbeat/heartbeat.js';
import type { EffektBlock, EffektUt } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal, EffektVal, Nyckel } from './dirigent.js';

/** Ljuset genom lotus-kedjan: formen 0..1, effektens tystnad (output låter färg-tilten vila i tystnad) och hur stor del av ljuset
 *  som kommer från takteffekterna (heartbeatets fall väljs ur den). */
/** form = effektens fulla ljus (0..1, utan låtens energi), energi = låtens energi just nu (0..1), som HEARTBEAT lägger på. */
export interface LotusLjus { form: number; energi: number; tyst: boolean; takt: number }

/**
 * LOTUS EFFEKTER - listan dirigenten väljer ur, med nycklar (ägaren 11-29: "nivå och andning kan ju finnas kvar, och det kan ju
 * dirigenten enkelt köra med nycklar. att andning är fallback, nivå låses upp"). REFRANG är borttagen (11-29).
 *   NIVA     låses upp av nyckeln 'ingen takt': analysatorns klocka har inget tempo (hasBeat falskt, det API:t kallar locked) -
 *            samma villkor som förut. Takt = hasBeat, inte konfidensen: den dippade till 0,2 i källaren och växlade effekten 4 ggr / 3 min (11-10).
 *   ANDNING  reserven (tom knippa): gäller när ingen annan effekt är upplåst, alltså när takten finns - samma som förut.
 * Andning utan takt: klockans puls klingar ut (inga nya slag utan tempo) och andningen står på taket × (1 − djup); det händer bara
 * under glidningen (dirigentUtMs 1,5 s) när nivå tar över, precis som förut.
 */
export type LotusEffektNamn = 'niva' | 'andning';
export const NYCKEL_INGEN_TAKT: Nyckel<LotusInfo> = { namn: 'ingen takt', villkor: (i: LotusInfo): boolean => !i.takt, hallMs: 0 };
export const LOTUS_EFFEKTER: ReadonlyArray<EffektVal<LotusInfo> & { namn: LotusEffektNamn }> = [
  { namn: 'niva', knippa: [NYCKEL_INGEN_TAKT] },
  { namn: 'andning', knippa: [] },
];

/** Övergångens glidning per tick mot målet över ms (ms <= ticket eller ogiltigt = direkt). */
export const glid = (tickMs: number, ms: number): number => Math.min(1, tickMs / Math.max(tickMs, +ms || 0));

/**
 * HEARTBEATETS FALL (lotus-inställningen till kedjan/heartbeat.ts, förr "EFFEKTENS FALL" i energyStep, ordagrant): cal.effektFallMs
 * gäller fullt upp till 80 BPM och glider linjärt till 0 vid cal.fallTopBpm (ägaren 11-12: 'under 80 mjukare, 80-100 lite
 * snabbare, 100-120 ännu snabbare'). Vikten är övergångens (ljus.takt), så en kort lucka i takten ändrar inget; NIVA har inget
 * tempo och får kurvans MITT (halva).
 */
export const heartbeatFallMs = (ljus: LotusLjus, info: LotusInfo): number => {
  const cal = info.cal, w = ljus.takt;
  return (+cal.effektFallMs || 0) * ((1 - w) * 0.5 + w * (1 - Math.max(0, Math.min(1, (info.bpm - 80) / Math.max(1, (+cal.fallTopBpm || 120) - 80)))));
};

/** Effekt NIVA: fullt ljus (1); låtens energi läggs på av heartbeat (11-30). Ingen puls. */
/** Effekt ANDNING I TAKT (11-10): klockans puls med fast djup på FRASENS tak (glidande över slowMs, aldrig per slag, så lugna/starka
 *  partier syns utan flimmer). Ingen nivå per slag, förväntan eller drop ovanpå.
 *  11-11 SNABBT UPP (ägaren: "har det varit tyst och en punch kommer så syns inte det"): taket stiger över uppMs, faller som förut
 *  över slowMs. Mätt live: fönstret (shape) tillbaka på 0,5 s efter tystnad, ljuset på 90 % först efter 4,3-5,7 s. */
export const ANDNING = { medelMs: 1000, golv: 0.45, uppMs: 200, slowMs: 2500, fasMs: 20 };
export const effektAndning = (tak: number, djup: number, pn: number): number => tak * ((1 - djup) + djup * pn);
/**
 * PULSEN I EFFEKTEN ANDNING (ägaren 11-30 "Starta"; förr gridpulsen i piEngine: band-ramens krok + ppTick/PulseTrack). Pulsen är en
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

export class LotusEffekt implements EffektBlock<LotusInfo, DirigentVal, LotusLjus> {
  private readonly ut: EffektUt<LotusLjus> = { ljus: { form: 0, energi: 0, tyst: false, takt: 0 }, heartbeat: 1 };
  /** Andningens puls (SNABB), räknad här varje tick ur analysatorns klocka. */
  readonly puls = new AndningPuls();
  // ── övergången mellan effekterna (glider, så sista pulsen klingar ut i stället för att klippas) ──
  /** Vikten mot andningen (niva 0 .. andning 1) över cal.dirigentInMs/UtMs, oklippt. */
  effW = 0;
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
  private _effCeil = 0;
  private _ceilMedel = 0;
  private _nHi = -1; private _nLo = 0; private _nPn = 0;   // nivåns energipuls: kickarnas spann och pulsens fall
  /** Alltid 1 (ingen sektionsskala sedan 11-30), kvar för diagnostiken i show.ts. */
  readonly secScale = 1;
  dropIdx = 0;
  dropBoost = 0;
  // ── låtminnet (sätts vid låtbyte) ──
  private _parts: any[] | undefined;
  private _drops: any[] | undefined;
  private _pbEnergy: number[] | null = null;   // 0..255, 100 ms-raster
  private _pbRef = 0;                          // låtens 95-percentil

  constructor(private readonly periodMs: number, private readonly diag: EffektDiag) {}

  /** Effektens tystnad: ingångsnivån under cal.tickEnergyFloor är rumsbrus, inte musik (inte i klapp-läget).
   *  Kvar som nivågrind (inte frame.silent): analysatorns tystnad mäts på den AGC-utjämnade nivån mot en annan gräns, så
   *  ljuset skulle ändras - se LAGET.md 11-29. */
  tystnad(info: LotusInfo): boolean {
    const tickFloor = info.cal.tickEnergyFloor;
    return !info.klapp && tickFloor > 0 && info.level < tickFloor;
  }

  /** Ny session (play/anslutning): formen och pulsen börjar om. TV-ankaret behålls (09-21). */
  nollstallSession(): void { this.puls.nollstall(); this.smoothed = 0; this._wlevelSm = undefined; this._bassSm = undefined; this.shapeSm = undefined; }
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

  steg(info: LotusInfo, val: DirigentVal): EffektUt<LotusLjus> {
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

    // ── SNABB: andningens puls ur analysatorns klocka (nollas i tystnad) ──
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
    // TAKET (heartbeat/heartbeat.ts ceilingFrom): nivåform × uppbyggnad, ettan lyfter. Ingen sektionsdynamik (11-30).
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

    // ── 6. EFFEKTERNA. Övergången: dirigentens val glider in - w (niva 0 .. andning 1): andningen in över cal.dirigentInMs (0,3 s),
    // nivå in över cal.dirigentUtMs (1,5 s), som förut. ──
    const _mot = val.effekt === 'niva' ? 0 : 1;
    this.effW += (_mot - this.effW) * glid(tickMs, _mot ? cal.dirigentInMs : cal.dirigentUtMs);
    const w = this.effW < 0.001 ? 0 : this.effW;
    const pnEff = Math.min(1, puls / PULSE_NOMINAL);
    // ANDNING STYR NIVÅN SJÄLV OCH HOPPAR ÖVER HEARTBEAT (ägaren 11-30 i källaren: "den är lite fladdrig nu. Kanske bättre att
    // effekten styr även nivån? och skippar heartbeat, som vi sa innan när den är låst"). Andning: frasens tak (upp på uppMs, ner på
    // slowMs) × pulsen, nej-vägen förbi heartbeat. NIVÅ (ingen takt): fullt ljus, och heartbeat lägger på låtens energi (taket ×
    // förväntan, dropen lyfter mot 1). Lotus bryr sig bara om takt och energi, inte om vers eller refräng.
    // TAKET FÖLJER LÅTENS ENERGI (ägaren 11-30: "jag vill ju att taket skall följa låtens energi", "nu känns ljusets tak statiskt och
    // bara takten läggs på"): basens energi slår med varje kick, så taket följer dess MEDEL (ANDNING.medelMs), inte toppen - en
    // topphållning över 2,5 s stod nästan alltid högst upp. Medlet går upp på uppMs och ner högst på slowMs; förväntan och dropen
    // lyfter som förut.
    this._ceilMedel = this._ceilMedel <= 0 ? ceil : this._ceilMedel + (ceil - this._ceilMedel) * Math.min(1, tickMs / ANDNING.medelMs);
    // SPRIDNINGEN: basens energi rör sig mest mellan ~0,5 och ~0,8; taket räknas från golvet (ANDNING.golv = släckt tak) så att
    // låtens upp och ner syns i ljuset.
    { const _g = ANDNING.golv, _m = this._ceilMedel > _g ? (this._ceilMedel - _g) / (1 - _g) : 0;
      const _c = Math.max(0.001, _m * _build); this._effCeil = this._effCeil <= 0 ? _c : this._effCeil + (_c - this._effCeil) * Math.min(1, tickMs / (_c > this._effCeil ? ANDNING.uppMs : ANDNING.slowMs)); }
    let tak = this._effCeil;
    if (this.dropBoost > 0) tak += this.dropBoost * (1 - tak);
    if (tak > 1) tak = 1; else if (tak < 0) tak = 0;
    // NIVÅ (takten osäker = ren energi). Ägaren 11-30: "målet är ju att båda Andning och Nivå skall se så lika ut det bara går.
    // Ljusstyrke mässigt och fadning". Nivå har därför andningens form (samma tak, samma djup); bara pulsen kommer från energin i stället
    // för klockan: var basens energi ligger i kickarnas spann (topp/dal som följs på ANDNING.slowMs), med samma fall som andningens puls
    // (fadeIntervalK × slaget ur analysatorns tempo, fadeTauMin..Max). Ingen heartbeat.
    { const _kf = Math.exp(-tickMs / ANDNING.slowMs);
      if (this._nHi < 0) { this._nHi = ceil; this._nLo = ceil; }
      this._nHi = Math.max(ceil, this._nHi * _kf + ceil * (1 - _kf));
      this._nLo = Math.min(ceil, this._nLo * _kf + ceil * (1 - _kf));
      const _sp = this._nHi - this._nLo;
      const _pn = _sp > 0.02 ? Math.min(1, Math.max(0, (ceil - this._nLo) / _sp)) : 0.5;
      const _bpm = _f && _f.bpm > 40 ? _f.bpm : 128;
      const _tauS = Math.max(cal.fadeTauMin ?? 0.12, Math.min(cal.fadeTauMax ?? 1.2, (cal.fadeIntervalK ?? 1.5) * 60 / _bpm));
      this._nPn = Math.max(_pn, this._nPn * Math.exp(-tickMs / (_tauS * 1000))); }
    const form = w * effektAndning(tak, info.tc.beatDepth, pnEff) + (1 - w) * effektAndning(tak, info.tc.beatDepth, this._nPn);
    const energi = tak;

    // HEARTBEAT: båda effekterna hoppar över (nej-vägen); effekten styr nivån själv.
    const av = 1;
    const ut = this.ut;
    ut.ljus.form = form; ut.ljus.energi = energi; ut.ljus.tyst = tyst; ut.ljus.takt = w;
    ut.heartbeat = 1 - av;
    return ut;
  }
}
