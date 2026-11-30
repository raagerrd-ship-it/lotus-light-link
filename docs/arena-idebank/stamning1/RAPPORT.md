# Lotus-arenan stämning1 (2026-11-30): rapport

**Frågan:** det snyggaste stämningsljuset för lotus (andning och nivå). Ägarens ord står i `uppgift.md`. Domaren är
`pi/tools/arena/lotusdom.py`. Bara `kedjan/effekt.ts` och `installningar.ts` fick ändras.

**Vinnare: j4 (jokern, byggd på a1b).** Kontrollmängden (12 inspelningar som ingen sett):

| | poäng | taket följer | takets spann | puls | puls där ingen hörs | hack/s | lika | topp ms | medel |
|---|---|---|---|---|---|---|---|---|---|
| **j4** | **+83,4** | 0,808 | 36,5 | 21,6 | 0,02 | 0,01 | 4,0 | −16 | 43 |
| a1b | +73,0 | 0,807 | 30,4 | 18,0 | 0,03 | 0,10 | 3,9 | −16 | 36 |
| bas | 0 | 0,645 | 24,2 | 10,4 | 0,73 | 0,92 | 22,8 | −17 | 44 |

Samma ordning på övningen (j4 +84,7, a1b +75,4) och på mellanmängden (a1b +51,8 före de andra). Lösningen håller alltså på musik
den inte tränats på.

**Idén (a1b):** ljuset är en envelope per slag. Den stiger till slagets topp och faller mot slagets bas fram till nästa slag. Taket
(energins medel över 400 ms), djupet och om pulsen hörs låses när slaget börjar, så ljuset kan bara gå upp i stigningen och ner i
fallet. Andning och nivå använder samma envelope: andningens slag kommer från analysatorns klocka, nivåns från basenergins kickar.
**Jokerns tillägg (j4):**
- samma visningsögonblick ger samma värde (från a3b),
- en riktningsspärr mot vändningar på 2,5 % (från a2, som själv använde 4–6 % och fick trappsteg),
- taket × 1,2, så att medelljuset är tillbaka på dagens nivå (43 mot 44),
- nivåns kickspärr 0,9 slag, och nivån räknar vidare efter 1,15 slag utan kick.

**Vredet (`cal.mjukhet`, standard 0,5) i j4:** pulsen 27,0 / 22,5 / 15,3 och fallet 3,24 / 3,06 / 2,31 per 20 ms (kontroll).
Ägaren: "mjukt är långsamt fall, ju mjukare, ju mindre skall man reagera på ledlisten", och sedan "vredet är mer något vi kan jobba på
sen". j5 (jokerns sista mätning, +78,0 på övningen) har det vredet: fallet 3,89 → 1,11 och pulsen 33,5 → 6,2 från hårt till mjukt.
Det är startpunkten för vredet.

**Kod:** granskad mot reglerna. Den läser bara analysatorns ram (bassEnergy, bpm, beatPhaseMs, silent), har ingen egen klocka och
läser ingen rå ljuddata. De `bands`- och `Date.now`-rader som syns i diffen är TV-lägets befintliga kod, flyttad.

**Domarens ändringar under körningen** (gällde lika för alla):
1. Efter runda 1: spärren "taket följer energin ≥ bas − 0,05". Ägaren: "jag är öppen för förslag, men takten och energin är ju ofta
   hand i hand, men inte alltid". Den diskade a5 (+50,1, taket 0,35) och a3b (+45,2, 0,56).
2. Vredet: ett tag en hård spärr, sedan ett mått, och till sist bara info ("gör det inte hårt krav" och "vredet är mer något vi kan
   jobba på sen").

**IDÉBANK** (alla diffar och lösningar ligger i den här mappen):

| deltagare | idén | vann måttet | utfall |
|---|---|---|---|
| a1/a1b | envelope per slag | tak_korr 0,81, lika 4,0, hack 0,06 | grunden i vinnaren |
| a2 | hysteres sist i effekten | hack 0,00 | 2,5 %-varianten med i j4 |
| a3b | samma visningsögonblick = samma värde; hörs-grind | hack 0,08, tyst 0,07 | C1 med i j4; disk på taket |
| a4/a4b | en formel för båda | tak_korr 0,82 | hackade 2,1/s |
| a5/a5b | perceptuell kurva, cosinusfall | tyst 0,00, lika 7,8 | a5 disk på taket; mörkt (31–32) |
| a6 | vred på fadeIntervalK, hörs-grind, fallvakt | det enda vredet med långsamt mjukt fall | +22,4 |
| j5 | j4 + lagat vred | fallet 3,89 → 1,11 | startpunkt för vredet |

Kostnad: 6 deltagare och en joker. Runda 1 2 h, jokern 45 min och finalen 40 min. Inget är utlagt.
