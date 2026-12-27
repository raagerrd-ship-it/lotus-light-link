/** DROP-DETEKTORN. Anteckningar: docs/analysator/analyserDrop.md */
import { env, sysEnv, stabilise, BODY_CEIL_DB_S, BODY_HIGH_MS, BODY_HIGH_DB,
  type Ser, type DropOut } from "./analyserFack.js";
import { BS } from "./split.js";

const P = BS.drop;   // platserna i storblocket
const BODY_RISE_DB = Number(env('BODY_RISE_DB') ?? 17);   // DROP-DETEKTOR
const BODY_GONE_MIN_MS = Number(env('BODY_GONE_MIN_MS') ?? 2000);   // breakdown-langd som kravs
const DROP_QUALITY_DB = Number(env('DROP_QUALITY_DB') ?? 3.5);   // HARD KVALITETSGRIND vid fyrningen
const DROP_RISE_LOW_DB = Number(env('DROP_RISE_LOW_DB') ?? 0);   // DROP_RISE_MIN
const DROP_UNDERPEAK_MIN = Number(env('DROP_UNDERPEAK_MIN') ?? 0);   // LUGN-SEKTIONS-GRIND
const MINI_SPACING_MS = Number(env('MINI_SPACING_MS') ?? 0);   // KICK-LAS
const DROP_TRACE = !!sysEnv('DROP_TRACE');

const BODY_GONE_DB = 5;
const BODY_PEAK_DB = 10;   // BRED onset-grind
const DROP_ARM_MS = 300;   // ARMERAT FONSTER
const BODY_FAST_S = 0.06;   // FYR-LAGG
const DROP_RISE_LOW_Q = 3;
const DROP_CALM_DB = 6;   // STRIKT INTRO
const DROP_CALM_BUILD = 0.25;
const DROP_CALM_Q = 1.5;
const DROP_CALM_RISE_DB = 8;
const MINI_RISE_DB = 10;
const MINI_PEAK_DB = 10;
const MINI_GAP_DB = 8;   // LUCKA_MINI: minidropens kick-lucka = flankens topp >= 8 dB under taket i >= MINI_TOPGONE_MS (dropens LUCKA: FLANK_GONE_DB)
const MINI_TOPGONE_MS = 250;   // en minidrop per kick-lucka: flankens topp >= FLANK_GONE_DB under taket så länge
const HI_VETO_DB = 0;   // diskanten (band 6, 2 s) minst så här mot sitt 30 s-medel när flanken landar, annars minidrop
const DROP_SHORT_MS = 4000;   // minsta drop-avstand nar dropen ESKALERAR
const DROP_LONG_MS = 20000;   // annars maste sa har lang tid ga
const DROP_ESCALATE_DB = 3;   // tatare drops maste vara TYDLIGT starkare for att fyra
const FLANK_GONE_DB = 10, FLANK_RISE_DB = 12, FLANK_HOLD_S = 0.6;   // FLANKENS FILTER
const LAND_RAW_DB = 0.5, LAND_RAW_MS = 20;   // LANDNING på anslaget: råa baskroppen (stor-FFT:n, utan 60 ms-enveloppen) inom 0,5 dB från taket i 20 ms
const LAND_PEAK_DB = 4;   // och inom 4 dB från sega toppen: taket sjunker i lugna partier, en ensam duns är ingen landning
const FULL_PEAK_DB = 1.5;   // men ett fullt drop kräver inom 1,5 dB från sega toppen, annars väntar dörren (minidropen tänds)
const FAR_OVER_DB = 10;   // långt över toppen
const WEAK_MS = 1000;   // så länge efter en för svag landning får basen nå dit, sedan är breaket förbrukat
const OVER_DB = 3;   // SLAGET ÖVER TOPPEN: basslaget så här över sega toppen efter ett break är dropen, direkt på slaget
const LJUD_MAX_S = 8;   // LJUD: tystnaden räknas bara de sista 8 s av breaket (en låtlucka längre bak = nya låtens intro är breaket)
const FLANK_SILENT_LV = 0.005, SVACKA_DB = 6, SVACKA_S = 2;   // SVACKAN: toppen >= SVACKA_DB under taket i >= SVACKA_S
const BUILD_SPACING_MS = 3000;   // UPPBYGGNADEN börjar när basen dras ur (kick-luckan), högst en gång per 3 s
const TOPP_DB = 5;   // taket (0,15 dB/s) högst så här under sega toppen (0,04 dB/s)
const SHOW_DROP_GAP_MS = 3000;   // spärr mellan full drops
const STOP_DROP_GAP_MS = 20000, STOP_FULL_DB = 1.2;   // ett kort stopp (under SVACKA_S) i en bas som nyss var full (taket så nära sega toppen) blir minidrop så länge efter förra dropen
const UPPB_BUILD = 0.25;   // UPPBYGGNAD-nyckeln: uppbyggnadens förlopp (buildUp) minst så här
const UPPB_HI_DB = 5, UPPB_RISE_DB = 2, UPPB_MID_S = 6, UPPB_GROOVE_MS = 5000;   // UPPBYGGNADEN: diskanten >= 5 dB över 30 s-medlet OCH stiger (2 s >= 2 dB över 6 s), basen obruten >= 5 s
const MINI_BACK_MIN_MS = 250, MINI_BACK_MAX_MS = 2000;   // MINIDROP EFTER ENERGIN: tidigast/senast efter lyftet
const NEAR_RISE_DB = 10, NEAR_DIP_DB = 8, LIFT_DB = 10, STOP_MINI_S = 0.6;   // LYFT/NÄSTAN-DROP/STOPP
const NEAR_HOLD_N = 20;   // NÄSTAN-DROPEN ÄR EN HÄNDELSE: dippen ska hålla ~1 slag (20 prov à ~25 ms): golvet = lägsta av toppen över 500 ms, inte dalen mellan två kickar

// NYCKLARNA: en rad per nyckel = bit, villkoret (i keysStep) och hålltiden i ms (nyckeln hålls så länge efter att villkoret senast gällde).
export const K = {
  LUCKA: 0, LYFT: 1, HOGT: 2, AKTIV: 3, UNDER: 4, SVACKA: 5, LANDNING: 6, STIGNING: 7,
  LJUD: 8, DISKANT: 9, SPARR: 10, TOPP: 11, UPPBYGGNAD: 12, LUCKA_MINI: 13
} as const;
const HOLD_MS = [
  4000,                  // LUCKA     kick-luckan: flankens topp >= FLANK_GONE_DB under taket i >= MINI_TOPGONE_MS
  0,                     // LYFT      baskroppen >= MINI_RISE_DB över sitt 0,5 s-minimum
  0,                     // HOGT      baskroppen inom MINI_PEAK_DB från sega toppen
  30000,                 // AKTIV     musik i > 2 s (hålls över breaket: tystnaden i breaket nollar activeMs)
  0,                     // UNDER     inte i taket: >= DROP_UNDERPEAK_MIN under sega toppen
  3000,                  // SVACKA    breaket: toppen >= SVACKA_DB under taket i >= SVACKA_S, ELLER uppbyggnaden (diskanten stiger över obruten bas) (hålls 3 s: fillet/luckan före landningen)
  0,                     // LANDNING  anslaget: råa baskroppen inom LAND_RAW_DB från taket och LAND_PEAK_DB från sega toppen i LAND_RAW_MS (en sen landning blir minidrop)
  0,                     // STIGNING  >= FLANK_RISE_DB över 0,5 s-minimum (i ramen, inte i knippan)
  0,                     // LJUD      breaket inte helt tyst (låtlucka) de sista LJUD_MAX_S
  0,                     // DISKANT   diskanten (2 s) >= HI_VETO_DB mot sitt 30 s-medel
  0,                     // SPARR     >= SHOW_DROP_GAP_MS sedan förra drop, efter ett kort stopp i full bas STOP_DROP_GAP_MS
  0,                     // TOPP      taket högst TOPP_DB under sega toppen (basen har nyss varit full, inte ett lugnt parti)
  3000,                  // UPPBYGGNAD uppbyggnadens förlopp >= UPPB_BUILD (~0,9 s i knippan; hålls 3 s som SVACKA: luckan före landningen)
  4000,                  // LUCKA_MINI minidropens kick-lucka: flankens topp >= MINI_GAP_DB under taket i >= MINI_TOPGONE_MS
];
const B = (...k: number[]): number => k.reduce((m, i) => m | (1 << i), 0);
export const MINI_KEYS = B(K.LUCKA_MINI, K.LYFT, K.HOGT, K.AKTIV, K.UNDER);   // minidrop-knippan
export const DROP_KEYS = MINI_KEYS | B(K.LUCKA, K.SVACKA, K.LANDNING, K.LJUD, K.DISKANT, K.SPARR, K.TOPP);   // drop-knippan = minidropens + de stränga
export const DROP_UPP_KEYS = (DROP_KEYS & ~B(K.SVACKA)) | B(K.UPPBYGGNAD);   // drop efter uppbyggnad = drop-knippan med UPPBYGGNAD i stället för SVACKA
const OVER = B(K.TOPP, K.UNDER, K.LANDNING);   // det ett basslag över toppen själv bevisar
const FAR_OVER = OVER | B(K.LUCKA);   // och ett långt över toppen (lugnt parti före: taket så lågt att luckan inte syns)
const VETO = B(K.LJUD, K.DISKANT, K.SPARR);   // hålls allt utom en veto-nyckel är händelsen avgjord (svackan förbrukad)
// förutsättningarna: knippan väntar bara på landningen
export const MINI_NEAR = B(K.LUCKA_MINI, K.AKTIV);
export const DROP_NEAR = MINI_NEAR | B(K.LUCKA, K.SVACKA, K.LJUD, K.DISKANT, K.SPARR, K.TOPP);
export const DROP_UPP_NEAR = (DROP_NEAR & ~B(K.SVACKA)) | B(K.UPPBYGGNAD);

/** DET DROP LÄSER (workern). Inget annat går att nå. */
export interface DropReads {
  hop:      Ser<'L', 'hop', 'dtHop' | 'nowWall' | 'wallNow'>;
  section:  Ser<'L', 'section', 'section' | 'levelVsHighDb'>;   // sektionen direkt i workern
  spectrum: Ser<'L', 'spectrum', 'bandDbRaw' | 'bodyDb'>;
  level:    Ser<'L', 'level', 'activeMs' | 'lvlSmooth'>;
  riser:    Ser<'L', 'riser', 'buildUp'>;
}

export class DropDetector {
  private readonly hop: DropReads['hop'];
  private readonly spectrum: DropReads['spectrum'];
  private readonly level: DropReads['level'];
  private readonly riser: DropReads['riser'];
  private readonly section: DropReads['section'];
  constructor(reads: DropReads, private readonly out: DropOut) {   // läser: reads, lämnar ut: out
    this.hop = reads.hop;
    this.spectrum = reads.spectrum;
    this.level = reads.level;
    this.riser = reads.riser;
    this.section = reads.section;
    stabilise(this);
  }

  // BASKROPPEN
  private bodyReturnAt = 0;   // när basen kom tillbaka efter en lucka, 0 = ingen väntan
  private bodyEnv = -120;   // baskroppen, utjämnad 0,35 s
  private bodyFast = -120;   // samma, 60 ms
  private bodyCeil = -300;   // taket, sjunker BODY_CEIL_DB_S
  private bodyPeak = -300;   // sega toppen, sjunker 0,04 dB/s
  private bodyGoneSpanMs = 0;   // förra frånvarons längd

  // SLAM-KANDIDATEN: sektionens bevis, tänder ingen drop
  private slamRise = -0;   // förra kandidatens stigning (-0 = HeapNumber)
  private slamOnsetBefore = false;   // anslaget gällde redan förra hoppet

  // STIGNINGEN: bodyFast den senaste halva sekunden
  private riseHistory = new Float32Array(200);
  private riseHistoryPos = 0;
  private riseHistoryLen = 1;

  // FRÅNVARO OCH LUCKOR
  private bodyGoneMs = 0;   // hur länge basen varit borta
  private bodyGoneAt = -1e9;   // senast den varit borta nog länge
  private miniAt = -1e9;   // förra minidropen
  private gapMs = 0;   // dropens kick-lucka, längd nu
  private gapAt = -1e9;   // och när den senast gällde
  private miniGapMs = 0;   // minidropens kick-lucka, längd nu

  // SLAM-KANDIDATENS FÖNSTER
  private slamArmedTo = 0;   // öppet till
  private slamArmedAt = 0;   // öppnat
  private slamArmedEpisode = -1.5;   // frånvaron som öppnade det, en gång per frånvaro
  private bodyGoneEpisode = -1.5;   // den senaste frånvaron

  // BREAKET OCH FLANKEN
  private breakS = -0;   // breakets längd nu
  private breakSpanS = -0;   // förra breakets längd
  private breakQuietAt = -1e12;   // senast helt tyst
  private dropAt = -1e12;   // förra dropen
  private flankLow = -0;   // lägsta 0,5 s
  private flankTime = new Float64Array(1024);   // ring: tid
  private flankValue = new Float64Array(1024);   // ring: bodyFast
  private flankStart = 0;
  private flankCount = 0;

  // NÄSTAN-DROP OCH ENERGILYFT
  private nearStarted = false;
  private nearFast = -0;   // baskroppen, 0,12 s
  private nearNorm = -0;   // baskroppen, 8 s
  private nearFloor = 1e9;   // hållna golvet
  private liftCalm = -0;   // medel av de äldre 4 s
  private liftRise = -0;   // de senaste 0,6 s över det
  private liftHistory = new Float64Array(240);   // ring om 6 s, ett prov per 25 ms
  private liftHeld = new Float64Array(240);   // toppen över NEAR_HOLD_N prov
  private liftPos = 0;
  private liftCount = 0;
  private liftSampleAt = -1e12;

  // STOPPET
  private stopRunS = -0;   // hur länge basen legat nere

  // HÄNDELSERNA
  private flankTop = -0;   // flankens topp över FLANK_HOLD_S
  private miniEpisode = -1.5;   // minidropens senaste kick-lucka
  private miniEpisodeUsed = -2.5;   // den som redan gett drop eller minidrop

  // DISKANTEN
  private highFast = -120.5;   // 2 s
  private highNorm = -120.5;   // 30 s
  private highMid = -120.5;   // UPPB_MID_S

  // NYCKLARNA
  private gapEpisodeAt = -1.5e12;   // förra uppbyggnadens början
  private landRunMs = -0;   // hur länge baskroppen legat i taket
  private weakAt = -1e12;   // den för svaga landningen
  private fullRunMs = -0;   // hur länge baskroppen räckt till ett fullt drop
  private keyAt = new Float64Array(HOLD_MS.length).fill(-1e12);   // när nyckelns villkor senast gällde

  // MINIDROP EFTER ENERGIN
  private miniBackFast = -90.5;   // baskroppen, 30 ms
  private miniBackSlow = -90.5;   // baskroppen, 1 s
  private miniBackBefore = -90.5;   // nivån före lyftet
  private miniBackPeak = -200.5;   // toppen i fönstret
  private miniBackAt = -1e12;   // lyftet, fönstrets början
  private seenDemoted = 0;   // det som setts förra hoppet, för att hitta nya lyft
  private seenSpaced = 0;
  private seenStops = 0;
  private seenLift = false;
  private seenSection = '';

  /** Drop-detektionen. */
  dropStep(): void {
    const now = this.hop.nowWall;
    const body = this.spectrum.bodyDb;
    const dt = this.hop.dtHop;
    // BASKROPP OCH DISKANT: envelopperna, taket och sega toppen
    this.bodyEnv += (body - this.bodyEnv) * Math.min(1, dt / 0.35);
    this.bodyFast += (body - this.bodyFast) * Math.min(1, dt / BODY_FAST_S);
    const bodyPeek = this.bodyFast;
    this.bodyCeil = Math.max(this.bodyEnv, this.bodyCeil - dt * BODY_CEIL_DB_S);
    this.bodyPeak = Math.max(this.bodyEnv, this.bodyPeak - dt * 0.04);
    this.out.bodyUnderDb = this.bodyCeil - this.bodyEnv;
    {
      const high = this.spectrum.bandDbRaw[6];
      if (this.highNorm < -120) {
        this.highFast = high;
        this.highNorm = high;
        this.highMid = high;
      }
      this.highFast += (high - this.highFast) * Math.min(1, dt / 2);
      this.highNorm += (this.highFast - this.highNorm) * Math.min(1, dt / 30);
      this.highMid += (this.highFast - this.highMid) * Math.min(1, dt / UPPB_MID_S);
    }
    this.flankStep(now, dt);
    this.liftStep(now, dt, body);

    // FRÅNVARO: hur länge basen varit borta, och när den kom tillbaka
    if (this.bodyEnv < this.bodyCeil - BODY_GONE_DB) {
      this.bodyGoneMs += dt * 1000;
      if (this.bodyGoneMs >= BODY_GONE_MIN_MS) {
        if (this.bodyGoneMs - dt * 1000 < BODY_GONE_MIN_MS) this.bodyGoneEpisode = now;
        this.bodyGoneAt = now;
      }
    } else {
      if (BODY_HIGH_MS > 0 && this.bodyGoneMs >= BODY_HIGH_MS) this.bodyReturnAt = now;
      if (this.bodyGoneMs > 0) this.bodyGoneSpanMs = this.bodyGoneMs;
      this.bodyGoneMs = 0;
      if (this.bodyReturnAt > 0) {
        if (now - this.bodyReturnAt > 2000) {
          this.bodyReturnAt = 0;
        } else if (this.bodyEnv >= this.bodyPeak - BODY_HIGH_DB) {
          this.out.secBodyRet++;
          this.bodyReturnAt = 0;
        }
      }
    }
    // STIGNING: baskroppen mot det lägsta den senaste halva sekunden
    const history = this.riseHistory;
    const size = history.length;
    const oldest = history[(this.riseHistoryPos + size - this.riseHistoryLen) % size];
    let riseFrom = oldest;
    {
      const pos = this.riseHistoryPos;
      const len = this.riseHistoryLen;
      let lowest = oldest;
      const tail = len < pos ? len : pos;
      for (let j = pos - tail; j < pos; j++) {
        const v = history[j];
        if (v < lowest) lowest = v;
      }
      for (let j = size - (len - tail); j < size; j++) {
        const v = history[j];
        if (v < lowest) lowest = v;
      }
      riseFrom = lowest;
    }
    const bodyRise = bodyPeek - riseFrom;
    history[this.riseHistoryPos] = this.bodyFast;
    this.riseHistoryPos = (this.riseHistoryPos + 1) % size;
    const want = Math.min(size - 1, Math.max(1, Math.round(0.5 / dt)));
    if (this.riseHistoryLen < want) this.riseHistoryLen++;
    const landsHigh = bodyPeek > this.bodyPeak - BODY_PEAK_DB;
    const riseOk = bodyRise > BODY_RISE_DB
      || (DROP_RISE_LOW_DB > 0 && bodyRise > DROP_RISE_LOW_DB && this.bodyPeak - bodyPeek < DROP_RISE_LOW_Q);
    const bodyOnset = riseOk && landsHigh && now - this.bodyGoneAt < 6000;

    // SLAM-KANDIDATENS FÖNSTER: öppnas av anslaget, en gång per frånvaro
    const sinceDrop = now - this.out.lastDropMs;
    const stronger = bodyRise > this.slamRise + DROP_ESCALATE_DB;
    const dropSpacingOk = sinceDrop > DROP_LONG_MS || (sinceDrop > DROP_SHORT_MS && stronger);

    const bodyOnsetEdge = bodyOnset && !this.slamOnsetBefore;
    this.slamOnsetBefore = bodyOnset;
    if (bodyOnsetEdge && this.bodyGoneEpisode !== this.slamArmedEpisode) {
      this.slamArmedTo = now + DROP_ARM_MS;
      this.slamArmedAt = now;
      this.slamArmedEpisode = this.bodyGoneEpisode;
    }
    const armed = bodyOnsetEdge || now < this.slamArmedTo;
    // KICK-LUCKOR OCH NYCKLAR: dropens och minidropens lucka, sedan dörrarna
    if (this.flankTop < this.bodyCeil - FLANK_GONE_DB) {
      this.gapMs += dt * 1000;
      if (this.gapMs >= MINI_TOPGONE_MS) {
        if (this.gapMs - dt * 1000 < MINI_TOPGONE_MS) {
          if (now - this.gapEpisodeAt >= BUILD_SPACING_MS) this.out.buildStartCount++;
          this.gapEpisodeAt = now;
        }
        this.gapAt = now;
      }
    } else {
      this.gapMs = 0;
    }
    // minidropens kick-lucka (händelsen)
    if (this.flankTop < this.bodyCeil - MINI_GAP_DB) {
      this.miniGapMs += dt * 1000;
      if (this.miniGapMs >= MINI_TOPGONE_MS && this.miniGapMs - dt * 1000 < MINI_TOPGONE_MS) this.miniEpisode = now;
    } else {
      this.miniGapMs = 0;
    }
    this.out.gap = this.gapMs >= MINI_TOPGONE_MS;   // kick-luckan just nu (uppbyggnaden läser)
    const newest = history[(this.riseHistoryPos + size - 1) % size];
    const riseFloor = newest < riseFrom ? newest : riseFrom;
    this.keysStep(now, bodyPeek, riseFloor);
    // SLAM-KANDIDATEN: håller anslaget för grindarna?
    const fullSlam = this.bodyPeak - bodyPeek < DROP_QUALITY_DB;
    if (DROP_TRACE && bodyOnsetEdge && !(dropSpacingOk && fullSlam)) {
      console.log(`[dropedge] rise ${bodyRise.toFixed(1)} underPeak ${(this.bodyPeak - this.bodyFast).toFixed(1)} fast ${this.bodyFast.toFixed(1)} peak ${this.bodyPeak.toFixed(1)} goneAgo ${((now - this.bodyGoneAt)/1000).toFixed(1)}s spacingOk ${dropSpacingOk} sinceDrop ${(sinceDrop/1000).toFixed(1)}s`);
    }
    const notAtCeil = DROP_UNDERPEAK_MIN <= 0 || this.bodyPeak - this.bodyFast >= DROP_UNDERPEAK_MIN;
    let fires = dropSpacingOk && armed && this.level.activeMs > 2000 && fullSlam && notAtCeil;
    const underPeak = this.bodyPeak - bodyPeek;
    if (fires) {
      const calm = (this.section.section === 'low' || this.section.section === 'intro') || this.section.levelVsHighDb <= -DROP_CALM_DB;
      let strong = this.riser.buildUp >= DROP_CALM_BUILD || underPeak < DROP_CALM_Q || bodyRise >= BODY_RISE_DB + DROP_CALM_RISE_DB;
      if (this.section.section === 'intro') strong = this.riser.buildUp >= DROP_CALM_BUILD;
      if (calm && !strong) {
        fires = false;
        if (DROP_TRACE && bodyOnsetEdge) {
          console.log(`[dropcalm] wall ${this.hop.wallNow()} NEKAD sect ${this.section.section} lvh ${this.section.levelVsHighDb.toFixed(1)} build ${this.riser.buildUp.toFixed(2)} underPeak ${underPeak.toFixed(1)} rise ${bodyRise.toFixed(1)}`);
        }
      }
    }
    if (fires) {   // slam-kandidaten: sektionens drop-evidens (dropCand), ingen egen dörr
      this.slamArmedTo = 0;
      this.out.dropCand++;
      this.out.lastDropMs = now;
      this.slamRise = bodyRise;
      console.log(`[dropfire] wall ${this.hop.wallNow()} rise ${bodyRise.toFixed(1)} fast ${this.bodyFast.toFixed(1)} peak ${this.bodyPeak.toFixed(1)} ceil ${this.bodyCeil.toFixed(1)} underPeak ${(this.bodyPeak - this.bodyFast).toFixed(1)} sinceDrop ${(sinceDrop/1000).toFixed(1)}s goneAgo ${((now - this.bodyGoneAt)/1000).toFixed(1)}s goneSpan ${(this.bodyGoneSpanMs/1000).toFixed(1)}s edgeAgo ${(now - this.slamArmedAt).toFixed(0)}ms`);
    }
    this.miniBackStep(now, dt, body);
  }

  private key(key: number, on: boolean, now: number): number {
    if (on) this.keyAt[key] = now;
    return on || now - this.keyAt[key] < HOLD_MS[key] ? 1 << key : 0;
  }

  /** NYCKLARNA OCH DÖRRARNA: varje hopp hålls nycklarna; en dörr öppnas när alla dess nycklar hålls, högst en gång per händelse. Drop vinner. */
  private keysStep(now: number, fast: number, riseFloor: number): void {
    const out = this.out;
    const bodyFast = this.bodyFast;
    const ceil = this.bodyCeil;
    const peak = this.bodyPeak;
    const spanS = this.breakS > 0 ? this.breakS : this.breakSpanS;
    const raw = Math.max(bodyFast, this.spectrum.bodyDb);
    this.landRunMs = raw > Math.max(ceil - LAND_RAW_DB, peak - LAND_PEAK_DB) ? this.landRunMs + this.hop.dtHop * 1000 : 0;
    this.fullRunMs = raw > Math.max(ceil - LAND_RAW_DB, peak - FULL_PEAK_DB) ? this.fullRunMs + this.hop.dtHop * 1000 : 0;
    const shortStop = spanS < SVACKA_S && peak - ceil < STOP_FULL_DB;
    const held = this.key(K.LUCKA, this.gapMs >= MINI_TOPGONE_MS, now)
      | this.key(K.LYFT, fast - riseFloor > MINI_RISE_DB, now)
      | this.key(K.HOGT, fast > peak - MINI_PEAK_DB, now)
      | this.key(K.AKTIV, this.level.activeMs > 2000, now)
      | this.key(K.UNDER, DROP_UNDERPEAK_MIN <= 0 || peak - fast >= DROP_UNDERPEAK_MIN, now)
      | this.key(K.SVACKA, this.breakS >= SVACKA_S
        || (this.highFast - this.highNorm >= UPPB_HI_DB && this.highFast - this.highMid >= UPPB_RISE_DB && now - this.gapAt >= UPPB_GROOVE_MS), now)
      | this.key(K.LANDNING, this.landRunMs >= LAND_RAW_MS, now)
      | this.key(K.STIGNING, bodyFast - this.flankLow >= FLANK_RISE_DB, now)
      | this.key(K.LJUD, now - this.breakQuietAt >= Math.min(spanS, LJUD_MAX_S) * 1000 + 500, now)
      | this.key(K.DISKANT, this.highFast - this.highNorm >= HI_VETO_DB, now)
      | this.key(K.SPARR, now - this.dropAt >= (shortStop ? STOP_DROP_GAP_MS : SHOW_DROP_GAP_MS), now)
      | this.key(K.TOPP, peak - ceil <= TOPP_DB, now)
      | this.key(K.UPPBYGGNAD, this.riser.buildUp >= UPPB_BUILD, now)
      | this.key(K.LUCKA_MINI, this.miniGapMs >= MINI_TOPGONE_MS, now);
    out.dropKeys = held;
    out.dropNear = ((held & MINI_NEAR) === MINI_NEAR ? 1 : 0)
      | ((held & DROP_NEAR) === DROP_NEAR || (held & DROP_UPP_NEAR) === DROP_UPP_NEAR ? 2 : 0);
    // två dörrar till drop: svackan eller uppbyggnaden
    const missBreak = DROP_KEYS & ~held;
    const missBuild = DROP_UPP_KEYS & ~held;
    let missing = (missBreak & ~VETO) === 0 ? missBreak : missBuild;
    const spaced = now - this.dropAt >= SHOW_DROP_GAP_MS;
    const proven = raw >= peak + FAR_OVER_DB ? FAR_OVER : raw >= peak + OVER_DB ? OVER : 0;
    if (proven && spaced && ((missBreak & ~proven) === 0 || (missBuild & ~proven) === 0)) {
      missing = 0;   // slaget över toppen bevisar TOPP, UNDER och LANDNING självt
    } else if (this.weakAt > 0) {   // en för svag landning väntar på att basen når toppen
      if (this.fullRunMs >= LAND_RAW_MS && spaced && this.highFast - this.highNorm >= HI_VETO_DB) {
        missing = 0;
      } else if (now - this.weakAt >= WEAK_MS) {
        this.weakAt = -1e12;
        this.keyAt[K.SVACKA] = -1e12;
        this.keyAt[K.UPPBYGGNAD] = -1e12;
        this.breakS = 0;
        this.breakSpanS = 0;
        missing |= 1 << K.LANDNING;
      } else {
        missing |= 1 << K.LANDNING;
      }
    } else if (missing === 0 && this.fullRunMs < LAND_RAW_MS) {
      this.weakAt = now;
      missing = 1 << K.LANDNING;
    }
    let drop = false;
    if ((missing & ~VETO) === 0) {   // DROP-DÖRREN (händelsen = breaket; avgjord här, svackan förbrukad)
      if (missing === 0) {
        this.dropAt = now;
        this.weakAt = -1e12;
        out.dropCount++;
        drop = true;
      } else if (missing & (1 << K.LJUD)) {
        if (DROP_TRACE) console.log(`[flank] ingen drop: helt tyst i breaket (latstart), break ${spanS.toFixed(1)} s`);
      } else if (missing & (1 << K.DISKANT)) {
        out.dropDemoted++;
      } else {
        out.dropSpaced++;
      }
      this.keyAt[K.SVACKA] = -1e12;
      this.keyAt[K.UPPBYGGNAD] = -1e12;
      this.breakS = 0;
      this.breakSpanS = 0;
    }
    if (this.miniEpisode === this.miniEpisodeUsed) return;   // MINIDROP-DÖRREN (händelsen = minidropens kick-lucka, MINI_GAP_DB)
    if (drop) {
      this.miniEpisodeUsed = this.miniEpisode;
    } else if (MINI_SPACING_MS > 0 && (held & MINI_KEYS) === MINI_KEYS
      && now - out.lastDropMs > MINI_SPACING_MS && now - this.miniAt > MINI_SPACING_MS) {
      out.miniDropCount++;
      this.miniAt = now;
      this.miniEpisodeUsed = this.miniEpisode;
      if (DROP_TRACE) {
        console.log(`[minidrop] wall ${this.hop.wallNow()} rise ${(fast - riseFloor).toFixed(1)} underPeak ${(peak - fast).toFixed(1)} goneAgo ${((now - this.gapAt)/1000).toFixed(1)}s`);
      }
    }
  }

  /** MINIDROP EFTER ENERGIN: ett lyft (spärrad/nedgraderad drop, stopp, energilyft, sektion -> high) öppnar ett fönster; dropMiniBack++ när
   *  baskroppen (30 ms) fallit under halva lyftet från nivån före (1 s-medel, fryst i fönstret). */
  private miniBackStep(now: number, dt: number, body: number): void {
    const out = this.out;
    const level = Math.max(-90, body);
    const section = this.section.section;
    const lift = out.liftDb > 0;
    this.miniBackFast += (level - this.miniBackFast) * Math.min(1, dt / 0.03);
    const event = out.dropDemoted !== this.seenDemoted || out.dropSpaced !== this.seenSpaced || out.stopCount !== this.seenStops
      || (lift && !this.seenLift)
      || (section === 'high' && this.seenSection !== '' && this.seenSection !== 'high');
    this.seenDemoted = out.dropDemoted;
    this.seenSpaced = out.dropSpaced;
    this.seenStops = out.stopCount;
    this.seenLift = lift;
    if (section !== '') this.seenSection = section;
    if (event) {
      this.miniBackAt = now;
      this.miniBackBefore = this.miniBackSlow;
      this.miniBackPeak = -200;
    }
    if (now - this.miniBackAt >= MINI_BACK_MAX_MS) {
      this.miniBackSlow += (level - this.miniBackSlow) * Math.min(1, dt / 1.0);
      return;
    }
    if (this.miniBackFast > this.miniBackPeak) this.miniBackPeak = this.miniBackFast;
    if (now - this.miniBackAt >= MINI_BACK_MIN_MS && this.miniBackFast < this.miniBackBefore + 0.5 * (this.miniBackPeak - this.miniBackBefore)) {
      out.dropMiniBack++;
      this.miniBackAt = -1e12;
    }
  }

  /** BRAKET PÅ FLANKENS FILTER: toppen (bodyFast över FLANK_HOLD_S), breakets längd, 0,5 s-minimumet och tystnaden. */
  private flankStep(now: number, dt: number): void {
    const size = 1024;
    const time = this.flankTime;
    const value = this.flankValue;
    const fast = this.bodyFast;
    const ceil = this.bodyCeil;
    if (this.flankCount === size) {
      this.flankStart = (this.flankStart + 1) & (size - 1);
      this.flankCount--;
    }
    {
      const slot = (this.flankStart + this.flankCount) & (size - 1);
      time[slot] = now;
      value[slot] = fast;
      this.flankCount++;
    }
    while (this.flankCount > 1 && now - time[this.flankStart] > FLANK_HOLD_S * 1000) {
      this.flankStart = (this.flankStart + 1) & (size - 1);
      this.flankCount--;
    }
    let top = -1e9;
    let low = 1e9;
    for (let q = 0; q < this.flankCount; q++) {
      const i = (this.flankStart + q) & (size - 1);
      if (value[i] > top) top = value[i];
      if (now - time[i] <= 500 && value[i] < low) low = value[i];
    }
    this.flankTop = top;
    this.flankLow = low;
    if (top < ceil - SVACKA_DB) {
      this.breakS += dt;
    } else {
      if (this.breakS > 0) this.breakSpanS = this.breakS;
      this.breakS = 0;
    }
    if (this.level.lvlSmooth <= FLANK_SILENT_LV) this.breakQuietAt = now;
  }

  /** NÄSTAN-DROP, ENERGILYFT, STOPP. */
  private liftStep(now: number, dt: number, body: number): void {
    const level = Math.max(-90, body);
    if (!this.nearStarted) {
      this.nearStarted = true;
      this.nearFast = level;
      this.nearNorm = level;
    }
    this.nearFast += (level - this.nearFast) * Math.min(1, dt / 0.12);
    this.nearNorm += (this.nearFast - this.nearNorm) * Math.min(1, dt / 8);
    const history = this.liftHistory;
    if (now - this.liftSampleAt >= 25) {
      this.liftSampleAt = now;
      history[this.liftPos] = this.nearFast;
      {
        let heldTop = -1e9;
        for (let q = 0, j = this.liftPos; q < NEAR_HOLD_N && q <= this.liftCount; q++) {
          if (history[j] > heldTop) heldTop = history[j];
          if (--j < 0) j = 239;
        }
        this.liftHeld[this.liftPos] = heldTop;
      }
      this.liftPos = (this.liftPos + 1) % 240;
      if (this.liftCount < 240) this.liftCount++;
      const count = this.liftCount;
      const start = this.liftPos - count + 240;
      let lowest = 1e9;
      for (let q = Math.max(0, count - 60), j = (start + q) % 240; q < count; q++) {
        const v = this.liftHeld[j];
        if (v < lowest) lowest = v;
        if (++j === 240) j = 0;
      }
      this.nearFloor = lowest;
      if (count >= 240) {
        let calmSum = 0;
        for (let q = 0, j = start % 240; q < 160; q++) {
          calmSum += history[j];
          if (++j === 240) j = 0;
        }
        let recentSum = 0;
        for (let q = count - 24, j = (start + q) % 240; q < count; q++) {
          recentSum += history[j];
          if (++j === 240) j = 0;
        }
        this.liftCalm = calmSum / 160;
        this.liftRise = recentSum / 24 - this.liftCalm;
      }
    }
    const floor = this.nearFloor;
    const rise = this.nearFast - floor;
    const dip = this.nearNorm - floor;
    const near = rise >= NEAR_RISE_DB && dip >= NEAR_DIP_DB && floor > -80 && this.nearFast >= this.nearNorm - 1;
    this.out.nearDropDb = near ? rise : 0;
    this.out.nearDipDb = near ? dip : 0;
    this.out.liftDb = this.liftCount >= 240 && this.liftCalm > -80 && this.liftRise >= LIFT_DB ? this.liftRise : 0;
    if (this.nearFast < this.nearNorm - 12) {
      this.stopRunS += dt;
    } else if (this.nearFast >= this.nearNorm - 1) {
      if (this.stopRunS >= STOP_MINI_S && this.stopRunS <= 3) {
        this.out.stopCount++;
        this.out.stopS = this.stopRunS;
      }
      this.stopRunS = 0;
    }
  }

  /** Transporten: workern packar dropens UT-fält i storblocket (fillStor), huvudtråden packar upp (pullBig). */
  pack(block: Float64Array): void {
    const out = this.out;
    block[P.dropCount] = out.dropCount;
    block[P.miniDropCount] = out.miniDropCount;
    block[P.buildStartCount] = out.buildStartCount;
    block[P.dropCand] = out.dropCand;
    block[P.bodyUnderDb] = out.bodyUnderDb;
    block[P.dropDemoted] = out.dropDemoted;
    block[P.dropSpaced] = out.dropSpaced;
    block[P.nearDropDb] = out.nearDropDb;
    block[P.nearDipDb] = out.nearDipDb;
    block[P.liftDb] = out.liftDb;
    block[P.stopCount] = out.stopCount;
    block[P.stopS] = out.stopS;
    block[P.dropMiniBack] = out.dropMiniBack;
    block[P.dropKeys] = out.dropKeys;
    block[P.dropNear] = out.dropNear;
  }
  unpack(block: Float64Array): void {
    const out = this.out;
    out.dropCount = block[P.dropCount];
    out.miniDropCount = block[P.miniDropCount];
    out.buildStartCount = block[P.buildStartCount];
    out.dropCand = block[P.dropCand];
    out.bodyUnderDb = block[P.bodyUnderDb];
    out.dropDemoted = block[P.dropDemoted];
    out.dropSpaced = block[P.dropSpaced];
    out.nearDropDb = block[P.nearDropDb];
    out.nearDipDb = block[P.nearDipDb];
    out.liftDb = block[P.liftDb];
    out.stopCount = block[P.stopCount];
    out.stopS = block[P.stopS];
    out.dropMiniBack = block[P.dropMiniBack];
    out.dropKeys = block[P.dropKeys];
    out.dropNear = block[P.dropNear];
  }
  /** Workern startar om: räknarna ur senaste storblocket (fem fält saknas som förut). */
  resume(block: Float64Array): void {
    const out = this.out;
    out.dropCount = block[P.dropCount];
    out.miniDropCount = block[P.miniDropCount];
    out.buildStartCount = block[P.buildStartCount];
    out.dropCand = block[P.dropCand];
    out.dropDemoted = block[P.dropDemoted];
    out.dropSpaced = block[P.dropSpaced];
    out.stopCount = block[P.stopCount];
    out.dropMiniBack = block[P.dropMiniBack];
    this.seenDemoted = out.dropDemoted;
    this.seenSpaced = out.dropSpaced;
    this.seenStops = out.stopCount;
  }
}
