# Pi-sidan: skript och systemd-enheter

Det här är filerna som får lotus-light att fungera på Raspberry Pi:n men som
inte är TypeScript — de bodde tidigare **bara på Pi:n** och fanns i inget repo.
Dör SD-kortet är de borta, och flera av dem bär hårdvunna lärdomar.

Kopiorna här är avbilder av vad som ligger i drift, för att kunna återskapa en
Pi. De deployas inte härifrån; installation sker för hand.

## bin/ → `/usr/local/bin/`

| Fil | Vad den gör |
|---|---|
| `lotus-ble-prime.sh` | **Den enda kända boten** när lampan inte kommer upp. Rensar bluetoothds inaktuella enhetspost, cyklar adaptern, och — avgörande — **scannar och ansluter i SAMMA bluetoothctl-session**. Utan scanningen hänger motorns direktanslutning i 30 s om och om igen. |
| `lotus-blewatch.sh` | Vakthund. Primar länken när BLE varit nere, och **startar motorn om den är stoppad** (stod tidigare `|| continue`, alltså blind för det värsta som kan hända). |
| `lotus-corpus.sh` | Spelar in en låt vid låtbyte. Läser låtpositionen ur motorns svar på `/api/raw-capture/start`, inte ur sin egen statusläsning — den senare gav offsets som var flera sekunder fel. Respekterar reglaget `recordEnabled`. |

## systemd/ → `/etc/systemd/system/`

Filer med `.d.` i namnet är drop-ins: `lotus-refine.d.cpu.conf` hör hemma som
`/etc/systemd/system/lotus-refine.service.d/cpu.conf`.

**CPU-fälten:** motorn har `CPUAffinity=1` i unit-filen och tunga bakgrundstjänster hålls
borta därifrån. Sedan 2026-09-21 utökar drop-in:en `analyser-split.conf` masken till `1 2`
(+ `AllowedCPUs=1 2`): den delade analysatorns worker (tempo/gridfas/sektion) behöver en egen
kärna, och 2 var ledig (0 = bakgrund/nginx/ui, 3 = blewatch). `bluetooth` har **medvetet inget fält** — att pinna bluetoothd
till en egen kärna tredubblade loopens fördröjning och fördubblade BLE:s
skrivlatens. Se `pi/src/ble-driver/protocol.ts` och projektminnet.

## Miljövariabler motorn läser (drop-ins under `lotus-light-engine.service.d/`)

| Variabel | Default | Betydelse |
|---|---|---|
| `LOTUS_SYNC_PROBE=1` | av | Skriver (position, rå-RMS) till `syncprobe.tsv` — blockerande, bara vid felsökning. |
| `LOTUS_BLE_LATENCY` | 0 | Slave latency. Frigör periferins radio, inte Pi:ns — intervallet är det som spelar roll. |
| `beatBpmGain` / `beatBpmKeep` (kal) | 0 / 0 | PLL:ens tempo-integrator (BPM per slag och enhet fasfel) och hur stor andel av analysatorns värde PLL:en får behålla/avvika vid hopp. **Tecknet på integratorn var inverterat** (kick före gridlinjen = gridet för långsamt → bpm *sänktes* till −4-klampen → konstant släp 50–80 ms) — rättat 2026-09-18, men även med rätt tecken skenade den på åttondelskickar (grindkant-jakten). Av tills en kick-baserad tempoestimator finns; nästa försök 1–2 med klamp ±3 % (tar bort heltalskvantiseringen, kan inte nå 2×). Tick-sparningen skriver hela cal-objektet: byt aldrig ett fälts semantik utan att byta namn. |
| PC-facit ur ljudet (`tools/tempo-facit-pc/`) | på när PC:n kör | **Katalogoberoende facit (2026-09-19).** Vid låtbyte +10 s fångar motorn 30 s @48 kHz (samma ljud som analysatorn, `startRawCapture(…, fullRate=true)`) till `<PCC_DATA_DIR>/snippets/` (kö max 30; hoppar över låtar med facit och manuell råfångst). PC:n **hämtar** (`GET /api/tempo/snippets` → `GET /api/tempo/snippet?key=`), räknar tempo på evidens (se verktygets README: kandidater pinnas, bas-onset på slagen, halvslagstest för oktav — 6/6 på syntetiskt test där librosas default gav 2/6) och skriver `PUT /api/tempo/facit` → cacheraden (`source: pc:…`, `rawBpm`, `candidates`, `pcConf`) + `setMetaTempo` → samma dom vid låtslut → samma oktavledtråd. Första skarpa varvet: "SAME SONGS" PC 106,1 vs analysatorn 106 → ok. Inga portar, ingen PC-adress på Pi:n. `GET /api/tempo/cache` = hela lärdatan. **Händelselogg + dropfångst (samma dag):** `<id>.events.json` (kick-ring, gridpulser, ljus 10 Hz, flaggor) bredvid WAV:en; `drop`-fångst = 15 s förbuffert (`enablePreroll`, 1,44 MB) + 15 s, utlöst av `dropCount` eller `POST /api/tempo/capture`; PC:n svarar med `pc {phase, level, onset, drop, descr}` / `dropEvents`. Första mätningen: kick −10 ms, puls −69 ms (grid ~60 ms sent), onset recall 0,39. |
| `useMetaTempo` (kal) | **av = FACIT-läge** | **Katalogtempo (2026-09-18, `tempoLookup.ts`) — facit för att lära analysatorn, inte styrning (användarens beslut samma kväll).** Med av: uppslag + dom mot analysatorn loggas per låt, men gridet går på analysatorn; per låt samlar motorn analysatorns bpm/konfidens (1 Hz) och kick-ringens intervallhistogram (var 5 s) och skriver vid låtbyte `learn {bpmMedian/Min/Max, confMedian, ringIntervalMs, ringRegular, ringN, ringPerBeat, durationS}` i `tempo-cache.json` bredvid facit-tempot (`[tempo] inlärning:`-rad). `ringPerBeat` 4 = fyra regelbundna transienter per analysatorslag ("Ego": analysatorn 86, ringen 172 ms ⇒ 172). Med `true` driver katalogen gridet (testläge). Mekanik: Vid låtbyte slås artist+titel (Sonos) upp i Deezers publika API (ingen nyckel, ~0,8 s från Pi:n): sök, ranka på titel+artist-likhet (Dice på bigram, `(Radio Edit)`/`feat.` bortskalat), hämta `bpm` för de bästa tills en har bpm>0. Motorn accepterar bara ett tempo som stämmer med analysatorn: kvot ½/1/2 (fönstret [80,160) viker oktaver — "Ego" är 172, analysatorn sa 86) eller ⅔/1,5 (analysatorns fantomer), ±5 %; annars `avvisat`. Tills analysatorn är säker (conf ≥0,6) gäller katalogen provisoriskt. Katalogens oktav viks utanför [70, 180] (Deezer ger "Dancing Queen" 200,7 → 100,4; "Ego" 172 stannar), råvärdet sparas i cachen. Status: `analyser.beatMode = 'katalog'` + `analyser.metaTempo {bpm, source, ratio, verdict, drives}`. Cache `tempo-cache.json` i PCC_DATA_DIR per låtnyckel (`songKey`): träff, negativt svar (7 dagar; nätfel cachas inte) och motorns dom + analysatorns värde = lärdata per låt. **Täckning:** Deezer har bpm 0 för många spår (Emil Assergård, Osman …) — källa 2 (GetSongBPM, kräver gratis nyckel + attribution) är nästa steg; katalogfri oktavregel ur kick-ringen (fyra regelbundna transienter per gridslag ⇒ 2×) är komplementet. Låtminnet (`useRecording`) går före katalogen när det har en träff. |

## Skrivs INTE hit

`replicate.token` och `songs.json` ligger under
`/var/lib/pi-control-center/apps/lotus-light/`. Nyckeln ska aldrig i repot.

## Motor-begärd prime (2026-09-17)

`sbin/lotus-ble-prime-req` → `/usr/local/sbin/`, `systemd/lotus-ble-prime.{path,service}`.

Motorn skriver `ble-prime.req` (MAC) efter **två `connectAsync timed out` i rad** — aldrig på
"Hittade inte" (remsan frånvarande, prime hjälper inte). Path-enheten kör hjälparen som root:
validera → **radera begäran först** → cooldown 120 s (`/run/lotus-ble-prime.last`) →
`touch /run/lotus-ble-prime.lock` → `systemctl stop` → `lotus-ble-prime.sh` → `start` → släpp lås.
**blewatch hoppar över hela sin iteration medan låset finns** — annars startar den motorn mitt
i prime (uppmätt 16:41). Samma sekvens som blewatch, men efter ~10 s i stället för 57–220 s.
Uppmätt utlösare: 8 timeouts på 97 s efter 11 h idle; `hci down/up` i prime.sh röjde det.

## En skribent av länkparametrar (2026-09-18)

`lotus-ble-interval.service` (+ `/usr/local/bin/lotus-ble-interval.sh`, `hcitool lecup --min 12 --max 12`
var 15 s på **vilken handle som helst**) är **borttagen**. btmon visade tre skribenter i konflikt —
remsans egen begäran (60–85 ms, supervision 1 s, auto-beviljad av kärnan), motorn var 25 s, och
tjänsten var 15 s → `Transaction Collision (0x23)` → `LL Response Timeout (0x22)` → länken dog vid
återanslutning. Nu är motorn (`forceConnInterval.ts`) enda skribenten: väntar 1,2 s in remsans
begäran, 5 försök, och re-assert var 25:e s **även efter give-up** (det var tjänstens enda riktiga
roll). Vill du tillbaka: `LOTUS_BLE_INTERVAL_UNITS` styr målet; tjänsten ska inte återinföras.
