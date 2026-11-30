# Lotus-arenan stämning1: det snyggaste stämningsljuset, med ett mjukhetsvred

## Vad lotus är
Lotus är en LED-list i taket (en lampa över BLE) som styrs av en Raspberry Pi som lyssnar på musiken genom en mikrofon. Den är
stämningsbelysning. Kedjan (ägarens sju regler, gäller alltid):
1. Input tar in låten, rå. 2. Analysatorn berättar om låten. 3. Dirigenten väljer effekt. 4. Effekten formar ljuset.
5. Heartbeat tonar ner, om effekten vill det (lotus använder inte heartbeat: båda effekterna tar nej-vägen). 6. Output anpassar bara
till vad lampan klarar (släckgränsen ur dimkurvan, gamma 1,6, färgkurvan). 7. Motorn kör delarna i ordning.
Läs `C:\Users\richa\Desktop\Claude\lotus-light-link\ARKITEKTUR.md`.

Lotus har två effekter i `pi/src/kedjan/effekt.ts`. **Andning** körs när analysatorns takt är låst: ljuset pulsar på slaget ur
analysatorns klocka, under ett tak som följer låtens energi. **Nivå** körs när takten är osäker: samma tak och djup, men pulsen kommer
från energins kickar. Dirigenten (`kedjan/dirigent.ts`) väljer mellan dem med nycklar.

## Ägarens ord (2026-11-30, i källaren med lampan, ordagrant)
- "jag vill ju att 'taket' skall följa låtens energi" / "nu känns ljusets tak statiskt och bara takten läggs på"
- "Jag ritade nog variationen på takt för liten, jag vill ju fortfarande se den, beroende på fade-out. Men att taket följer låten"
  (teckningen: `C:\Users\richa\Desktop\Claude\dmx-control\pi-dmx\docs\kedjan\agarens-ljuskurva-20261130.jpg`: ljuset ligger på en
  nivå som följer ljudets energi, lågt i lugnt och högt i starkt, aldrig släckt, och varje slag lägger en topp ovanpå som stiger
  snabbt och faller lite långsammare)
- "målet är ju att båda Andning och Nivå skall se så lika ut det bara går. Ljusstyrke mässigt och fadning"
- "samt hörs ingen puls vill jag inte se en puls men den skall ju fortfarande 'räkna' i bakgrunden"
- "och 'mjukhet' är viktigt så den inte fladdrar när den ändrar nivå.. Tex. 86,85,84,85,83,78,80,79,78,77.. utan jämn kurva men ändå i takt"
- "vad tror du om arena för att göra det snyggaste stämningsljusslingan? Samt ett vred för att öka minska 'mjukheten' som vi styr om
  effekterna med?"
- Om nedtoningen: "behövs inte då den skall ju styras av [vredet]", alltså vredet styr fadningen.

## Uppgiften
Gör lotus effekter (andning och nivå) till det snyggaste stämningsljuset enligt orden ovan, med ett **mjukhetsvred**:
`cal.mjukhet`, 0..1, där 0 = hårdast (tydlig puls, snabbare fall) och 1 = mjukast. Lägg `mjukhet` i `installningar.ts` (typen och
standardvärdet 0,5) och låt effekterna läsa det. Vredet ska ge ett bra ljus i båda ändar, inte bara i mitten.

## Vad som får ändras
Bara `src/kedjan/effekt.ts` och `src/installningar.ts` i din egen kopia. Allt annat (analysatorn, dirigenten, motorn, output) är
låst; domaren diskar ändrade filer utanför de två. Effekten får läsa analysatorns ram (`info.frame`: bassEnergy, bpm, beatPhaseMs,
drum, onset, profile osv.) och forma ljuset hur den vill. Den får inte läsa rå ljuddata själv (mic-RMS, råspektrum) eller ha en egen
klocka bredvid analysatorns. Inga env-flaggor, ingen opt-in: koden ska vara den nya standarden.

## Domaren (den enda som dömer)
`C:\Users\richa\Desktop\Claude\lotus-light-link\pi\tools\arena\lotusdom.py`: läs filhuvudet. Måtten, vikterna och spärrarna står
där, med ägarens ord bredvid varje mått. Den kör varje variant genom en deterministisk rigg (lotus egen motor, analysatorn och en
fejkad klocka på riktiga inspelningar), med mjukhet 0, 0,5 och 1, och dessutom med nivå tvingad genom hela filen (för "lika").
Basens siffror på övningen:

| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | topp ms | medel |
|---|---|---|---|---|---|---|---|---|---|
| bas | +0.0 | 0.617 | 21.0 | 11.2 | 1.27 | 0.90 | 22.4 | -23 | 44 |

Basen har inget vred, så den får samma värden i alla tre lägen. Din variant blir diskad om vredet inte verkar (se filhuvudet).

## Arbetsgången
Arbetsmapp: `C:\Users\richa\Desktop\Claude\lotus-light-link\pi`. Körningen: `pi/.arena/stamning1/`.
1. Mätning 1: `mkdir .arena/stamning1/<id>` och `cp -r src .arena/stamning1/<id>/src`. Gör ändringen i
   `.arena/stamning1/<id>/src/kedjan/effekt.ts` (och `installningar.ts`). Mät:
   `PYTHONIOENCODING=utf-8 python tools/arena/lotusdom.py .arena/stamning1 --bara <id> --md`
   Domaren bygger, kör och skriver rankingen. Den har ett lås: en mätning åt gången, och den väntar själv. En mätning tar 2–4 min
   plus kön. Kör den i förgrunden med en timeout på 20 minuter, eller i bakgrunden och vänta på notisen. Avbryt den aldrig.
2. Mätning 2 (lagar det mätning 1 visade): en NY mapp `.arena/stamning1/<id>b/`, kopiera din `src` dit och ändra där. Mät med
   `--bara <id>b`. En mapp som redan är mätt ändras aldrig, för domaren återanvänder dess utdata.
3. **Högst 2 mätningar.** Egna körningar av riggen (`tools/arena/detRun.mjs`) räknas också som mätningar. Analys av utdata som redan
   finns är fri.
4. Kör aldrig `--mangd mellan` eller `--mangd kontroll`. De är domarens.
5. Skriv bara i dina egna mappar (`<id>`, `<id>b`). Ändra aldrig `pi/src`, `pi/dist`, domaren, riggen eller andras mappar. Läs inte
   andra deltagares mappar i den här rundan. Ingen git, ingen deploy, inga länkar och inga worktrees.

## Leveransen
`.arena/stamning1/<id>/losning.md` (eller i `<id>b` om mätning 2 är din bästa), med:
- idén i två meningar,
- en tabell DELAR: varje del av ändringen, vilket mått den bär, med siffran ur domaren (dina delar kan lyftas ut och kombineras med
  andras av en joker, så gör dem tydligt avgränsade),
- vad vredet gör i 0, 0,5 och 1,
- vilken mapp som är din bästa.
Svara sist med raden: `KLAR <id> poäng <x> <DISK|OK> bästa <mapp>`.
