# Lotus Light Link — Pi Headless Runtime

Headless audio-reactive LED controller for Raspberry Pi Zero 2 W.
Event-driven engine using ALSA microphone + noble BLE + custom zero-alloc FFT.

## Architecture

```
┌──────────────────────────────────────────────────┐
│  Pi Zero 2 W: lotus.local (dedicated CPU core)   │
│                                                  │
│  INMP441 mic → ALSA PCM → high-shelf EQ          │
│       ↓ (128 samples / 2.9ms)                    │
│  Ring buffer → Blackman window → radix-2 FFT     │
│       ↓ [event-driven callback]                  │
│  PiLightEngine (20ms min interval / 50 Hz max)   │
│       ↓ (fire-and-forget, non-blocking)          │
│  noble → BLE GATT write-without-response         │
│       ↓ (20ms connection interval)               │
│  BLEDOM LED strip                                │
│                                                  │
│  Sonos SSE ← Sonos Gateway :3000                 │
│  Config API → :3050                              │
└──────────────────────────────────────────────────┘
```

---

## 🚀 Installation Guide

### Prerequisites

- Raspberry Pi Zero 2 W
- INMP441 I²S MEMS microphone (soldered to GPIO)
- MicroSD card (16GB+) with RPi OS Lite 64-bit
- WiFi configured
- SSH enabled

### Step 1: Flash SD Card

1. Download [Raspberry Pi Imager](https://www.raspberrypi.com/software/)
2. Choose **Raspberry Pi OS Lite (64-bit)**
3. Click ⚙️ and configure:
   - Hostname: `lotus`
   - Enable SSH (password or key)
   - WiFi SSID + password
4. Flash and boot the Pi

### Step 2: Wire the INMP441 Microphone

```
INMP441        RPi Zero 2 W
─────────────────────────────
VDD    → 3.3V          (pin 1)
GND    → GND           (pin 6)
SCK    → GPIO 18 / PCM_CLK  (pin 12)
WS     → GPIO 19 / PCM_FS   (pin 35)
SD     → GPIO 20 / PCM_DIN  (pin 38)
L/R    → GND           (vänster kanal)
```

### Step 3: Install

SSH into the Pi and run:

```bash
# One-liner install (replace with your GitHub URL):
export REPO_URL="https://github.com/raagerrd-ship-it/lotus-light-link.git"
curl -fsSL "https://raw.githubusercontent.com/raagerrd-ship-it/lotus-light-link/main/pi/setup-lotus.sh" | sudo bash

# Or manual:
sudo apt-get install -y git
git clone https://github.com/raagerrd-ship-it/lotus-light-link.git /opt/lotus-light
cd /opt/lotus-light
sudo bash pi/setup-lotus.sh
```

### Step 4: Reboot (first time only)

```bash
sudo reboot
```

The I²S audio overlay requires a reboot to activate.

### Step 5: Start & Verify

```bash
# Start the service
sudo systemctl start lotus-light

# Check status
sudo systemctl status lotus-light

# Watch logs
sudo journalctl -u lotus-light -f

# Test API
curl http://lotus.local:3001/api/status
```

You should see:
```
╔═══════════════════════════════════════════╗
║   Lotus Light Link — Pi Headless Runtime  ║
╚═══════════════════════════════════════════╝
  Tick: 30ms (33 Hz)
  Bridge: http://localhost:3000/api/sonos
[Boot] Starting ALSA microphone...
[Boot] Scanning for BLEDOM devices...
[Boot] ✓ All systems running
```

---

## 🔄 Updates (Manual Only)

Auto-update is **disabled**. New GitHub releases will NOT be deployed automatically.
PCC respects `runInstallOnRelease: false` + `autoUpdate: false` in `pi/services.json`.

### Manual Update

Trigger from PCC UI ("Update" button on the Lotus Light service), or via SSH:

```bash
sudo bash /opt/lotus-light/pi/update-services.sh
```

The update script fetches the latest release tarball, extracts to `/opt/lotus-light/`,
runs `chown -R pi:pi` on app + data dirs, and restarts `lotus-light-engine`.

### Re-enable Auto-Update

Set `runInstallOnRelease: true` and `autoUpdate: true` in `pi/services.json`, then redeploy.

---

## ⚙️ Configuration

### Environment Variables

Edit the systemd service to change defaults:

```bash
sudo systemctl edit lotus-light
```

Add overrides:
```ini
[Service]
Environment=BRIDGE_URL=http://localhost:3000/api/sonos
Environment=CONFIG_PORT=3001
Environment=TICK_MS=30
Environment=SSE_PATH=/events
Environment=STATUS_PATH=/status
Environment=POLL_INTERVAL_MS=2000
Environment=DISABLE_SSE=false
```

Then reload:
```bash
sudo systemctl daemon-reload
sudo systemctl restart lotus-light
```

### Sonos Gateway Config (runtime)

Point to your Sonos Gateway without restarting:

```bash
# Configure gateway URL
curl -X PUT http://lotus.local:3001/api/sonos-gateway \
  -H 'Content-Type: application/json' \
  -d '{
    "baseUrl": "http://localhost:3000/api/sonos",
    "ssePath": "/events",
    "statusPath": "/status",
    "pollIntervalMs": 2000
  }'

# Check current config
curl http://lotus.local:3001/api/sonos-gateway
```

This saves to `/opt/lotus-light/pi/data/` and persists across restarts and updates.

---

## 📡 Config API (port 3001)

| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/api/status` | BLE + Sonos + engine status |
| `GET` | `/api/calibration` | Current calibration |
| `PUT` | `/api/calibration` | Merge calibration patch |
| `PUT` | `/api/color` | Set RGB color `{r,g,b}` |
| `GET` | `/api/idle-color` | Get idle color |
| `PUT` | `/api/idle-color` | Set idle color `{color:[r,g,b]}` |
| `PUT` | `/api/tick-ms` | Change tick rate `{tickMs:30}` |
| `GET` | `/api/sonos-gateway` | Get Sonos gateway config |
| `PUT` | `/api/sonos-gateway` | Set Sonos gateway config |

---

## 🔧 Troubleshooting

### No sound from mic
```bash
# Check ALSA devices
arecord -l
# Test recording (Ctrl+C to stop)
arecord -D plughw:0,0 -f S16_LE -r 44100 -c 1 /tmp/test.wav
aplay /tmp/test.wav
```

If no device found: check I²S overlay and reboot.

### BLE not finding devices
```bash
# Check Bluetooth
bluetoothctl show
# Scan manually
bluetoothctl scan on
# Check Node.js capability
getcap $(which node)
```

### Service won't start
```bash
# Full logs
journalctl -u lotus-light --no-pager -n 50
# Manual run for debugging
cd /opt/lotus-light/pi && sudo node dist/index.js
```

### Update not working
```bash
# Run manually with output
sudo bash /opt/lotus-light/pi/update-services.sh
# Check engine status
systemctl status lotus-light-engine
```

---

## Files

| File | Description |
|---|---|
| `src/index.ts` | Main entry — boots all subsystems (uppstarten och main; delsystemens start ligger i `src/delsystem.ts`) |
| `src/alsaMic.ts` | ALSA mic → ring buffer → FFT bands (event-driven) |
| `src/fftRadix2.ts` | Custom zero-alloc radix-2 Cooley-Tukey FFT (512-point) |
| `src/nobleBle.ts` | noble BLE driver for BLEDOM protocol |
| `src/sonosPoller.ts` | Configurable SSE + poll for Sonos state |
| `src/piEngine.ts` | Headless LightEngine (AGC, smoothing, brightness) |
| `src/configServer.ts` | Express :3050 — REST API for config (startar servern; vägarna ligger efter ansvar i `src/vagar*.ts`, tillståndet i `src/serverTillstand.ts`) |
| `src/storage.ts` | File-based localStorage (`/opt/lotus-light/pi/data/`) |
| `setup-lotus.sh` | Full install script (deps, I²S, systemd) |
| `update-services.sh` | Auto-update script (GitHub → build → restart) |

## Dedikerad Pi Zero 2W — OS-checklista

Motorn kör bäst på en Pi som inte gör något annat. Kör en gång per färsk install:

```bash
# 1. Wifi power-save AV (ger 100–200ms latensspikar på BLE + Sonos-poll)
sudo iw dev wlan0 set power_save off
echo -e '[connection]\nwifi.powersave = 2' | sudo tee /etc/NetworkManager/conf.d/wifi-powersave-off.conf

# 2. Minimera GPU-minne (headless → mer RAM till motorn)
grep -q '^gpu_mem=' /boot/firmware/config.txt || echo 'gpu_mem=16' | sudo tee -a /boot/firmware/config.txt

# 3. Stäng av det som inte används
sudo systemctl disable --now triggerhappy avahi-daemon modemmanager cups 2>/dev/null

# 4. Mindre logg-I/O (journal i RAM, tak 32M)
sudo sed -i 's/^#\?Storage=.*/Storage=volatile/; s/^#\?RuntimeMaxUse=.*/RuntimeMaxUse=32M/' /etc/systemd/journald.conf
sudo systemctl restart systemd-journald

# 5. hcitool utan root (krävs för forceConnInterval)
sudo setcap 'cap_net_admin,cap_net_raw+eip' /usr/bin/hcitool
```

Efter omstart: verifiera i `/api/status` → `runtime`:

| Fält | Bra värde | Vad det betyder |
|---|---|---|
| `fftFps` | ~80 | Verklig FFT-takt (HOP=600 @ 48kHz). Lägre = ALSA tappar samples |
| `loopLagMsMax` | < 30 | Event-loop blockerad. > 100 = något tungt kör på samma kärna |
| `tickJitterMsMax` | < 10 | Avvikelse från tickMs=25. Höga toppar syns som ryckigt ljus |
| `overrunPerMin` | 0 | ALSA-overruns per minut (tappade samples). > 0 = motorn hinner inte tömma bufferten |
| `lateTickTotal` | ökar inte | Antal ticks som kom >1.5× tickMs sent sedan start |
| `analyserCost.msMax` | < 2.67 | Analysatorns budget per hop. Över = tysta sample-drops |

## Latency Budget


End-to-end latency from sound hitting the microphone to LED color change:

```
┌─────────────────────────────────────────────────────────────────┐
│  Stage                 │ Latency  │ Notes                      │
├────────────────────────┼──────────┼────────────────────────────┤
│  ALSA capture buffer   │  ~0.7ms  │ 32 samples @ 44.1kHz       │
│  High-shelf EQ         │  <0.1ms  │ 1-pole IIR, per-sample     │
│  Hann window + FFT     │  <0.5ms  │ Zero-alloc radix-2, N=1024 │
│  Engine tick           │  <0.3ms  │ AGC + smoothing + onset    │
│  BLE write             │  ~7ms    │ Write-without-response,    │
│                        │          │ 20ms fixed conn interval   │
├────────────────────────┼──────────┼────────────────────────────┤
│  TOTAL                 │  ~8.5ms  │ Sound → light              │
└─────────────────────────────────────────────────────────────────┘
```

### Key Optimizations

| Optimization | Impact |
|---|---|
| **Event-driven ticks** | FFT completion triggers engine immediately (no timer polling delay) |
| **Custom FFT** | Zero-alloc radix-2 with precomputed twiddle factors + bit-reversal table |
| **75% FFT overlap** | Trigger every 128 samples instead of 256 (~3ms faster response) |
| **Precomputed tick constants** | All `Math.pow` calls computed once on tickMs/calibration change |
| **BLE brightness LUT** | 101-entry lookup table replaces `Math.pow` per tick |
| **20ms connection interval** | Forcerat via `hcitool lecup` efter connect (default ~30ms; 7.5ms gav radio-överlast) |
| **Write-without-response** | Fire-and-forget GATT writes, non-reentrant guard prevents queueing |
| **Bitwise rounding** | `(x + 0.5) \| 0` replaces `Math.round` in hot path |
| **Zero allocation** | Static objects, pre-allocated Float64Arrays, no GC pauses |
| **CPU pinning** | Dedicated core (Core 1) with Nice=-5 priority |

### Tick Rate

The `tickMs` setting (default 20ms / 50 Hz) controls the **minimum interval** between engine ticks, not a polling rate. The engine processes immediately when FFT data arrives, provided enough time has elapsed:

```
FFT fires (~345 Hz) → Has tickMs elapsed? → YES → process immediately
                                           → NO  → schedule for remaining time
```

Adjustable via API: `curl -X PUT http://lotus.local:3050/api/tick-ms -d '{"tickMs":20}'`
Range: 20–200ms (50 Hz – 5 Hz)
