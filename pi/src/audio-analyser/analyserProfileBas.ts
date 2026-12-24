/**
 * ANALYSATORNS GEMENSAMMA VÄRDEN (2026-12-24): samma fil i lotus-light-link och dmx-control. Stod förr rad för rad i båda systemens
 * analyserProfile.ts. Där ligger nu bara det som skiljer: env-prefixet och latgransUrLjudet. Env vinner alltid över värdena här.
 *
 * `sys`  = rattar med systemprefix (läses som <envPrefix><namn>, alias det andra systemets prefix).
 * `bare` = rattar utan prefix (läses som de heter).
 *
 * Varje rad är ett MÄTT beteende. Att ändra en rad är att ändra BÅDA systemen. "lotus: x" i kommentarerna är lotus gamla värde, före 2026-11-10.
 */

export interface AnalyserProfile {
  envPrefix: 'LOTUS_' | 'DMX_';
  /** LÅTGRÄNSEN UR LJUDET (ritningen steg 12, 2026-11-30): analysatorns gränsdetektor (boundaryDetector.ts) och dess låtbytes-hint.
   *  Ladan har bara ljudet; lotus får låtgränsen från Sonos (hintTrackChange) och kör ingen detektor. Ingen env-ratt. */
  latgransUrLjudet: boolean;
  sys: Record<string, string>;
  bare: Record<string, string>;
}

export const BAS: Pick<AnalyserProfile, 'sys' | 'bare'> = {
  sys: {
    KICK_COOLDOWN: '0',          // tempoanpassad (0,6 slag, minst 170 ms); lotus: 170
    KICK_EFLOOR: '0.006',        // lotus: 0.06
    SECTION_SCORE_F32: '1',      // lotus: '0'
    // LADANS LIVE-VARDEN SOM STANDARD (2026-09-27, rensningen): allt nedan stod i drop-ins pa Pi:n (drop/tempo/lotus.conf)
    // och ar nu kodens sanning. Env vinner fortfarande (DMX_X=... slar profilen). Sparen (BPM_TRACE/DROP_TRACE/LIVE_TRACE)
    // ar INTE standard - de var inte live 09-27 (Pi:ns env lastes fore deployen); sla pa med ladan.py --env vid felsokning.
    // SEKTIONER SOM HALLER (agaren i ladan 10-14: 'mycket go kansla nu'; 23 lang-*.wav: intro 17 -> 10 % av tiden, < 8 s 23 -> 15 %,
    // fladder 41 -> 22, sektionsbyten 3,12 -> 2,44/min, refrangstart oforandrad). Ur refrang/mellanlage kravs 5 raka block, in i refrangen 3.
    SECTION_RUN: '5',             // var 3
    SECTION_RUN_IN: '3',          // var 0 (= RUN)
    SECTION_CARRY: '40',          // block som bars over latgransen (lotus 4a008a5); var 0. 20 -> 40 (a5r, tvavagar runda 2): latens-form-gransen
                                  // fyrar ~9 s in i nya laten mitt i en sektion; 20 block gav sena etiketter (upp 2,6 -> 3,8 s), ingen nollning gav lampspr pop -6 %
    // BASEN TILLBAKA = HIGH (agaren i ladan 10-19: 'refrangen haller efter dropen'; 24 lang: high +2 s efter drop 12 -> 33, build
    // 0,5-8 s efter drop 21 -> 14). Backup: git-taggen backup/fore-section-body-high-2026-10-19.
    SECTION_BODY_HIGH: '2000',    // var 0 (av)
    SECTION_BODY_HIGH_DB: '2',    // var 3 (koden)
    // LADAN 10-21 KVÄLL, ägaren 'kör standard' (backup-tagg backup/fore-kvallens-prov-2026-10-21):
    SECTION_WIN: '2',             // sektionspoängen över 2 s i st f 4: etiketten ned ur refrängen 2,9 -> 1,3 s, korta delar 165 -> 143 (25 inspelningar)
    // LÅTSTARTEN (ladan 10-23, ägaren: 'ser bra ut' / 'ser effekterna mer när ljuset har mer dynamik'; backup-tagg
    // backup/fore-early-db-2026-10-23): första 45 s kräver refrängen +1,5 dB över medianen i st f +3 - starka låtstarter får high
    // snabbare. 25 lang: high i låtens första 20 s 38 -> 49 %, fel 28 -> 25 %, etikett upp p75 4,1 -> 3,0 s, fladder lika; lotus: 3.
    SECTION_EARLY_DB: '1.5',
  },
  bare: {
    // Drop-detektorn, facit-kalibrerad i ladan 09-03..09-12 (se tools/ENV-LADAN.md, pi-dmx-drop). Lotus har egna varden.
    BODY_GONE_MIN_MS: '2000',    // 10-11 kväll 21:2x: 1000 gav falsk drop var 30:e s på pumpande bas (3 'falsk' på en minut); bänken 115 min: drops 0,58 -> 0,38/min, ägarens 'träff' 17:08 kvar. // 10-11 eftermiddag: agaren 'ta bort timer pa riktig drop, satt snavt mal' -> 4000 -> 1000 (bara en kort svacka kravs)
    BODY_RISE_DB: '20',          // SNAVT MAL: kroppen ska stiga 20 dB (var 17)
    //    // riktig drop kraver 4 s break (var 2 s; agaren i ladan 10-10: 'hellre farre drops, mini fangar dom'). Bank: megamix 27->15, pop 4->2, minidrops 23->25
    DROP_QUALITY_DB: '3',        // SNAVT MAL 10-11: landa inom 3 dB fran toppen = full small (var 6,5)
    DROP_RISE_LOW_DB: '20',      // SNAVT MAL 10-11: ingen genvag med 12 dB (var 12)
    MINI_SPACING_MS: '1',        // minidrops UTAN sparr (agaren i ladan 2026-10-08; var 12000). 0 = av helt, darfor 1
    DROP_UNDERPEAK_MIN: '1.5',   // 09-30 i koden: ingen drop/minidrop vid kroppens topp (agarens 9 markeringar + bank: pop 11->7, megamix 31->29)
  },
};
