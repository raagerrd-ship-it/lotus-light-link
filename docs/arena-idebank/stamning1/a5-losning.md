# a5 Perceptuellt: lösning (stämning1)

**Idén.** Effekten räknar ljuset i den upplevda skalan L (pct = L^(3/gamma), gamma = cal.dimmingGamma) och formar pulsens fall
som en monoton kurva: exponentiell när vredet står på hårt, upphöjd cosinus när det står på mjukt. Pulsen syns bara där den hörs, får ett
djup som låses per puls, och taket byter mål med perceptuell hysteres och glider dit i ett S-format kaskadsteg, så att ljuset aldrig gör
små vändningar.

**Bästa mapp: `a5`** (+50,1, OK). `a5b` (+41,8, OK) lagade tak_korr men tappade hack, och hack väger tyngre.

## Domarens siffror (övning)

| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel | spärr |
|---|---|---|---|---|---|---|---|---|---|---|
| **a5** | **+50,1** | 0,351 | 19,8 | 18,5 | 0,00 | 0,39 | 8,0 | -31 | 32 | OK |
| a5b | +41,8 | 0,638 | 23,9 | 17,5 | 0,02 | 0,86 | 7,8 | -29 | 31 | OK |
| bas | 0,0 | 0,617 | 21,0 | 11,2 | 1,27 | 0,90 | 22,4 | -23 | 44 | OK |

Vredet i a5, i ordningen 0 / 0,5 / 1: fallets median per 20 ms är 2,22 / 3,33 / 3,06 och pulsen 21,5 / 18,2 / 15,6. Pulsen vid 1 är
0,73 av pulsen vid 0, så vredsspärren klaras med marginal.

## DELAR (alla i `src/kedjan/effekt.ts` utom D0)

| del | vad | bär måttet | siffra (a5 mot bas) |
|---|---|---|---|
| D0 | `mjukhet: number` med standardvärdet 0,5 i `installningar.ts`. Effekten läser `cal.mjukhet`, och `AndningPuls.mjuk` sätts före `steg`. | vredet | spärren OK: puls 21,5 → 15,6 |
| D1 **Kurvformen** | `kurva()` ersätter `pulseEnvelope` i `AndningPuls` och i nivå. Stigningen och hållningen är oförändrade, så toppen ligger kvar. Fallet är `(1-m)·e^(-3u)` plus `m·0,5(1+cos πu)`, över `(0,55 + 0,45m)` av slaget, och slutar nära 0 vid nästa slag. | puls | 11,2 → **18,5** (+13,0 p) |
| D2 **Upplevd skala** | Taket görs om till L = tak^(1/kap), pulsen läggs på i L som `L = takL·(B + D·(pn − pbar))` och resultatet förs tillbaka med `form = L^kap`, där kap = 3/gamma. Pulsen centreras på sitt medel (B = 0,65 och `pbar` = 0,2…0,5 efter vredet), så 2 s-medlet är detsamma med och utan puls. Djupet är `Dmax = (1-B)/(1-pbar)·(1-0,5m)`, så toppen når aldrig över taket och klipps inte. | puls, och tak_korr när pulsen slås av och på | ingår i pulsens siffra |
| D3 **Hörs-grinden** | Basenergins sväng (topp minus dal) räknas över 1 s ur `frame.bassEnergy` och ger grinden g = ramp 0,15…0,30. Under g = 0,5 visas ingen puls. Däröver är djupet 0,6…1,0 × Dmax. Pulsen fortsätter att räknas hela tiden. | tyst | 1,27 → **0,00** (+15,0 p) |
| D4 **Låst djup** | Djupet D byts bara i pulsens topp, eller sänks i dalen. Det hoppar aldrig mitt i ett fall eller en stigning, och det blir ingen puls på 1–3 procent. | hack, tyst | ingår i hack |
| D5 **Taket: hysteres + kaskad** | Taket byter mål först när nivån utan puls har flyttat minst 4 procent (räknat i procent ut, `B^kap·95` per takenhet). Sedan glider det dit i två EMA-steg på 250…750 ms efter vredet, en kritiskt dämpad S-kurva utan översläng. | hack | 0,90 → **0,39** (+14,2 p), men tak_korr sjunker 0,617 → 0,351 (−4,3 p) |
| D6 **Nivå med andningens kurva** | Nivåns puls kommer från basens kickar: en Schmitt-trigger i hörs-fönstrets spann (0,6 upp, 0,35 återställning), högst en kick per 0,6 slag. Den använder exakt `kurva()` med samma stigning, hållning, fall, grind och djup som andningen. | lika | 22,4 → **8,0** (+12,9 p) |

**För jokern:** D5 är en avvägning, och det visar `a5b`. Där minskar hysteresen när pulsen är djup (`hyst = 4·(1 − D/Dmax)`), målet är
frasens medel direkt utan fallet på 2,5 s, och glidningen tar 200…500 ms. Det gav tak_korr 0,638 och tak_spann 23,9, men hack 0,86. Ett
mellanläge, till exempel full hysteres när D = 0 men glidningen och målet från a5b, är det första jag skulle pröva. a5b lade också en
cosinusaxel på 30 % i toppen i alla lägen (`cos0`), vilket flyttade toppen från −31 till −29 ms (basen ligger på −23).

## Vredet

- **0 (hårdast):** ett snabbt exponentiellt fall över 55 % av slaget och mörkt mellan slagen. Djupet är fullt (Dmax 0,44 i L). Taket
  glider på 2 × 250 ms. Pulsen är 21,5 procent.
- **0,5 (standard):** hälften exponentiellt och hälften cosinus, över 78 % av slaget, med djupet × 0,75. Taket glider på 2 × 500 ms.
  Pulsen är 18,2 procent.
- **1 (mjukast):** ett cosinusfall som andas över hela slaget, utan knyck i början eller slutet, med djupet × 0,5. Taket glider på
  2 × 750 ms. Pulsen är 15,6 procent.

Alla lägen ger noll puls där pulsen inte hörs och samma kurva i andning och nivå.

## Att veta

- Ljuset blir mörkare totalt: medel 32 mot 44 i basen. Det kommer av B = 0,65 i L, som blir 0,49 av taket i procent. Höj B (till
  exempel 0,75) om det känns för mörkt. Pulsen blir då grundare.
- `cal.beatDepth` används inte längre av lotus-effekterna, eftersom djupet räknas ur B och vredet.
- `topp` ligger 8 ms före basen i a5, inom spärren på 15 ms.

KLAR a5 poäng 50.1 OK bästa a5
