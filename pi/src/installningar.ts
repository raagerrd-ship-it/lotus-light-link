/**
 * INSTÄLLNINGARNA (lotus): kalibreringen (LightCalibration), dess standardvärden, inläsning/sparning och borttagna nycklar,
 * TV-överlägget, rå-läget, idle-färgen och tick-konstanterna (golvet, beatDepth, färg-LUT:en som OUTPUT läser).
 * Utbrutet ur piEngine.ts 2026-11-30 utan att ändra något.
 *
 * Kalibreringen komponeras på ETT ställe (applyCal): bas ('light-calibration') + TV-överlägg ('tv-calibration') i TV-läget +
 * rå-lägets override. Ändringar via API sparas av spartimern (var 10 s, aldrig i TV-läget).
 */
import { getItem, setItem } from './storage.js';
import { setBeatCutoffHz } from './alsaMic.js';
import { dlog } from './debugLog.js';

// --- Precomputed tick constants ---
export interface TickConstants {
  gammaIsUnity: boolean;
  brightnessFloor: number;
  transientGain: number;
  beatDepth: number;
  lutR: Uint8Array;
  lutG: Uint8Array;
  lutB: Uint8Array;
}

export function computeTickConstants(tickMs: number, cal: LightCalibration): TickConstants {
  const gammaIsUnity = cal.gammaR === 1.0 && cal.gammaG === 1.0 && cal.gammaB === 1.0;

  const lutR = new Uint8Array(256);
  const lutG = new Uint8Array(256);
  const lutB = new Uint8Array(256);

  for (let i = 0; i < 256; i++) {
    if (gammaIsUnity) {
      lutR[i] = Math.max(0, Math.min(255, (i + cal.offsetR + 0.5) | 0));
      lutG[i] = Math.max(0, Math.min(255, (i + cal.offsetG + 0.5) | 0));
      lutB[i] = Math.max(0, Math.min(255, (i + cal.offsetB + 0.5) | 0));
    } else {
      const n = i / 255;
      lutR[i] = Math.max(0, Math.min(255, (Math.pow(n, cal.gammaR) * 255 + cal.offsetR + 0.5) | 0));
      lutG[i] = Math.max(0, Math.min(255, (Math.pow(n, cal.gammaG) * 255 + cal.offsetG + 0.5) | 0));
      lutB[i] = Math.max(0, Math.min(255, (Math.pow(n, cal.gammaB) * 255 + cal.offsetB + 0.5) | 0));
    }
  }

  return {
    gammaIsUnity,
    brightnessFloor: cal.brightnessFloor,
    transientGain: cal.transientGain,
    beatDepth: Math.max(0, Math.min(1, cal.beatDepth ?? 0.45)),

    lutR,
    lutG,
    lutB,
  };
}


// --- Calibration ---

export interface LightCalibration {
  gammaR: number; gammaG: number; gammaB: number;
  offsetR: number; offsetG: number; offsetB: number;
  /** HEARTBEAT: snabb attack (snäpper på rise). 1.0 = full snap. */
  attackAlpha: number;
  /** HEARTBEAT: mjuk release (softness-slidern). */
  releaseAlpha: number;
  /** BEAT-detektion: bas-vikt i onset-källan (ej ljusstyrka). */
  bassWeight: number;
  punchWhiteThreshold: number;
  /** Golv i procent — ljuset går aldrig under detta under play. Default 25. */
  brightnessFloor: number;
  /** RAW-/onset-vägen: 0 = av (ingen boost), 0.4 = default. OBS: skalar sedan
   *  2026-08-28 INTE längre ljuspulsen — dirigenten normaliserar pulsen mot dess
   *  nominella mål (0.45) och styr djupet med beatDepth. */
  transientGain: number;
   /** Anti-fladder: deadband i normaliserad enhet (0–0.08). Output ändras inte om |Δ| under detta. Skalas perceptuellt med nivå. */
   flickerDeadband: number;
   /** Attack-mjukhet vid låg energi (0–1). Lågt brus snäpper inte → inget flimmer; full snap vid hög energi. Default 0.25. */
   lowSoftFloor: number;
  /** BAS-AVBRUS: input-EMA tidskonstant på ljus-signalen (ms). Kort EMA före dB-mappning tar bort frame-brus utan att sakta riktiga stegringar. Default 35. */
  lightSmoothMs: number;
  /** TV-LAGE: slutlig fade pa ljusnivan (ms, tidskonstant) upp resp. ner. 0/saknas = av. Bara i TV-overlayn (2026-10-03). */
  tvFadeInMs?: number; tvFadeOutMs?: number;
  /** Absolut energy-gate (totalRms) under vilken onset-detektorn inte processar.
   *  Förhindrar att den adaptiva tröskeln skalar ner till brus och flashar i tysta partier.
   *  0 = av, 0.05 = default, 0.20 = bara stark musik räknas. */
  onsetEnergyFloor: number;
  /** Tystnads-gate i tickInner: under detta är input rumsbrus, inte musik.
   *  0 = av, 0.01 = default. */
  tickEnergyFloor: number;
  /** Beat-källa för onset: 'bass' = endast kick/bas (<150Hz), 'full' = hela spektrumet. Legacy — ersatt av beatCutoffHz. */
  beatSource: 'bass' | 'full';
  /** Lågpass-brytfrekvens (Hz) för beat-detektionen: onset lyssnar på flux UNDER denna frekvens. Default 150 Hz. */
  beatCutoffHz: number;
  /** Försprång (ms) på grid-pulsen — kompenserar BLE-skrivlatens (~40–60 ms). */
  beatLeadMs: number;
  /** Mätt kedjelatens ljud→ljus (ms), bara dokumentation/rapport — kompenseras inte. */
  chainLatencyMs?: number;
  /** PLL:ens tempo-integrator: BPM-korrigering per accepterat slag och enhet fasfel (slag). 0 = av. */
  beatBpmGain: number;
  /** Analysator-BPM-hopp mindre an denna ANDEL (0,25 = 25 %) behaller PLL:ens forfinade tempo; samma andel klampar integratorn runt analysatorns varde (utesluter 2x, 3/2, 4/3). */
  beatBpmKeep: number;
  /** PLL: andel av fasfelet som korrigeras per kick (0 = av). */
  beatSyncStrength: number;
  /** Extra pulsstyrka på ettan när taktfasen (barShift) är känd. 1.0 = av. */
  barAccent: number;
  /** Onset-envelopens stigtid i ms. 0 = instant attack, >0 = EMA (default 40). */
  onsetRiseMs: number;
  /** FADE IN UR TEMPOT (agaren 11-12): effektens stigtid = onsetRiseK x slagintervallet, aldrig under onsetRiseMs, i 4 ms-steg;
   *  leaden foljer med (beatLeadMs + 2 x okningen = par-regeln lead = 2 x rise), sa toppen ligger kvar pa slaget. 0 = av. */
  onsetRiseK: number;
  /** RISE_HOLD: håll onsetTarget stilla i onsetRiseMs × denna faktor medan boosten
   *  klättrar. Utan hållet jagar boosten ett fallande mål och når bara ~22 % av
   *  full puls — vilket i den multiplikativa kedjan strypte energikopplingen. */
  onsetRiseHoldK: number;
  /** TRUST-RAMP: confidence under detta ger trust 0 (ingen grid-modulation). */
  beatTrustLoConf: number;
  /** Trust-utjamning nedat (ms), asymmetrisk mot beatTrustSmoothMs uppat. */
  beatTrustDownMs?: number;
  /** TRUST-RAMP: confidence över detta ger trust 1 (fullt pulsdjup). */
  beatTrustHiConf: number;
  /** Tidskonstant (ms) på trust-EMA:n — conf kan falla 0.79 → 0.00 mellan två ramar. */
  beatTrustSmoothMs: number;
  /** Golv på trust: låter modulationen leva på FAKTISKA transienter när takten är
   *  otydlig. Utan golv blir energyForm = ceil rakt av — lugnt men dött. */
  beatTrustFloor: number;
  /** OSYNK = OSAKER (agaren 19:02: 'battre den gar tillbaka till energi an kor osynk'): rastrets tillit skalas ner nar fasfelet
   *  (|_beatErr|, andel av ett slag) overstiger denna grans (0 vid dubbla), och ar 0 i ateratagningsfonstret efter latbyte. */
  beatSyncErrFrac?: number;
  /** MÄTVERKTYG: spela in N faktiskt skickade BLE-ramar till frames.csv.
   *  Triggas genom att sätta fältet till ett NYTT värde. 0 = av. */
  recordFrames: number;
  /**
   * Ska nya latar spelas in? AV = insamlaren later bli, minnet vaxer inte.
   * Redan lagrade latar paverkas inte.
   */
  recordEnabled: boolean;
  /**
   * Ska en lagrad inspelning anvandas for uppspelning? AV = motorn kor
   * realtidsvagen aven for latar den kanner igen.
   *
   * Verkar DIREKT, utan att invanta ett latbyte — den finns for att kunna
   * jamfora de tva vagarna mot samma lat.
   */
  useRecording: boolean;
  /** FACIT, inte styrning (09-18): katalogtempot (Deezer via Sonos artist+titel) doms alltid mot analysatorn och
   *  loggas per lat i tempo-cache.json; bara med true far det DRIVA gridet (testlage). Lampan ska ga pa var analysator. */
  useMetaTempo: boolean;
  /** Sekunder for det konfidensviktade median-tempot som driver gridet (analysatorns ogonblicksvarde hoppar +-5 %). 0 = av. */
  beatTempoSmoothS: number;


  /** Vikt på midHiRms i den viktade nivån (dB-vägen, bara TV-läget sedan 11-29). Default 1.0. */
  lightHiWeight: number;
  /** Vikt på bassRms i den viktade nivån — höj för mer "kropp". Default 0.0. */
  lightBassWeight: number;
  /** wdb (dB) som mappar till 100 %. Kalibreras live. Default -10. */
  anchorDb: number;
  /** dB-fönstrets bredd: 12 = mer kontrast, 30 = mjukare. Default 18. */
  windowDb: number;
  /** PRE-DROP: hur mycket analysatorns buildUp-tension lyfter ljuset in i droppen. */
  buildUpGain: number;
  /** DIRIGENT: 0..1, hur djupt takten modulerar INOM taket. Default 0.45.
   *  0.70 gav en 2.7× luminanspuls 2.2 ggr/s = strobe; under 0.38 inverteras
   *  "djupet växer med energin". Smakintervall 0.38–0.55. */
  beatDepth: number;
  /** DIRIGENT: 0..1, hur mycket ettan höjer TAKET. Default 0.30.
   *  Inert tills analysatorns barShift faktiskt beräknas. */
  barAccentLift: number;
  /** AUTO-DUBBEL: pulsa i halvslag när låtens takt är under detta (BPM).
   *  0 = av. Default 105 — en lampa som pulsar <105/min känns trög. */
  beatDoubleBelowBpm: number;
  /** Manuell puls-multiplikator (1 = låtens takt, 2 = halvslag). Default 1. */
  beatMultiplier: number;
  /** Mode B: release-tau skalas med effektivt grid-intervall. */
  fadeMode: number;
  fadeIntervalK: number;
  fadeTauMin: number;
  fadeTauMax: number;
  /** TAKTENS VIKT i ms (förr dirigentens övergångar andning/nivå, fade-planen 11-12): in över dirigentInMs när takten låser, ut över dirigentUtMs när den tappas. Live via PUT /api/calibration. */
  dirigentInMs: number; dirigentUtMs: number;
  /** EFFEKTENS FALL (hjartslaget, 11-12): effektens niva faller aldrig snabbare an denna tidskonstant (ms) vid hogst 80 BPM; dirigenten
   *  kortar den linjart till 0 vid fallTopBpm, niva-effekten (utan takt) far halften. 0 = av.
   *  OUTPUTS SKYDD MOT STROBE: fallMinMs / riseMinMs = snabbaste tillatna fall / stigning pa slutnivan (ms, konstanter, 0 = av). */
  effektFallMs: number;
  fallMinMs: number; fallTopBpm: number; riseMinMs: number;
  /** HEARTBEAT PÅ/AV PER EFFEKT (ritningen 11-29, "effekten får stänga av den"): false = effektens ljus går förbi heartbeat
   *  ("Nej"-vägen, effektFallMs verkar inte). Standard på. */
  /** Långsam automatisk centrering av dB-ankaret. */
  autoAnchor: number;
  autoAnchorSec: number;
  anchorOffsetDb: number;
  /** Asymmetrisk input-attack och separat formjämning. */
  lightRiseMs: number;
  shapeSmoothUpMs: number;
  shapeSmoothDownMs: number;

  /** FÄRG-TILT: hur mycket spektralbalansen får värma/kyla palett-färgen.
   *  0 = ren palett, 0.25 = default mild. Påverkar ALDRIG brightness. */
  colorSpectralTilt: number;
  /** MJUKHETSVREDET (ägaren 11-30): 0 = hårdast (djup puls, snabbt fall till nästa slag), 1 = mjukast (grund puls, långsamt fall).
   *  Styr fallets form i effekten hjärtslag (0,5 = bryggkväll, 1 = lugn kväll). */
  mjukhet: number;
  /** GOLV OCH TAK I OUTPUT (ägaren 12-02: "två inställningar i output. En för floor ... och en för roof ... så mappas ljuset om till
   *  det. Då får jag ju möjligheten att själv justera dynamiken enkelt"): procent av lampans ljus (0 = släckgränsen, 100 = fullt).
   *  Ljuset 0..1 mappas om till golvet..taket. 0 och 100 = hela lampan, som förut. */
  utGolv: number;
  utTak: number;
  [key: string]: any;
}

const DEFAULT_CAL: LightCalibration = {
  gammaR: 1.0, gammaG: 1.0, gammaB: 1.0,
  offsetR: 0, offsetG: 0, offsetB: 0,
  attackAlpha: 1.0,          // SNABB attack — beats får inte missas
  releaseAlpha: 0.396,       // mjuk fade-out
  bassWeight: 0.95,
  punchWhiteThreshold: 100,
  brightnessFloor: 18,       // verifierat ljusgolv — håller strobe-dalar synliga
  transientGain: 0.45,       // beat-punch (0.2 gav osynlig modulation) — parad med windowDb 18
  flickerDeadband: 0,        // >0 kvantiserar fade:n till procentsteg = hackigt
  lowSoftFloor: 0.3,
  onsetEnergyFloor: 0.01,
  tickEnergyFloor: 0.01,
  beatSource: 'bass',
  beatCutoffHz: 150,
  beatLeadMs: 72,            // = FADE-IN (2 x onsetRiseMs), inget annat (2026-09-21). Kedjans latens kompenseras INTE: nivakanalen ar
                             // reaktiv och landar beat + chainLatencyMs, pulsens topp ska landa pa samma stalle sa de staplar.
  chainLatencyMs: 30,        // MATT 2026-09-21 (klapp-lage + 240 fps-video): ljud i mic -> ljus = 29-33 ms, LED < 4 ms. Dokumenterad
                             // konstant, andras bara efter ny matning. Hela ljuset ligger alltsa ~30 ms efter musiken - kant och accepterat.
  beatBpmGain: 0,            // 09-18: AV. Tecknet var inverterat (bpm sjonk till -4-klampen, konstant slap 50-80 ms); med ratt tecken
                             // skenade den anda till 2x pa attondelskickar (grindkant-jakten ovan). Tempot ar analysatorns tills en
                             // kick-baserad tempoestimator finns. 1-2 med klamp +-3 % ar nasta forsok (tar bort heltalskvantiseringen).
  beatBpmKeep: 0,            // 09-18: 0 = analysatorns varde tas rakt av vid varje hopp (ursprungsbeteendet). Andel: 0,25 lat integratorn
                             // skena till 224 BPM; OBS tick-sparningen skriver hela cal-objektet, sa ett semantikbyte (BPM -> andel)
                             // forgiftas av den sparade filen (20 lastes som 2000 %).
  beatSyncStrength: 0.2,     // 09-18: 0,1 (k 0,17) holl inte emot tempodriften; 0,2 (k 0,34) med I-gain 8 (var 0.10)
  barAccent: 1,              // ettans accent AV (agaren 11-11 "kanns mycket battre"): andningen klipper pulsen vid full hojd, sa 1,6 gjorde ettan bredare (slag 1+2 smalte ihop), inte hogre. Forr 1,6.
  onsetRiseK: 0,             // fade in som andel av slaget (0,10 = 48 ms vid 125 BPM = det godkanda laget 11-05); 0 = av
  onsetRiseMs: 40,           // 0 gav uppsteg median 26 enheter = strobe; 40 → median 2
  onsetRiseHoldK: 2.0,       // håll målet stilla medan boosten klättrar (bunden hålltid)
  beatTrustLoConf: 0.30,
  beatTrustHiConf: 0.70,
  beatTrustSmoothMs: 400,
  beatTrustFloor: 0.35,      // golvet är den viktiga halvan: modulation på transienter
  recordFrames: 0,
  recordEnabled: true,
  useRecording: true,
  useMetaTempo: false,       // 09-18: FACIT-lage. Katalogen (Deezer) doms mot analysatorn och loggas; true = lat den driva (test)
  beatTempoSmoothS: 12,      // 09-19: "Kla av mig": ogonblicksvardet 97-108 pa 45 s, medianen 101 hela tiden -> 8 om-ankringar blev 0

  lightHiWeight: 1.3,       // mer dynamiskt mid/hi-band utan att ändra beat-vägen
  lightBassWeight: 0.25,    // kropp utan att låsa ljusnivån till basen
  anchorDb: -4,
  windowDb: 10,              // LÅST — ett reglage här förstör hela tuningen
  lightSmoothMs: 55,         // 2026-09-23 350 -> 55 (agaren i kallaren: energin kom "pa nasta takt", niva lag 300-400 ms; 55 = samma som DMX LIGHT_SMOOTH_MS, "kanns inte mer orolig"). Forr: release pa nivavagen ~ett slag (2026-09-20, anvandaren: "attack 0, slapp nastan hela slaget") - 55 ms lat ljuset rita av sangens stavelser; attacken (lightRiseMs 0) ar orord sa slagen landar direkt

  buildUpGain: 0.25,
  beatDepth: 0.62,           // intrimmat 2026-08-30
  barAccentLift: 0.30,
  beatDoubleBelowBpm: 0,     // AV: dubblade i lugna partier kring 105-tröskeln
  beatMultiplier: 1,
  // AV som default (2026-08-31). En hard BPM-grans ger ett KLIPP: 144 BPM pulsade
  // pa 144, 146 pa 73 -- samma latmaterial, halva takten, for en skillnad pa 2 BPM.
  // Anvandaren: "varfor halveras alla med bpm over en viss grans?" Reglaget finns
  // kvar for den som vill ha lugnare puls i snabb musik, men ska inte vara pafors.
  fadeMode: 2,
  fadeIntervalK: 0.35,
  fadeTauMin: 0.12,
  fadeTauMax: 1.2,
  dirigentInMs: 300, dirigentUtMs: 1500,   // dirigentens overgangar (forr konstanten DIRIGENT)
  effektFallMs: 0,           // effektens fall vid hogst 80 BPM (hjartslaget); av tills det trimmats in
  fallTopBpm: 120,           // tempot dar effektens fall natt 0 (= effekternas egna fall)
  fallMinMs: 0, riseMinMs: 0,   // outputs skydd mot strobe (konstanter); av
  autoAnchor: 1,
  autoAnchorSec: 60,
  anchorOffsetDb: 4.5,       // (p95−p50) + 0.08×windowDb, korrigerat mot uppmätt p50
  lightRiseMs: 0,
  shapeSmoothUpMs: 25,       // känsligaste ratten: 250 kväver allt, 15 → strobe, 0 → fladder
  shapeSmoothDownMs: 150,
  colorSpectralTilt: 0.25,
  mjukhet: 0.5,              // mjukhetsvredet (11-30): 0 hård puls, 1 mjukast
  utGolv: 0, utTak: 100,     // golv och tak i output (12-02), procent av lampans ljus: 0 och 100 = hela lampan
};


/** Rensa bort borttagna legacy-fält ur sparade inställningar (2026-08-25:
 *  Dirigenten omskriven — dynamicCenter/dynamics/perceptual-kurvan/profiler
 *  finns inte längre).
 *  LÄRDOM 2026-08-28: återanvänd ALDRIG ett namn som ligger i denna lista för en
 *  ny funktion. 'lightBassWeight' återinfördes i FIX 3 som ett nytt fält och
 *  raderades vid varje loadCalibration() → bas-viktningen var aldrig aktiv. */
const DROPPED_CAL_KEYS = [
  'transientBoost', 'perceptualCurve', 'perceptualGamma',
  'dynamicDamping', 'dynamicsEnabled', 'intensityInfluence',
  'lightScale', 'centerAdaptSeconds',
  'maxRisePerSec', 'maxFallPerSec', 'saturation',
  'peakBoost',
  'refrangInMs', 'refrangUtMs', 'heartbeatRefrang', 'heartbeatAndning', 'heartbeatNiva',   // effekten REFRANG borttagen 11-29 (ägaren: nivå och andning, nycklar)
  // TAKTBESLUTEN UR MOTORN 11-30 (tempots oktav, halvslag och ettan = analysatorns): oktavregeln, energidelningen och dess
  // energiberoende fade (neutral 1/1 på Pi:n).
  'beatOctaveRule', 'energySubdiv', 'subdivHiOn', 'subdivHiOff', 'subdivMinHoldMs', 'fadeEnergyCalm', 'fadeEnergyIntense',
  'beatGridPulse',   // pulsen i effekten andning (11-30): den går alltid med analysatorns klocka (ppTick läste aldrig fältet)
  // DROP-BLIXTEN BORTTAGEN 11-30 (egen basdetektor som skrev full styrka förbi kedjan; av live). Analysatorns drop (frame.dropCount)
  // och låtminnets drops i effekten är kvar.
  'dropEnabled', 'dropSensitivity', 'dropFlashMs', 'dropSource',
];


function migrateLegacyCalibration(cal: any): any {
  if (!cal || typeof cal !== 'object') return cal;
  const out = { ...cal };
  // transientBoost: true → 1.0, false → 0
  if (typeof out.transientBoost === 'boolean' && out.transientGain == null) {
    out.transientGain = out.transientBoost ? 1.0 : 0;
  }
  // beatSource: 'full' → hög cutoff (hela spektrumet), 'bass' → 150 Hz. Bara om beatCutoffHz saknas.
  if (out.beatCutoffHz == null && typeof out.beatSource === 'string') {
    out.beatCutoffHz = out.beatSource === 'full' ? 15000 : 150;
  }
  for (const k of DROPPED_CAL_KEYS) delete out[k];
  return out;
}


export function loadCalibration(): LightCalibration {
  try {
    const raw = getItem('light-calibration');
    if (raw) {
      const parsed = migrateLegacyCalibration(JSON.parse(raw));
      // C1: null/undefined i en sparad profil får INTE skugga DEFAULT_CAL —
      // annars föll het-pathen tillbaka på divergerande inline-literaler.
      const clean = Object.fromEntries(Object.entries(parsed).filter(([, v]) => v != null));
      return { ...DEFAULT_CAL, ...clean } as LightCalibration;
    }
  } catch {}
  return { ...DEFAULT_CAL };
}


function saveCalibration(cal: LightCalibration): void {
  setItem('light-calibration', JSON.stringify(cal));
}

/** TV-kalibrering: overlay pa bas-kalibreringen nar Sonos spelar TV (htastream).
 *  Defaults = augusti-trimningen (tight-follow v7/v8: bas 0.5 sa dialog syns,
 *  tystnadsgolv under lugn TV, snabb release, inga drops). Persisteras separat
 *  under 'tv-calibration' sa musikens 'light-calibration' aldrig fororenas. */
export const TV_CAL_DEFAULTS: Partial<LightCalibration> = {
  bassWeight: 0.5, releaseAlpha: 0.85, attackAlpha: 1.0, tickEnergyFloor: 0.0008,
  transientGain: 1.0, flickerDeadband: 0.004,
  punchWhiteThreshold: 100,
  // TV-lägets golv och tak i output (egna värden, sparas i tv-calibration: musikens följer inte med hit). 37,5 ger samma ljus som
  // TV-lägets gamla golv 40 % (brightnessFloor, borttaget ur output 12-02) med släckgränsen 4 % (gamma 1,6): 4 + 96 x 0,375 = 40.
  utGolv: 37.5, utTak: 100,
  // agaren 10-03: 'fade in lite langre och fade out mycket langre' (fore: upp ~direkt, ner ~70 ms)
  tvFadeInMs: 150, tvFadeOutMs: 1200,
  // agaren 10-03 'sank gain i TV-lage': dB-fonstret klippte (ljus p50 98 %, wdb ~1 dB under ankaret). Gain spelar ingen roll
  // med auto-ankaret - sank ankaret i stallet: offset 4 -> 12, fonster 6 -> 10 gav ljus p10/p50/p90 54/63/85 % (5 % >= 95).
  anchorOffsetDb: 12, windowDb: 10,
};
export function loadTvCalibration(): Partial<LightCalibration> {
  try { const raw = getItem('tv-calibration'); if (raw) return { ...TV_CAL_DEFAULTS, ...JSON.parse(raw) }; } catch {}
  return { ...TV_CAL_DEFAULTS };
}

// Cached idle color — only re-parsed when changed via API
let _cachedIdleColor: [number, number, number] = [255, 60, 0];
let _idleColorLoaded = false;

export function loadIdleColor(): [number, number, number] {
  if (_idleColorLoaded) return _cachedIdleColor;
  try {
    const raw = getItem('idle-color');
    if (raw) { const p = JSON.parse(raw); if (Array.isArray(p) && p.length === 3) { _cachedIdleColor = p as [number, number, number]; } }
  } catch {}
  _idleColorLoaded = true;
  return _cachedIdleColor;
}

/** Invalidate cached idle color (call after API update) */
export function invalidateIdleColorCache(): void {
  _idleColorLoaded = false;
}

/** Motorns gällande inställningar: kalibreringen (bas + ev. TV-överlägg + ev. rå-läge), tick-konstanterna och tick-längden. */
export class Installningar {
  cal: LightCalibration;
  /** Precomputed tick constants — refreshed only when tickMs or cal changes */
  tc!: TickConstants;
  tickMs: number;
  // Raw mode — disables all processors for gain calibration
  private _rawMode = false;
  private _savedCal: Partial<LightCalibration> | null = null;
  // Dirty-flag for calibration save — avoids unnecessary disk writes
  private _calDirty = false;
  // TV-lage: this.cal ar da bas + TV-overlay. Persisteras ALDRIG som musik.
  private _tvMode = false;

  /** Läser kalibreringen och sätter analysatorns beat-cutoff. Tick-konstanterna räknas med rakna(). */
  constructor(tickMs: number) {
    this.tickMs = tickMs;
    this.cal = loadCalibration();
    setBeatCutoffHz(this.cal.beatCutoffHz);
  }

  /** Räkna om tick-konstanterna ur kalibreringen. */
  rakna(): void { this.tc = computeTickConstants(this.tickMs, this.cal); }

  get tvMode(): boolean { return this._tvMode; }
  get rawMode(): boolean { return this._rawMode; }

  reload(): void {
    this.applyCal();
    this._calDirty = true; // mark for next save cycle
  }

  /** Bas-kalibrering + ev. TV-overlay + ev. raw-override -> this.cal + tc.
   *  Enda vagen som satter this.cal, sa alla lagen komponeras pa samma satt. */
  private applyCal(): void {
    const base = loadCalibration();
    this.cal = this._tvMode ? ({ ...base, ...loadTvCalibration() } as LightCalibration) : base;
    setBeatCutoffHz(this.cal.beatCutoffHz);
    if (this._rawMode) this.cal.transientGain = 0;
    this.rakna();
  }

  /** TV-lage pa/av (anroparen har kollat att laget byts). Aterstallning = samma reload fran persisterat. */
  setTvMode(on: boolean): void {
    this._tvMode = on;
    this.applyCal();
    console.log(`[Engine] TV-kalibrering ${on ? 'PA' : 'AV'} (bassWeight=${this.cal.bassWeight}, tickEnergyFloor=${this.cal.tickEnergyFloor}, golv=${this.cal.utGolv} tak=${this.cal.utTak})`);
  }

  /** PUT /api/tv-calibration: aterapplicera om TV-laget ar aktivt. */
  reloadTv(): void { if (this._tvMode) this.applyCal(); }

  /** Enable raw mode — disables all processors for gain calibration */
  setRawMode(on: boolean): void {
    if (on && !this._rawMode) {
      this._rawMode = true;
      this._savedCal = {
        transientGain: this.cal.transientGain,
      };
      this.cal.transientGain = 0;
      this.rakna();
      dlog('[Engine] Raw mode ON — all processors disabled');
    } else if (!on && this._rawMode) {
      this._rawMode = false;
      if (this._savedCal) {
        Object.assign(this.cal, this._savedCal);
        this._savedCal = null;
      }
      this.rakna();
      dlog('[Engine] Raw mode OFF — processors restored');
    }
  }

  /** Spartimern (var 10 s): spara ändrad kalibrering. I TV-lage ar this.cal bas+overlay — persistera det ALDRIG som musik. */
  sparaOmAndrad(): void {
    if (this._calDirty && !this._tvMode) {
      saveCalibration(this.cal);
      this._calDirty = false;
    }
  }
}
