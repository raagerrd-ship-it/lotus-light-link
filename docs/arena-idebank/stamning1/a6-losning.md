# a6 – Minsta diffen (stämning1)

**Idé:** Tre små, fristående ingrepp i `effekt.ts` (inga nya tidskonstanter; bara 0,25 och ägarens/domarens 0,20/0,35 är nya tal).
Vredet skalar pulsens fall i båda effekterna, pulsens djup går ner när basen inte svänger ("hörs inte"), och medan pulsen faller
får ljuset aldrig stiga (en höjning av taket väntar till nästa slags uppgång).

**Bästa mapp: `a6`** (+22,4, OK). `a6b` (mätning 2) blev sämre (−10,3), se nedan.

## Domarens siffror (övning)

| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel | spärr |
|---|---|---|---|---|---|---|---|---|---|---|
| bas | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | 44 | OK |
| **a6** | **+22.4** | 0.624 | 24.8 | 15.5 | 0.18 | 0.69 | 29.1 | -26 | 42 | OK |
| a6b | -10.3 | 0.619 | 24.2 | 15.5 | 0.18 | 1.77 | 31.6 | -26 | 43 | OK |

Per vredläge (a6, mjukhet 0 / 0,5 / 1): fall 3.06 / 2.22 / 1.41 per 20 ms, puls 20.5 / 14.8 / 11.2.

## DELAR (a6) – varje del kan lyftas ut för sig

Delarna mättes tillsammans (högst två mätningar), så siffrorna per del är domarens rad för det mått delen bär. Delarna rör var sitt
mått och påverkar inte varandras mått nämnvärt.

| del | var | vad | mått den bär | siffra (bas → a6) |
|---|---|---|---|---|
| A vredet | `installningar.ts`: `mjukhet: number` + standard `0.5`; `effekt.ts`: `mjukFall(cal) = 0,25 + 0,75 × mjukhet`, multipliceras på `fadeIntervalK` i AndningPuls (`p.fadeIntervalK`) och i nivåns `_tauS` | fallets tidskonstant: mjukhet 0 = ¼ av dagens fall, 1 = dagens (live 1,5 × slaget) | puls, vred-spärren (och troligen tak_spann) | puls 11,2 → 15,5 (+38 %, ≈ +7,7 p); fall 3,06 → 1,41 mellan vredets ändar (spärren klarad med marginal); tak_spann 21,0 → 24,8 (≈ +1,8 p) |
| B hörs pulsen | `effekt.ts`, fälten `_eHi/_eLo` + blocket "HÖRS PULSEN" före `form` | topp/dal av `frame.bassEnergy` följda på `ANDNING.slowMs` (befintlig); djupet = `beatDepth × klamp((sväng − 0,20)/0,15)`. Klockan och pulsen räknar vidare, bara djupet går ner | tyst | 1,27 → 0,18 (−86 %, ≈ +12,9 p) |
| C fallvakten | `effekt.ts`, fälten `_pbPrev/_formPrev` + raderna "FALLVAKTEN" efter `form` | när pulsdelen `djup × (w·pnEff + (1−w)·_nPn)` sjunker får `form` inte stiga över förra tickens värde | hack | 0,90 → 0,69 hack/s (−23 %, ≈ +5,8 p) |

Kostnad: **lika** 22,4 → 29,1 (≈ −6 p). Orsaken syns i utdata: med del A faller andningen snabbare (fallmedian 2,22) men nivåns fall
styrs i praktiken av takets långsamma fall (1,18, oförändrat) eftersom dess puls räknas ur `ceil`, och stigningen skiljer sig som
förut (andning ~6,7–7,8, nivå ~3,3–4,4 per 20 ms). Topp −26 ms mot basens −23 (inom spärren).

## Vad vredet gör
- **0 (hårdast):** fallet på en fjärdedel (τ ≈ 0,15–0,2 s vid 120–145 BPM): tydlig puls som sjunker nästan till taket × (1 − djup)
  före nästa slag. Puls 20,5, medel ~35.
- **0,5 (standard):** fallet 0,625 × dagens (τ ≈ 0,4 s): pulsen syns tydligare än i dag (14,8 mot 11,2) men ljuset står kvar mellan
  slagen.
- **1 (mjukast):** exakt dagens fall (fadeIntervalK, live 1,5 × slaget, högst fadeTauMax): mjuk andning, puls 11,2.

I alla tre lägen gäller B (ingen puls där basen inte svänger) och C (inga små vändningar i fallet).

## Mätning 2 (a6b) – vad den provade och varför den förkastas
Försökte laga lika och resten av hacket: (1) nivåns puls ur rå `bassEnergy` inom svängen (B:s topp/dal) med andningens stigtid,
(2) vakten åt båda hållen (ljuset får inte heller sjunka medan pulsen stiger). Resultat: hack 0,69 → 1,77 (fler vändningar både i
andning 305–990 och i nivå 65–193 per fil) och lika 29,1 → 31,6. Den råa basen är för orolig som pulskälla, och den dubbelsidiga
vakten slår av och på på pulsens små uppåtbulor. **Använd a6.**

## Tips till jokern
- Del B är den billigaste poängen (+13 p, ett block, inga nya tidskonstanter) och kan sättas på vilken lösning som helst.
- Del C tar bara ~¼ av hacket. Resten ligger nästan helt i andningen (a6: 390 av 405 små vändningar i en fil), som +1-blippar mitt
  i fallet. I basen syns att taket stiger med `uppMs` efter varje kick; i a6 kommer en del troligen också från att B:s djup ändras.
  En lösning som lugnar taket självt (t.ex. symmetrisk följning) tar troligen mer, men det är inte mätt.
- lika kräver att nivåns fall följer samma τ som andningen, alltså att nivåns puls inte rids av takets långsamma fall; den råa basen
  (a6b) var fel väg.

KLAR a6 poäng 22.4 OK bästa a6
