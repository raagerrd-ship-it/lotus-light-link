# ble-driver

Fristående BLE-lampdriver för **Node.js + [@stoprocent/noble]** som styr en
BLEDOM/ELK-klass-lampa (9-byte `0x7e…0xef`-protokoll) över GATT.

Mappen har **inga imports utanför sig själv** — kopiera hela `ble-driver/` rakt
in i ett annat Node-projekt och styr en lampa. (Kräver Linux/BlueZ + noble med
rätt capabilities, t.ex. `setcap cap_net_admin,cap_net_raw+eip` på node-binären.)

## Snabbstart

```ts
import { setDeviceConfig, connectHardcoded, startKeepAlive, sendToBLE } from './ble-driver/index.js';

setDeviceConfig({ name: 'ELK-BLEDOM01', mac: 'BE:67:00:15:09:41' });

await connectHardcoded();
startKeepAlive();                // håll länken vid liv när inga färgwrites sker

// Skicka färger i en loop — senaste frame vinner om BLE är upptagen.
setInterval(() => {
  sendToBLE(255, 80, 0, 100);    // r,g,b,brightness(0–100)
}, 25);
```

## API

| Funktion | Beskrivning |
| --- | --- |
| `connectHardcoded()` / `disconnectHardcoded()` | Anslut/koppla från mål-lampan (scan → connect → anchor write). |
| `getHardcodedConnected().connected` | `true` om GATT-länken är uppe. |
| `sendToBLE(r,g,b,brightness)` | Queua senaste färg + ljusstyrka. Returnerar `'sent'` eller `'no-device'`. |
| `setIdleColor(r,g,b)` | Uppdatera idle-färg (keep-alive bär den). |
| `sendPower(on)` | Väck/släck LED-drivern (BLEDOM intern off-state). |
| `startKeepAlive()` / `stopKeepAlive()` | 200ms keep-alive mot supervision-timeout. |
| `setDimmingGamma()` / `getDimmingGamma()` | Justera dimring-gamma (standard 1,6). |
| `setSlotLeaseMs(ms)` | Minsta avstånd mellan faktiska writes. |
| `bleStats` | Write/latency/reconnect-statistik. |

## Konfiguration

- `setDeviceConfig({ name, mac })` — mål-lampan (default = projektets BLEDOM).
- `setLogger(fn)` — valfri loggfunktion (default: env-gated `LOTUS_DEBUG`).
- `setSlotLeaseMs(ms)` / `setDimmingGamma(v)` — runtime-tuning.
- `setRestartHook(({count,error}) => …)` — körs precis innan `process.exit(0)`
  vid N connect-fel i rad (noble HCI-stuck → enda recovery är process-restart).

## Begränsningar

- Node-/noble-/Linux-beroende. Fungerar **inte** i webbläsare (ingen Web-BLE).
- En lampa i taget (singleton-state per process).
