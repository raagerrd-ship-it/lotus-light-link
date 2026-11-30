# a3b: Hörs pulsen (strategikort a3)

**Idén:** Effekten mäter själv i analysatorns ram hur tydligt pulsen hörs (basenergins sväng, topp minus dal av `frame.bassEnergy`
över de senaste 0,75 s) och tonar pulsens synliga del mjukt mellan 0 och 1 efter det. Pulsen räknas ändå hela tiden: det som syns är
`hörs × pulsen + (1 − hörs) × pulsens medel`, så ljusets nivå står still när pulsen tonar bort. Mjukhetsvredet styr pulsens fall och
djup i båda effekterna, och en "jämn kurva" i slutet av effekten tar bort fladdret på 1 enhet.

Bästa mapp: **a3b** (+45,2, OK). Mätning 1 = `a3` (+12,1, OK: idén rå, del A och B).

## Domarens siffror (övning)

| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | spärr |
|---|---|---|---|---|---|---|---|---|---|
| bas | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | OK |
| a3 (A+B) | +12.1 | 0.610 | 22.4 | 16.1 | 0.09 | 1.06 | 30.0 | -26 | OK |
| a3b (A+B+C+D) | **+45.2** | 0.561 | 22.6 | 17.2 | 0.07 | 0.08 | 24.7 | -27 | OK |

## DELAR (allt i `src/kedjan/effekt.ts` + `mjukhet` i `src/installningar.ts`)

| del | vad | konstanter / kod | bär måttet | siffra ur domaren |
|---|---|---|---|---|
| A HÖRS PULSEN | basenergins sväng (topp − dal av `frame.bassEnergy`) i 3 fack à 250 ms; smoothstep 0,15 → 0,30 = hörs inte → hörs; graden glider upp på 400 ms och ner på 200 ms; synlig puls = `hörs × pn + (1 − hörs) × pn-medel (1,5 s)`. Gäller båda effekterna | `HORS`, blocket "HÖRS PULSEN" + `pnSyns` i `LotusEffekt.steg` | **tyst** | tyst 1,27 → 0,09 (a3) → 0,07 (a3b), +14 p |
| B VREDET (fall + djup) | fallets tau = fallK × slaget, fallK = 0,45 × 4^m (0,45 / 0,9 / 1,8); djup = beatDepth × (1,15 − 0,15 m), högst 0,95; pulsen normeras mot sin topp efter hållningen (pn når 1). Både andningens klockpuls (`AndningPuls`, `p.fadeIntervalK`) och nivåns puls | `MJUK`, `mjukFallK`, `mjukDjup`, `pnTopp` | **puls** + vredspärren | puls 11,2 → 16,1 (a3, djup0 1,1/lutning 0,3) → 17,2 (a3b, 1,15/0,15), +10,7 p. Per läge fall 3,33 / 2,22 / 1,39, puls 24,0 / 17,0 / 10,5 |
| C JÄMN KURVA | 1) samma visningsögonblick (`info.visasMs` inom 1 ms) = samma ljus: två tick för samma radiohändelse fick förut samma puls men olika tak och fladdrade 1 enhet (t.ex. 36,37,35,36,34,35); 2) glapp 0,01 (≈1 enhet) - ljuset vänder bara när formen vänt > 2 × glappet. 0 och tystnad går rakt igenom (släck är släck) | `JAMN`, sista blocket före `energi` | **hack** | hack 1,06 (a3) → 0,08 (a3b), +23 p |
| D NIVÅNS PULS = ANDNINGENS | nivån startar andningens pulseEnvelope (samma stigning, hållning, fall ur vredet) på basenergins kickar: `bassEnergy` över 0,6 av sitt spann (topp/dal på 2,5 s), armeras under 0,35, högst en puls per 0,6 slag. Ersätter förra positionen-i-spannet | `NIVA`, nivåblocket (`_nT`, `_nP`) | **lika** | lika 30,0 (a3) → 24,7 (a3b); fallet nu lika (2,22 = 2,22 per 20 ms i alla filer), stigningen skiljer kvar (andning 8,9-10, nivå 5,6-6,7) |

Kostnad: tak_korr 0,617 → 0,561 (−0,9 p) och lika fortfarande 10 % sämre än bas (−2,1 p). Den djupare pulsen (B) och nivåns
kickpuls i olåsta partier (D) är de troliga orsakerna, men det är inte isärmätt.

## Vredet (`cal.mjukhet`, standard 0,5)

- **0 (hårdast):** djup ≈ 0,92 × taket, fallet ≈ 0,45 slag: en tydlig puls som stiger snabbt och faller fort mot nivån. Fall 3,33 per 20 ms, puls 24.
- **0,5:** djup ≈ 0,86, fall ≈ 0,9 slag (förut 1,5): pulsen syns tydligt men andas. Fall 2,22, puls 17.
- **1 (mjukast):** djup ≈ 0,80, fall ≈ 1,8 slag: svansarna staplas och ljuset böljer mjukt med en grund puls. Fall 1,39, puls 10,5.

Rad i alla lägen: ingen puls syns när den inte hörs (del A), och ingen 1-enhets-fladder (del C). Vredspärren går igenom på båda villkoren.

## Kvar att göra (inte mätt)
Nivåns stigning är långsammare än andningens (kicken märks först när basenergin redan stigit en bit). Att trigga lite tidigare
(t.ex. kick 0,5) eller räkna stigningen från kickens början är nästa steg för lika.
