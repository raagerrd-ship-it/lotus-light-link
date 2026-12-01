/**
 * ANALYSATORPROFIL — LOTUS. En fil per system bredvid den gemensamma analyser.ts (som ar samma byte i
 * lotus-light-link och dmx-control). Har, och bara har, skiljer sig systemen: env-prefixet och de
 * standardvarden dar systemen i dag har OLIKA standard. Env vinner alltid over profilen.
 *
 * `sys`  = rattar med systemprefix (lases som LOTUS_<namn>, alias DMX_<namn>).
 * `bare` = rattar utan prefix (lases som de heter).
 *
 * Varje rad ar ett MATT beteende (paritetsbanken bevisar att analysatorn med denna profil ger exakt
 * samma ramar som lotus analysator fore sammanslagningen). Att andra en rad ar att andra lotus beteende.
 */
export interface AnalyserProfile {
  envPrefix: 'LOTUS_' | 'DMX_';
  /** LÅTGRÄNSEN UR LJUDET (ritningen steg 12, 2026-11-30): analysatorns gränsdetektor (boundaryDetector.ts) och dess låtbytes-hint.
   *  Ladan har bara ljudet; lotus får låtgränsen från Sonos (hintTrackChange) och kör ingen detektor. Ingen env-ratt. */
  latgransUrLjudet: boolean;
  sys: Record<string, string>;
  bare: Record<string, string>;
}

export const PROFILE: AnalyserProfile = {
  envPrefix: 'LOTUS_',
  latgransUrLjudet: false,   // ritningen steg 12: låtgränsen kommer från Sonos (alsaMic hintAnalyserTrackChange), som förr
  // DMX:S PROFIL (agaren 11-10 i kallaren: 'kor analysatorn med DMX:s profil'; backup-tagg backup/fore-dmxprofil-20261110):
  // sys/bare = dmx-control pi-dmx/engine/src/analyserProfile.ts rad for rad (kommentarerna dar). Analysatorn matar klockan sjalv
  // sist i process() i bada systemen (DMX kedjan steg 10N: BEAT_FEED/clockMode borta). Rader utan lasare i analysatorn
  // (SECTION_AGG, SIL_CLEAR_PENDING, FAST_BANDS) ar borttagna har (porten av kedjan 11-28).
  // Lotus-Pi:ns analysator-drop-ins (SECTION_REPEAT, DROP_*, TEMPO_*, KICK_*, GRID_PHASE_OFFSET_MS) togs bort samtidigt.
  sys: {
    KICK_COOLDOWN: '0',
    KICK_EFLOOR: '0.006',
    SECTION_SCORE_F32: '1',
    ANALYSER_SPLIT: 'worker',
    SECTION_RUN: '5',
    SECTION_RUN_IN: '3',
    SECTION_CARRY: '40',
    SECTION_BODY_HIGH: '2000',
    SECTION_BODY_HIGH_DB: '2',
    SECTION_WIN: '2',
    SECTION_EARLY_DB: '1.5',
  },
  bare: {
    BODY_GONE_MIN_MS: '2000',
    BODY_RISE_DB: '20',
    DROP_QUALITY_DB: '3',
    DROP_RISE_LOW_DB: '20',
    MINI_SPACING_MS: '1',
    DROP_UNDERPEAK_MIN: '1.5',
  },
};
