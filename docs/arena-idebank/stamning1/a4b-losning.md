# a4: En modell för båda (stämning1)

**Idén.** Andning och nivå är samma formel, `ljus = grund + topp × hörs × puls`. Bara pulskällan skiljer: i andning är det klockans
slag (AndningPuls, oförändrad timing), i nivå analysatorns kickar (`frame.kickAnchorMs`, ny KickPuls). Båda källorna startar samma
kuvert (`pulsForm` → heartbeat.ts `pulseEnvelope`), så ljusstyrka och fadning blir desamma. Mjukhetsvredet sitter i formeln och styr
fadningen i båda: pulsens fall och grundens fall och stigning.

Bästa mapp: **a4b** (+9,6, OK). a4 (mätning 1) gav −3,7, OK.

## Domarens siffror (övning)

| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel |
|---|---|---|---|---|---|---|---|---|---|
| bas | +0,0 | 0,617 | 21,0 | 11,2 | 1,27 | 0,90 | 22,4 | −23 | 44 |
| a4 | −3,7 | 0,816 | 16,8 | 10,4 | 0,10 | 1,91 | 13,8 | −31 | 52 |
| a4b | **+9,6** | 0,808 | 23,2 | 14,5 | 0,09 | 2,11 | 10,4 | −29 | 53 |

Poängen för a4b per rad: tak_korr +3,1, tak_spann +1,0, puls +5,9, tyst +13,9, lika +10,7, hack −25 (klippt).

## DELAR (allt ligger i `src/kedjan/effekt.ts`: FORMEL, mjukhetAv, pulsForm, KickPuls och blocket LJUSFORMELN i `LotusEffekt.steg`)

| del | vad | mått den bär | siffra |
|---|---|---|---|
| D1 Ljusformeln | `form = grund + topp·hörs·(w·pnAndning + (1−w)·pnNivå)`. Ett och samma uttryck. Övergången w blandar bara pulskällorna. Ersätter `effektAndning(tak, beatDepth, …)` × 2 och nivåns min/max-spann (`_nHi/_nLo/_nPn`). | lika | 22,4 → 13,8 (a4) |
| D2 Hörs-grinden | `hörs` = basenergins sväng (max − min) de senaste 1,2 s, 0 under 0,18 och 1 över 0,30, glidande med 200 ms. Pulsen räknas alltid men visas bara när den hörs. | tyst | 1,27 → 0,10 / 0,09. Slag med sväng under 0,18 har spannet 1. |
| D3 Grunden ur energin | `frame.bassEnergy` 0,50..0,85 → 0,06..0,55, alltså aldrig släckt i musik. Därefter ett asymmetriskt steg: upp 250..500 ms, ner 600..1800 ms. | tak_korr, tak_spann | korr 0,617 → 0,808. Spann 23,2 (a4 med 0,40..0,90 → 0,10..0,55 gav 16,8). |
| D4 Mjukhetsvredet | `cal.mjukhet` (installningar.ts, standard 0,5). Pulsens fall-tau = (0,2 + 0,6·m) × slaget (tau-gränser 0,04..2 s). Grunden: ner 600 + 1200·m ms, upp 250 + 250·m ms. | vred-spärren, puls | puls 17,5 / 14,2 / 11,8 och fall 2,22 / 2,22 / 1,96 (m = 0 / 0,5 / 1). Spärren klaras på puls: 11,8 ≤ 0,85 × 17,5. |
| D5 Slagmedel i grunden (a4b) | Grundens förfilter är medlet över exakt ett slag (`frame.bpm`) i stället för en EMA på 350 ms. Det tar bort kickarnas krusning vid slagfrekvensen. | hack (avsikt) | Hjälpte inte: 1,91 → 2,11 (med D7:s större pulser samtidigt). |
| D6 Kickspärr (a4b) | KickPuls startar högst en puls per 0,8 slag. Förut gav basens mellanslag nivån ungefär dubbelt så många pulser som andningen, så den föll för snabbt (median 2,22 mot 1,11). | lika | 13,8 → 10,4 (tillsammans med D5 och D7) |
| D7 Större topp (a4b) | `topp = 0,40 × (0,55 + 0,45·tak01)`, förut 0,30 × (0,5 + 0,5·tak01). | puls | 10,4 → 14,5 |

Toppens läge mot slaget är −29 ms mot basens −23, alltså inom spärren på 15 ms. Andningens lead och stigning är orörda. Toppen hamnar
några ms tidigare för att grunden inte längre krusar uppåt efter kicken.

## Vredet

- **0 (hårdast):** snabbt fall (tau 0,2 slag), så pulsen faller nästan till grunden före nästa slag. Tydlig puls (17,5), och grunden
  faller på 0,6 s.
- **0,5:** fall-tau ett halvt slag, puls 14,2, grunden faller på 1,2 s.
- **1 (mjukast):** fall-tau 0,8 slag, så pulsen hinner bara falla ungefär 60 %. Pulsen syns fortfarande (11,8, vilket är basens
  nivå) men andas mjukt, och grunden faller på 1,8 s och stiger på 0,5 s.

## Det som återstår: hack (2,1/s mot basens 0,9, kostar 25 p)

Analysen av a4b:s utdata (ingen ny mätning) visar att vändningarna nästan bara är ±1 enhet vid nivåerna 30–60. Det är avrundning som
fladdrar (…50 49 50 49…) i pulsens platta svans. Där är pulsens fall långsammare än grundens små rörelser och kicktopparnas
amplitudvariation. D5 tog bort krusningen vid slagfrekvensen men inte detta.

Det som troligen lagar det, för en joker:
- låt pulsens fall nå noll på en bestämd tid (ändlig svans, t.ex. cosinusfall) i stället för en exponentiell svans, eller
- en riktningsmedveten hysteres på ±1 sist i formeln (a2:s mekanism).

Båda passar in i formeln utan att röra D1–D4.
