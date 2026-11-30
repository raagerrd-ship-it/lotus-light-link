# Jokern, stämning1: a1b plus de bästa delarna från de andra (bästa mappen: j4)

## Idén
Grunden är a1b:s envelope per slag (taket följer energin och låses per slag, en kurva per slag, och nivån använder samma envelope).
Ovanpå den ligger tre saker. Från a3b kommer att samma visningsögonblick ger samma ljus. Från a2 kommer riktningsspärren, men med en
mindre spärr. Till sist har jag lagt tillbaka ljusnivån till basens och gjort nivåns slag lika regelbundna som andningens.

## Mätningarna (övning, alla OK)
| mapp | ändring mot föregående | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel |
|---|---|---|---|---|---|---|---|---|---|---|
| bas | – | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | 44 |
| a1b | utgångsläget | +75.4 | 0.814 | 27.0 | 19.9 | 0.06 | 0.06 | 4.0 | -20 | 36 |
| j1 | + a3b C1 + a2 D1 (2,5 %) + ljus 1,2 | +82.2 | 0.814 | 31.8 | 23.9 | 0.03 | 0.00 | 6.4 | -19 | 43 |
| j2 | + kickAvstand 0,75 -> 0,9 | +82.9 | 0.816 | 31.3 | 23.9 | 0.03 | 0.00 | 5.4 | -19 | 43 |
| j3 | + svänghjul 1,25 slag (i stället för ett tyst slag efter 1,5) | +84.3 | 0.814 | 32.0 | 24.0 | 0.03 | 0.00 | 4.1 | -19 | 43 |
| **j4** | svänghjulet 1,25 -> 1,15 | **+84.7** | 0.814 | 32.0 | 23.9 | 0.03 | 0.00 | 3.6 | -19 | 43 |

Poängen för j4 per rad: tak_korr +3,2, tak_spann +5,2, puls +20,0 (taket nått), tyst +14,7, hack +24,9, lika +16,8.

## DELAR
Allt ligger i `src/kedjan/effekt.ts` utom D0. Konstanterna står i `STAMNING`.

| del | från vem | mått den bär (siffra ur domaren) | med/struken + skäl |
|---|---|---|---|
| D0 `mjukhet` i `installningar.ts` (typen + 0,5) | a1b | vredet finns | **med** |
| D1 taket per slag (`takMs` 400 från golvet, låst per slag) | a1b | tak_korr 0.814, tak_spann 27.0 (bas 0.617 / 21.0) | **med**. a4 har 0.816 men tak_spann bara 16.8 |
| D2 slagenvelopen (`SlagEnvelope`) | a1b | puls 19.9, hack 0.06 (bas 11.2 / 0.90) | **med**. Ingen annan har högre puls: a5 18.5, a5b 17.5, a3b 17.2 |
| D3 hörs pulsen (`horbarhet`, 0,20..0,35 över 1,5 s) | a1b | tyst 0.06 (bas 1.27) | **med**. a5b:s grind har 0.02, men det är högst 0,4 p, och a5:s 0.00 hänger ihop med takhysteresen som fäller takspärren |
| D4 nivå = samma envelope på kickarna | a1b | lika 4.0 (bas 22.4) | **med** och trimmad i J3–J4 |
| D5 vredet: djup 0,75 -> 0,6 och fall exp(−3,5) -> exp(−1,2) | a1b | puls 24.8 / 20.5 / 14.5 och vredspärren | **med** |
| D6 `toppMs` 15 | a1b | topp −20 (bas −23) | **med** |
| D7 envelopens tid bara framåt, ingen stigning under 4 % | a1b | hack 0.09 -> 0.06 | **med** |
| a3b C1: samma visningsögonblick (`visasMs` inom 1 ms) ger samma ljus | a3b | hack 1.06 -> 0.08 (tillsammans med C2) | **med** (j1). a1b:s sista hack satt mitt i stigningar, t.ex. 41, 47, 46, 49, där två ticks i samma paket fick olika värde |
| a3b C2: glapp 0,01 | a3b | hack | **struken**. Glappet flyttar både toppen och dalen 1 enhet in mot mitten, så pulsen tappar 2 enheter. a2 D1 behåller topp och dal exakt |
| a2 D1: riktningsspärren | a2 | hack 0.90 -> 0.00 | **med** (j1), men med `hystPct` **2,5 %** i stället för 4,2–6 %. Jag simulerade den offline på a1b:s utdata. 4,2 % gav hack 0 men tyst 0.12 och lika 5.7, alltså samma trappsteg som a2 varnade för. 2,5 % gav hack 0.004 och tyst 0.04, och ett hopp är högst 2–3 % |
| a2 D3: fallet på vredet (EMA på utgången) | a2 | vredspärren, puls 12.0 / 10.8 / 8.2 | **struken**. a1b:s vred har mer puls i alla lägen |
| a5b D1: kurvformen (exp mot cosinus) | a5 / a5b | puls 18.5 / 17.5 | **struken**. Pulsen blir lägre än a1b:s 19.9 |
| a5b D2: upplevd skala | a5b | ingår i puls | **struken**. Den gör ljuset mörkare (medel 31) |
| a5 D5: takets hysteres och kaskad | a5 | hack 0.39 | **struken**. Den fäller takspärren (tak_korr 0.351) |
| a4b: gemensam formel | a4b | lika 10.4, hack 2.11 | **struken**. a1b har redan en envelope för båda, med lika 4.0 och hack 0.06 |
| a3b A, B och D | a3b | tyst 0.07, puls 17.2, lika 24.7 | **struken**. a1b:s motsvarigheter är bättre på alla tre |
| idébanken `20261130-hord-och-mjuk.diff` | – | – | **struken**. Hörbarheten och "höj bara på slaget" finns redan i a1b D3 och D1/D2 |
| **J1 `ljus` 1,2** (takets skala) | jokern | puls 19.9 -> 23.9, tak_spann 27.0 -> 31.8, medel 36 -> 43 (bas 44) | **med** (j1). Ljuset tillbaka på basens nivå: ägaren ville att andning och nivå ska vara lika ljusa, inte att ljuset ska bli mörkare. Taket klipps sällan, för a1b:s högsta ljus var 82 % |
| **J2 `kickAvstand` 0,75 -> 0,9** | jokern (a1b:s D4) | lika 6.4 -> 5.4 | **med** (j2). En fjärdedel av nivåns kickar kom precis vid spärren, på 0,76 slag, och kapade fallet. Nu ligger intervallen på 0,91–1,03 som andningens |
| **J3 svänghjulet `kickVakt`** | jokern (a1b:s D4) | lika 5.4 -> 4.1 (1,25) -> 3.6 (1,15) | **med** (j3, j4). Kommer ingen kick räknar nivån vidare med ett slag efter 1,15 slag, med pulsen bara där den hörs. Förut kom ett tyst slag efter 1,5 slag, och då föll nivån djupare och blev mörkare än andningen |

## Vredet (`cal.mjukhet`, j4)
Hysteresen (2,5 %) och ljusnivån (1,2) är samma i alla lägen. Vredet glider djupet och fallets exponent, som i a1b.
- **0 (hårdast):** djup 0,75 och fall exp(−3,5). Ljuset faller nästan ner till slagets bas före nästa slag och ger en tydlig puls.
  Fallmedian 3,33 per 20 ms, puls 29,8, medel 36.
- **0,5 (standard):** djup 0,675 och fall exp(−2,35). Pulsen är tydlig men rund. Fallmedian 3,33, puls 24,5, medel 43 (basen 44).
- **1 (mjukast):** djup 0,6 och fall exp(−1,2). Fallet sträcker sig över hela slaget, och ljuset hinner bara ner en bit innan nästa
  slag lyfter det, så det blir en mjuk våg. Fallmedian 3,06, puls 17,5, medel 52. Vredspärren klaras på pulsen: 17,5 ≤ 0,85 × 29,8.

Att veta: vredet ändrar också medelljuset (36 / 43 / 52), eftersom ett grundare fall lyser mer mellan slagen. Utan hörbar puls står
ljuset stilla på taket i alla lägen.

## Bästa mappen
`j4` (+84,7, OK). Jämfört med a1b (+75,4): hack 0,06 -> 0,00, puls 19,9 -> 23,9, tak_spann 27,0 -> 32,0, lika 4,0 -> 3,6 och medel
36 -> 43.

KLAR joker poäng 84.7 OK bästa j4
