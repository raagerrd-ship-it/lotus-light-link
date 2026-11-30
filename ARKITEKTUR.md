# Kedjan och dess regler

*Gäller både lotus (`lotus-light-link`) och ladan (`dmx-control/pi-dmx`). Filen är identisk i båda repona. Ändras den, ändras den
på båda ställena. Omskriven 2026-11-30 efter ägarens ritning. Den äldre versionen (2026-09-23) ligger i `docs/arkiv/`.*

## De sju reglerna (ägaren 2026-11-30)

1. **Input** tar in låten, rå.
2. **Analysatorn** berättar om låten.
3. **Dirigenten** väljer effekt.
4. **Effekten** formar ljuset.
5. **Heartbeat** tonar ner, om effekten vill det.
6. **Output** anpassar bara till vad lamporna och rökmaskinen klarar.
7. **Motorn** kör delarna i ordning.

## Ritningen

Bild: `pi-dmx/docs/kedjan/agarens-ritning-motor-20261129.jpg`.

```
                       ┌─> LÅNGSAM ──> DIRIGENT ─┐
INPUT ──> GRUNDANALYS ─┤        ┆                 ▼
                       └─> SNABB ───────────> EFFEKT ──> HEARTBEAT ──> OUTPUT
                                                  └──── nej-vägen ────┘
└──────────────────────────────── MOTOR (ramen) ────────────────────────────────┘
```

- Den prickade linjen: effekten får läsa den långsamma informationen direkt, inte bara dirigentens val.
- **Motorn** ensam styr ordningen. Blocken anropar aldrig varandra. De får information, lämnar ett svar, och motorn för det vidare.
- Två takter: i ljudets takt (varje hopp) kör motorn grundanalysen och den snabba vägen. Den långsamma vägen räknar i en egen tråd,
  och motorn tar dess senaste svar utan att vänta. I lampans takt kör motorn dirigent → effekt → heartbeat → output.

## Vad varje block får och inte får göra

| Block | Får | Får inte |
|---|---|---|
| **Input** | Ta in ljudet rått (mic eller linje) och lämna det till analysatorn | Förstärka, jämna ut eller tolka för ljusets skull |
| **Analysatorn** | Ge all information om låten: nivå mot referens, bas, kick, tempo, klocka, etta, tillit, sektion, drop/minidrop, låtgräns, tystnad, låtminne | Forma ljus. Inga tal valda för hur ljuset ser ut (uttoning, spann, kurvor, hålltider för ögat). Ingen utjämning av signalen för ljusets skull |
| **Dirigenten** | Välja effekt ur systemets effektlista med nyckelknippor (alla nycklar krävs, hålltid per nyckel), och läsa analysatorns information | Räkna egen låtinformation eller läsa effektens interna räknare |
| **Effekten** | Forma ljuset på fullt: puls, rörelse, färg och palett. Lämna låtens energi separat till heartbeat. Säga om heartbeat ska användas (nej-vägen). Läsa snabb och långsam information | Mäta ljudet själv (rå mic-RMS, råspektrum) eller ha en egen klocka bredvid analysatorns |
| **Heartbeat** | Lägga låtens energi (när låten går upp och ner) på effektens fulla ljus, efter effekten. Energin går upp direkt och ner högst med fallets tid, som är systemets inställning | Ligga före effekten. Göra något när effekten valt nej-vägen (då går effektens fulla ljus orört förbi) |
| **Output** | Kalibrering mot hårdvaran: lampornas mappning, diodens gränser (tändpunkt, flimmer, minsta på-tid), rökmaskinens gränser (längsta puff, paus, uppvärmning), sändningen | Ljusform, färgval, sektionstak, ramp, TV-läge, beslut om när det ska röka |
| **Motorn** | Köra blocken i ordning, i rätt takt, och föra svaren vidare | Räkna något på ljuset eller låten |

Ägaren 11-30: "så effekten skall köra fullt, sen heartbeat på output, så vi får med när låten går upp och ner i energi". I lotus bryr sig
effekten bara om takt och energi, inte om vers eller refräng ("vi skulle ju inte bry oss om vers eller inte i lotus. bara takt och energi").
Senare samma dag: lotus båda effekter hoppar över heartbeat och följer låtens energi själva (taket = energins medel, nivå = energin direkt),
och heartbeat hör hemma i DMX ("jag tror heartbeat bäst hör hemma i DMX"). Output har bara lampans kalibrering: släckgränsen (ur
dimkurvan), dimkurvan (gamma 1,6 i båda) och färgkurvan; inget annat golv ("output skall enbart ha lampans släckgräns inget annat golv").

## Samma filer i båda systemen

| Delat (samma fil, md5-manifest och deployspärr) | Eget per system |
|---|---|
| Analysatorn (i dag 15 filer, `ANALYSER_SHARED.md5`) | Input (lotus: mikrofonen via ALSA; ladan: linjeingången) |
| Motorn (`kedjan/motor.ts`) | Effektlistan (lotus: nivå och andning; ladan: looks och effekter) |
| Dirigenten (`kedjan/dirigent.ts`) | Output (lotus: en BLE-list; ladan: åtta DMX-lampor och rökmaskinen) |
| Effektdelen (hur en effekt kopplas in) | Kalibreringen av hårdvaran |
| | Heartbeat: bara ladan (`kedjan/heartbeat.ts`, energilagret). Ägaren 11-30: "jag tror heartbeat bäst hör hemma i DMX". Lotus effekter styr nivån själva och tar alltid nej-vägen; motorns plats för heartbeat finns kvar, så motorn är samma fil |

## Läget (2026-11-30)

- **Lotus** följer ritningen (`pi/src/kedjan/`, utlagd 11-30). Kvar utanför ritningen: färgen, TV-läget och klappläget ligger i output,
  och showen ligger i `show.ts`.
- **Ladan** följer inte ritningen än: allt efter analysatorn ligger i `EffectEngine` (`engine/src/effects.ts`). Stegplanen står i
  `pi-dmx/docs/kedjan/dmx-mot-ritningen-20261130.md`, och läget i `pi-dmx/LAGET.md`.
