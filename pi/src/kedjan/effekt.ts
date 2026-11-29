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
 *   6. EFFEKTERNA NIVA / ANDNING / REFRANG viktade med dirigentens w och r. Ut: ljuset (0..1) och heartbeat (andel på).
 *
 * HEARTBEAT PÅ/AV PER EFFEKT (ägaren: "effekten får stänga av den"): cal.heartbeatAndning / heartbeatRefrang / heartbeatNiva
 * (standard på). Ut-värdet heartbeat = 1 − (summan av vikterna för effekter med heartbeat av), alltså exakt 1 när alla är på.
 */
import { ceilingFrom, composeEnergy, pulseSplit, PULSE_NOMINAL, type PulseSplitOut } from '../heartbeat/heartbeat.js';
import type { EffektBlock, EffektUt } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal, EffektVal } from './dirigent.js';

/** Ljuset genom lotus-kedjan: formen 0..1, effektens tystnad (output låter färg-tilten vila i tystnad) och hur stor del av ljuset
 *  som kommer från takteffekterna (heartbeatets fall väljs ur den). */
export interface LotusLjus { form: number; tyst: boolean; takt: number }

/**
 * LOTUS EFFEKTER (ägaren 11-11: 'varför inte köra dirigent på lotus också? och två effekter bara?', steg två samma dag) - listan
 * dirigenten väljer ur, i prioritetsordning. Reglerna (förr hårdkodade i dirigenten): takt + sektion 'high' (refräng/drop) ->
 * REFRANG, takt -> ANDNING, annars NIVA. Takt = analysatorns klocka har tempo (hasBeat, det API:t kallar locked), inte konfidensen:
 * den dippade till 0,2 i källaren och växlade effekten 4 ggr / 3 min (11-10).
 */
export type LotusEffektNamn = 'niva' | 'andning' | 'refrang';
export const LOTUS_EFFEKTER: ReadonlyArray<EffektVal<LotusInfo> & { namn: LotusEffektNamn }> = [
  { namn: 'refrang', passar: (i: LotusInfo): boolean => i.takt && (i.frame?.section ?? '') === 'high' },
  { namn: 'andning', passar: (i: LotusInfo): boolean => i.takt },
  { namn: 'niva', passar: (): boolean => true },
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

/** Effekt NIVA: ljuset följer musikens styrka (tak × sektionsskala × förväntan, dropen lyfter mot 1). Ingen puls. */
export const effektNiva = (ceil: number, secScale: number, build: number, dropBoost: number): number => composeEnergy(ceil, secScale, build, 0, 0, dropBoost);
/** Effekt ANDNING I TAKT (11-10): klockans puls med fast djup på FRASENS tak (glidande över slowMs, aldrig per slag, så lugna/starka
 *  partier syns utan flimmer). Ingen nivå per slag, förväntan eller drop ovanpå.
 *  11-11 SNABBT UPP (ägaren: "har det varit tyst och en punch kommer så syns inte det"): taket stiger över uppMs, faller som förut
 *  över slowMs. Mätt live: fönstret (shape) tillbaka på 0,5 s efter tystnad, ljuset på 90 % först efter 4,3-5,7 s. */
export const ANDNING = { uppMs: 200, slowMs: 2500 };
export const effektAndning = (tak: number, djup: number, pn: number): number => tak * ((1 - djup) + djup * pn);
/** Effekt REFRANG: samma klockpuls, men slaget går fullt ut - fullt djup (inget golv under pulsen) och toppen lyft till frasens tak
 *  (lyft: klockpulsen toppar mätt på ~0,87 av nominell). Taket är FRASENS (samma som andningen), inte 1: analysatorn håller kvar
 *  'high' genom tysta partier (mätt 11-11: 12 s med fönstret på 0 och ljuset på 31-34 %), där ska refrängen inte pulsa på 100 %.
 *  In över cal.refrangInMs (första refrängslaget tar), ut över cal.refrangUtMs (standard = andningens tak faller, 2500). */
export const REFRANG = { lyft: 1.15 };
export const effektRefrang = (tak: number, pn: number): number => tak * Math.min(1, pn * REFRANG.lyft);
/** Sektionsminnets konsumenter (2026-09-21): förvarning före refräng och dynamik mot låtens egen refräng. */
const EXPECT_LIFT_MS = Math.max(0, Number(process.env.LOTUS_EXPECT_LIFT_MS ?? 3000) || 0);
const SECTION_DYN_DB = Math.max(0, Number(process.env.LOTUS_SECTION_DYN_DB ?? 12) || 0);
const SECTION_DYN_FLOOR = Math.min(1, Math.max(0.1, Number(process.env.LOTUS_SECTION_DYN_FLOOR ?? 0.45) || 0.45));

/**
 * SEKTIONSBETEENDE. Vilket ljus varje del av en låt ska ha (låtminnet).
 * Tabellen kommer från ägarens egen tidigare kod (sectionLighting.ts): modellen säger VAD som börjar, tabellen vad ljuset gör.
 * scale = tak på ljusstyrkan, pulse = hur djupt takten får modulera.
 */
export const SECTION: Record<string, { scale: number; pulse: number }> = {
  intro:  { scale: 0.55, pulse: 0.45 },
  verse:  { scale: 0.75, pulse: 0.70 },
  chorus: { scale: 1.00, pulse: 1.00 },
  bridge: { scale: 0.65, pulse: 0.55 },
  break:  { scale: 0.40, pulse: 0.25 },
  inst:   { scale: 0.85, pulse: 0.85 },
  solo:   { scale: 0.90, pulse: 0.90 },
  outro:  { scale: 0.55, pulse: 0.45 },
};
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

/** Diagnostikfälten TV-formen skriver (piEngine:s DiagSnapshot). */
export interface EffektDiag { wlevel?: number; wdb?: number; wdbSlow?: number; anchorDb?: number }

export class LotusEffekt implements EffektBlock<LotusInfo, DirigentVal, LotusLjus> {
  private readonly ut: EffektUt<LotusLjus> = { ljus: { form: 0, tyst: false, takt: 0 }, heartbeat: 1 };
  // ── övergången mellan effekterna (glider, så sista pulsen klingar ut i stället för att klippas) ──
  /** Vikten mot takteffekterna (niva 0 .. andning/refrang 1) över cal.dirigentInMs/UtMs, oklippt. */
  effW = 0;
  /** Vikten mot refrängen inom taktsidan (andning 0 .. refrang 1) över cal.refrangInMs/UtMs, oklippt. */
  effR = 0;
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
  secScale = 1;
  private _secPulse = 1;
  dropIdx = 0;
  dropBoost = 0;
  // ── låtminnet (sätts vid låtbyte) ──
  private _parts: any[] | undefined;
  private _drops: any[] | undefined;
  private _secNormS = 1;
  private _secNormP = 1;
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

  /** Ny session (play/anslutning): formen börjar om. TV-ankaret behålls (09-21). */
  nollstallSession(): void { this.smoothed = 0; this._wlevelSm = undefined; this._bassSm = undefined; this.shapeSm = undefined; }
  /** Ny tickperiod/initiering (initOnsetBuffer). */
  nollstallForm(): void { this._wlevelSm = undefined; this._bassSm = undefined; this._wdbSlow = undefined; this.shapeSm = undefined; }
  sanera(): void {
    if (!Number.isFinite(this.smoothed)) this.smoothed = 0;
    if (!Number.isFinite(this._wlevelSm)) this._wlevelSm = undefined;
    if (!Number.isFinite(this._bassSm)) this._bassSm = undefined;
  }
  /** Låtbyte: nollställ låtminnets del; hit = minnesposten (null = okänd låt). */
  nyLat(hit: any | null): void {
    this.secScale = 1; this._secPulse = 1;
    this._secNormS = 1; this._secNormP = 1;
    this._pbEnergy = null; this._pbRef = 0; this._pbShape = 0;
    this.dropIdx = 0; this.dropBoost = 0;
    this._parts = hit?.parts; this._drops = hit?.drops;
    if (!hit) return;
    // NORMALISERA SEKTIONERNA MOT LÅTENS EGEN TOPP: tabellens värden är relativa; den starkaste sektionen ger fullt ljus.
    let mS = 0, mP = 0;
    for (const p of (hit.parts ?? [])) {
      const sp = SECTION[p.label];
      if (sp) { if (sp.scale > mS) mS = sp.scale; if (sp.pulse > mP) mP = sp.pulse; }
    }
    this._secNormS = mS > 0 ? 1 / mS : 1;
    this._secNormP = mP > 0 ? 1 / mP : 1;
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
      // BASEN UR ANALYSATORN (11-29): shape = frame.bassEnergy (basens tryck 0..1 mot frasens tak) × frame.bassLevel (partiets
      // bastak mot refrängens, 1 i refrängen). Samma storheter som DMX läser. Uppgången (lightRiseMs) och utjämningen nedåt
      // (lightSmoothMs) är effektens.
      const _fb = info.frame;
      const raw = _fb ? _fb.bassEnergy * _fb.bassLevel : 0;   // analysatorn ger 0 i tystnad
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

    // ── SNABB: pulsen ur taktklockan (rensas i tystnad) ──
    const puls = info.puls;
    puls.steg(tyst);

    // ── 5. TAKET: takten är grunden, energin sätter taket (multiplikativt). Pulsen normeras mot sitt nominella mål 0,45:
    // pn = djupet inom taket, one = ettans överskott. ──
    const tickMs = info.tickMs || 18;
    const { one } = pulseSplit(puls.boost, puls.pred, cal.barAccent ?? 1, this._psOut);
    // buildUp OCH ettan höjer TAKET (adderas inte ovanpå — då klampar de bort pulsen)
    const _f = info.frame;
    let bu = (_f && (_f as any).buildUp) ? (_f as any).buildUp : 0;
    // FÖRVARNING (2026-09-21, sektionsminnet): expectHighInMs = ms tills nästa refräng väntas; de sista EXPECT_LIFT_MS lyfts taket
    // som en riser så ljuset "gasar" IN i refrängen. LOTUS_EXPECT_LIFT_MS=0 = av.
    const _ex = _f ? ((_f as any).expectHighInMs ?? -1) : -1;
    if (EXPECT_LIFT_MS > 0 && _ex > 0 && _ex <= EXPECT_LIFT_MS) { const l = 1 - _ex / EXPECT_LIFT_MS; if (l > bu) bu = l; }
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
    // TAKET (heartbeat/heartbeat.ts ceilingFrom): nivåform × uppbyggnad, ettan lyfter, sedan SEKTIONSDYNAMIK (2026-09-21):
    // levelVsHighDb = blockets dB mot senaste refrängens medel - LÅTENS EGEN referens. Tystare än refrängen -> taket ×
    // (1 + dB/SECTION_DYN_DB), golv SECTION_DYN_FLOOR. 0 = av.
    const _lv = _f ? ((_f as any).sectionLevelVsHighDb ?? 0) : 0;
    const ceil = ceilingFrom(shapeUse, bu, cal.buildUpGain ?? 0, one, cal.barAccentLift ?? 0.30, _lv, SECTION_DYN_DB, SECTION_DYN_FLOOR);

    // SEKTIONSBETEENDE (låtminnet): kräver att vi VET var i låten vi är; annars tabellens neutrala 1/1.
    let _tgtScale = 1, _tgtPulse = 1;
    const _parts = this._parts;
    if (_parts && _parts.length) {
      const _pos = info.pos();
      if (_pos != null) {
        let _lab = '';
        for (let i = _parts.length - 1; i >= 0; i--) {
          if (_pos >= _parts[i].t) { _lab = _parts[i].label; break; }
        }
        const _sp = SECTION[_lab];
        if (_sp) {
          _tgtScale = Math.min(1, _sp.scale * this._secNormS);
          _tgtPulse = Math.min(1, _sp.pulse * this._secNormP);
        }
      }
    }
    // Glid, hoppa inte: ~2 s = ungefär en fras.
    const _secA = Math.min(1, tickMs / 2000);
    this.secScale += (_tgtScale - this.secScale) * _secA;
    this._secPulse += (_tgtPulse - this._secPulse) * _secA;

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

    // ── 6. EFFEKTERNA. Övergången: dirigentens val glider in - w (niva 0 .. takt 1) över cal.dirigentInMs/UtMs (0,3 s / 1,5 s),
    // r (andning 0 .. refräng 1) över cal.refrangInMs/UtMs. ──
    const _mot = val.effekt === 'niva' ? 0 : 1;
    this.effW += (_mot - this.effW) * glid(tickMs, _mot ? cal.dirigentInMs : cal.dirigentUtMs);
    const w = this.effW < 0.001 ? 0 : this.effW;
    const _motR = val.effekt === 'refrang' ? 1 : 0;
    this.effR += (_motR - this.effR) * glid(tickMs, _motR ? cal.refrangInMs : cal.refrangUtMs);
    const r = this.effR < 0.001 ? 0 : this.effR;
    // Pulsen läses ur båda vägarna (utan LOTUS_PULSE_PREDICT går rastret via onsetBoost).
    const pnEff = Math.min(1, Math.max(puls.pred, puls.boost) / PULSE_NOMINAL);
    { const _c = ceil * this.secScale; this._effCeil = this._effCeil <= 0 ? _c : this._effCeil + (_c - this._effCeil) * Math.min(1, tickMs / (_c > this._effCeil ? ANDNING.uppMs : ANDNING.slowMs)); }
    const energyForm = w * ((1 - r) * effektAndning(this._effCeil, info.tc.beatDepth * this._secPulse, pnEff) + r * effektRefrang(this._effCeil, pnEff))
      + (1 - w) * effektNiva(ceil, this.secScale, _build, this.dropBoost);

    // HEARTBEAT PÅ/AV: andelen av ljuset som kommer från effekter med heartbeat av (0 när alla är på -> heartbeat exakt 1).
    const av = (cal.heartbeatAndning === false ? w * (1 - r) : 0) + (cal.heartbeatRefrang === false ? w * r : 0) + (cal.heartbeatNiva === false ? 1 - w : 0);
    const ut = this.ut;
    ut.ljus.form = energyForm; ut.ljus.tyst = tyst; ut.ljus.takt = w;
    ut.heartbeat = 1 - av;
    return ut;
  }
}
