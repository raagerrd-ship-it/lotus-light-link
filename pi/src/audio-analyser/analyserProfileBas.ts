/**
 * ANALYSATORNS GEMENSAMMA VÄRDEN: samma fil i lotus-light-link och dmx-control. analyserProfile.ts har bara det som skiljer:
 * env-prefixet och latgransUrLjudet. Env vinner alltid över värdena här.
 *
 * `sys`  = rattar med systemprefix (läses som <envPrefix><namn>, alias det andra systemets prefix).
 * `bare` = rattar utan prefix (läses som de heter).
 *
 * Varje rad är ett MÄTT beteende, och att ändra en rad är att ändra BÅDA systemen. Mätningarna: docs/analysator/analyserProfileBas.md
 */

export interface AnalyserProfile {
  envPrefix: 'LOTUS_' | 'DMX_';
  /** LÅTGRÄNSEN UR LJUDET: analysatorns gränsdetektor (boundaryDetector.ts) och dess låtbytes-hint.
   *  Ladan har bara ljudet; lotus får låtgränsen från Sonos (hintTrackChange) och kör ingen detektor. Ingen env-ratt. */
  latgransUrLjudet: boolean;
  sys: Record<string, string>;
  bare: Record<string, string>;
}

export const BAS: Pick<AnalyserProfile, 'sys' | 'bare'> = {
  sys: {
    KICK_COOLDOWN: '0',          // ms; 0 = tempoanpassad (0,6 slag, minst 170 ms)
    KICK_EFLOOR: '0.006',
    SECTION_SCORE_F32: '1',
    SECTION_RUN: '5',            // så många raka block för att lämna refräng eller mellanläge
    SECTION_RUN_IN: '3',         // och för att gå in i refrängen
    SECTION_CARRY: '40',         // block som bärs över låtgränsen
    SECTION_BODY_HIGH: '2000',   // ms basen ska vara tillbaka för att ge high
    SECTION_BODY_HIGH_DB: '2',
    SECTION_WIN: '2',            // sektionspoängens fönster, s
    SECTION_EARLY_DB: '1.5',     // refrängens krav över medianen de första 45 s av låten, dB
  },
  bare: {
    // DROPEN
    BODY_GONE_MIN_MS: '2000',    // så länge ska kroppen ha varit borta
    BODY_RISE_DB: '20',          // och så mycket ska den stiga
    DROP_QUALITY_DB: '3',        // landar den så nära toppen är dropen full, annars mini
    DROP_RISE_LOW_DB: '20',
    MINI_SPACING_MS: '1',        // 1 = minidrops utan spärr, 0 = inga minidrops
    DROP_UNDERPEAK_MIN: '1.5',   // ingen drop när kroppen redan ligger på toppen
  },
};
