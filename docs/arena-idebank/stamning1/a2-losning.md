# a2 Utgångsfiltret (stämning1)

**Idén:** effekternas form (andning och nivå) är orörd. Sist i effekten sitter ett filter: uppgångarna går rakt igenom, fallet jämnas med en
tidskonstant som vredet styr, och en riktningsmedveten hysteres håller ljuset stilla vid små vändningar. Ljuset vänder bara när vändningen
är minst h procent, så varje sväng blir minst h och fladdret (84 -> 85 mitt i ett fall) försvinner helt.

## Mätningarna (övning)

| mapp | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel | spärr |
|---|---|---|---|---|---|---|---|---|---|---|
| bas | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | 44 | OK |
| **a2** | **+20.2** | 0.607 | 20.9 | 10.3 | 1.24 | **0.00** | 26.1 | -23 | 48 | OK |
| a2b | +19.0 | 0.609 | 20.4 | 11.1 | 1.30 | 0.00 | 28.0 | -23 | 47 | OK |

Per vredläge (mjukhet 0 / 0,5 / 1), fallets median per 20 ms och puls: a2 1.68, 12.0 / 1.18, 10.8 / 1.18, 8.2.
a2b 1.68, 12.0 / 1.18, 11.2 / 1.18, 10.0.

## DELAR (allt i `src/kedjan/effekt.ts`: metoden `LotusEffekt.utfilter` och konstanten `UTFILTER`, plus `mjukhet` i `installningar.ts`)

| del | vad | bär måttet | siffra ur domaren |
|---|---|---|---|
| D1 HYSTERESEN | riktningsmedveten spärr sist i effekten: samma riktning följs direkt, och en vändning följs först när den är minst h = (4,2 + 1,8 × mjukhet) % av lampan, sedan direkt. Varje sväng blir då ≥ 4 heltalsprocent. | **hack** (och lite tyst) | hack 0,90 -> **0,00** (+25 p). tyst 1,27 -> 1,24. puls vid mjukhet 0: 11,2 -> 12,0 (toppen hålls). |
| D2 UPPGÅNG RAKT IGENOM | uppgångar filtreras inte, så slagets topp ligger kvar | **topp** (spärren) | topp −23 ms = bas |
| D3 FALLET PÅ VREDET | fallet får en EMA med tau = UTFILTER.fallMs × mjukhet (a2: 240 ms, a2b: 160 ms); 0 = effektens eget fall | **vred-spärren**, puls | fall 1,68 -> 1,18 (−30 %, spärren kräver −15 %). Puls 12,0 -> 8,2 i a2; 160 ms i a2b ger 10,0 vid mjukhet 1 och puls 11,1 totalt (≈ bas) |
| D4 TYSTNAD | i tystnad nollas filtret och formen går rakt ut ("släck är släck") | – | – |
| (a2b) D5 NIVÅNS FALL | nivåns andel (1 − w) får 120 ms extra fall för att lyfta nivåns dalar mot andningens | lika (försök) | **förkastad**: lika 26,1 -> 28,0. Medianen lyfte, inte p10. |

**Kostnaden:** lika 22,4 -> 26,1 (−3,3 p). Domarens lika väger in stigningens median × 5. Hysteresen tar bort de små stigningarna (som var
fladder), så andningens stigmedian går 5,6 -> 7,8 och nivåns 3,3–4,4 -> 3,5–4,7. Skillnaden mellan effekterna växer, men det är inte
fallet som skiljer: det är 1,18 i båda. Skillnaden ligger i effekternas form (nivåns kickpuls stiger långsammare och dyker djupare: p10 25
mot 31). Den rättas i effekten, inte i filtret. En joker som kombinerar D1 med någon annans likhetsdel får både hack 0 och lika.

## Vredet (`cal.mjukhet`, standard 0,5)
- **0 (hårdast):** fallet är effektens eget, hysteresen 4,2 %. Tydlig puls (12,0, över bas), snabbt fall (1,68 per 20 ms), inget fladder.
- **0,5:** fallet jämnas med 120 ms (a2) / 80 ms (a2b), hysteresen 5,1 %. Puls 10,8 / 11,2, fall 1,18.
- **1 (mjukast):** fallet jämnas med 240 ms (a2) / 160 ms (a2b), hysteresen 6 %. Puls 8,2 / 10,0, långsamt fall, små kickar syns inte.
- Hack är 0 i alla tre lägen.

Ett öga att hålla på i källaren: vid en vändning hoppar ljuset h % på en tick, och med mjukhet 1 är det 6 %. I domarens mått är det
osynligt, men i ett långsamt fall kan det synas som ett litet trappsteg.

## Bästa mapp
**a2** (+20,2, OK). a2b lagade pulsen (10,3 -> 11,1), men D5 försämrade lika, så den totalt landade lägre. Bästa kombination för en joker:
a2:s D1 + D2 + D4 med a2b:s fallMs 160 utan D5 (ej uppmätt).
