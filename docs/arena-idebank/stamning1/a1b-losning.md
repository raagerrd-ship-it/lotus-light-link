# a1 Enveloppen: lösning (bästa mappen: a1b)

## Idén
Ljuset är en egen envelope per slag: den stiger från ljuset just nu till slagets topp och faller sedan exponentiellt mot slagets bas fram till nästa slag. Andning och nivå använder samma envelope, bara slaget kommer från olika håll (klockan eller kickarna). Taket (energin), djupet och hörbarheten låses när slaget börjar. Därför kan taket bara gå upp i stigningen och ner i fallet, och varje slag blir en jämn kurva utan små vändningar.

## Mätningarna (övning)
| mapp | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel | spärr |
|---|---|---|---|---|---|---|---|---|---|---|
| bas | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | 44 | OK |
| a1 (mätning 1, idén rå) | +68.0 | 0.811 | 27.0 | 18.5 | 0.07 | 0.09 | 8.8 | -20 | 38 | OK |
| **a1b** (mätning 2, lagad) | **+75.4** | 0.814 | 27.0 | 19.9 | 0.06 | 0.06 | 4.0 | -20 | 36 | OK |

Mätning 1 visade tre saker. Lika (8.8) berodde mest på att nivåns fallmedian låg ett kvantsteg för högt: extra kickar mellan slagen kapade fallen. Hack (0.09) kom dels från 1-stegs fladder när visningstiden hoppade bakåt mellan två ticks, dels från små stigningar på 1–3 % när slagets topp låg knappt över ljuset. Den mjuka änden hade också lite puls (12.0). Mätning 2 lagade de tre sakerna (D4, D7, D5 nedan).

## DELAR (alla i `src/kedjan/effekt.ts` utom D0; konstanterna står i `STAMNING`)
| del | vad | mått den bär | siffra (a1b, bas inom parentes) |
|---|---|---|---|
| D0 | `mjukhet: number` i `LightCalibration` och `mjukhet: 0.5` i `DEFAULT_CAL` (`installningar.ts`) | vredet finns | – |
| D1 TAKET PER SLAG | taket = basenergins medel över `takMs` 400 ms (förr 1000 ms och sedan glidning upp 200 / ner 2500 ms), räknat från `ANDNING.golv`. Ingen egen glidning: värdet låses i envelopen vid slagets start | tak_korr, tak_spann | 0.814 (0.617), 27.0 (21.0) |
| D2 SLAGENVELOPEN (`SlagEnvelope`) | stig L0 → topp över H = riseHoldK × andningens stigtid (normerad EMA-form), sedan bas + (topp − bas)·exp(−fall·u), u = 0..1 fram till nästa slag. Taket ändras bara i takt med envelopen | puls, hack | 19.9 (11.2), 0.06 (0.90) |
| D3 HÖRS PULSEN | `horbarhet()`: basenergins sväng (topp − dal) över `horMs` 1,5 s, mappad 0,20..0,35 → 0..1, skalar pulsen. Utan puls står ljuset på pulsens mittnivå (`mitt` 0,35) och slagen räknas ändå i bakgrunden. En puls under `minPct` 4 % visas inte | tyst | 0.06 (1.27) |
| D4 NIVÅ = SAMMA ENVELOPE | nivåns slag är basenergins kickar: ett språng över `kickSteg` 0,20 från dalen sedan förra kicken, högst en per `kickAvstand` 0,75 × slaget. Annars ett tyst bakgrundsslag efter 1,5 slag. Samma tak, djup, fall och vred som andningen. I a1 var värdena 0,25 och 0,6 | lika | 4.0 (22.4; a1: 8.8) |
| D5 VREDET | `cal.mjukhet` glider djupet `djupHard` 0,75 → `djupMjuk` 0,6 och fallet `fallHard` 3,5 → `fallMjuk` 1,2 (exp-exponenten över ett slag). I a1 var djupMjuk 0,5 | spärren "vredet verkar", puls i mjuka änden | puls 24.8 / 20.5 / 14.5 (a1: 24.8 / 18.8 / 12.0) |
| D6 TOPPENS LÄGE | slagets start ligger `toppMs` 15 ms senare än andningens pulsstart. Den skarpare toppen hamnade annars ett tick tidigare än basens platta topp. Andningens lead och stigtid är oförändrade | topp (spärr) | -20 ms (-23) |
| D7 ANTI-FLADDER I ENVELOPEN (a1b) | envelopens tid går bara framåt (`tSen`), och en stigning under `minPct` blir ingen stigning: slaget fortsätter falla mot basen | hack | 0.06 (a1: 0.09) |

Den gamla nivåpulsen (`_nHi/_nLo/_nPn`) och takets glidning (`_effCeil`) är borta. `AndningPuls` körs som förut men bara för diagnostiken och för stigtiden och leaden.

## Vredet
- **0 (hårdast):** djup 0,75 och fall exp(−3,5). Ljuset faller nästan ända ner till basen före nästa slag, så pulsen blir tydlig. Fallmedian 3,33 och puls 24,8.
- **0,5 (standard):** djup 0,675 och fall exp(−2,35). Ungefär 90 % av toppen hinner falla bort, och pulsen är tydlig men rund. Fallmedian 3,06 och puls 20,5.
- **1 (mjukast):** djup 0,6 och fall exp(−1,2). Fallet sträcker sig över hela slaget och ljuset hinner bara ner till cirka 30 % av toppen innan nästa slag lyfter det, så det blir en mjuk vågrörelse. Fallmedian 2,22 och puls 14,5. Spärren klaras både på fallet (2,22 ≤ 0,85 × 3,33) och på pulsen (14,5 ≤ 0,85 × 24,8).

I alla lägen följer taket energin likadant, och utan hörbar puls står ljuset stilla på taket.

## Bästa mappen
`a1b` (+75,4, OK).
