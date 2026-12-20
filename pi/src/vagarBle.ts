/**
 * Vägarna för BLE: anslutning, livscykel, enhetsval, skanning och paketgap. Flyttat ordagrant ur configServer.ts 12-15.
 * 12-20: vägarna utan anropare är borta (engine/start, power, rate-limit, interval, conn-params, autotune); motorn startar BLE själv i index.ts.
 */
import type { Express } from 'express';
import { setItem } from './storage.js';

export function bleVagar(app: Express): void {
  // ─────────────────────────────────────────────────────────────────────
  // Hardcoded BLE flow — den enda flödet UI:t använder.
  //
  // POST /api/ble/connect        → scan-then-connect mot HARDCODED_DEVICE
  // POST /api/ble/disconnect     → kopplar från
  // ─────────────────────────────────────────────────────────────────────
  app.post('/api/ble/connect', async (_req, res) => {
    try {
      // UI "Starta allt" → lifecycle tar över hela start-sekvensen
      // (BLE-minimal → mic ∥ connect). Rensar override först.
      const { userStartAll } = await import('./engineLifecycle.js');
      const { HARDCODED_DEVICE } = await import('./ble-driver/device-config.js');
      const { getHardcodedConnected } = await import('./ble-driver/connect.js');
      const started = await userStartAll();
      const c = getHardcodedConnected();
      if (c.connected) {
        res.json({ connected: true, name: HARDCODED_DEVICE.name, mac: HARDCODED_DEVICE.mac });
      } else {
        res.status(500).json({ connected: false, error: started.error ?? 'BLE-anslutning misslyckades (okänt drivrutinsfel)' });
      }

    } catch (e: any) {
      res.status(500).json({ connected: false, error: e?.message ?? String(e) });
    }
  });

  app.post('/api/ble/disconnect', async (_req, res) => {
    try {
      // UI "Stoppa" → lifecycle drar ner motorn och sätter override.
      const { userStopAll } = await import('./engineLifecycle.js');
      await userStopAll();
      res.json({ disconnected: true });
    } catch (e: any) {
      res.status(500).json({ disconnected: false, error: e?.message ?? String(e) });
    }
  });

  // POST /api/lifecycle/override { off: boolean }
  // Manuell override som blockerar Sonos-driven auto-start (TÄNDNING_AV).
  app.post('/api/lifecycle/override', async (req, res) => {
    try {
      const { off } = req.body ?? {};
      if (typeof off !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'body needs { off: true|false }' });
      }
      const { setManualOverrideOff, getLifecycleState } = await import('./engineLifecycle.js');
      setManualOverrideOff(off);
      res.json({ ok: true, override: off ? 'off' : null, state: getLifecycleState() });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  // ─────────────────────────────────────────────────────────────────────
  // BLE-enhetsval — upptäck & välj lampa istället för hårdkodad MAC.
  // GET  /api/ble/device   → { name, mac }   (aktuellt vald enhet)
  // PUT  /api/ble/device   → { name, mac }   spara + applicera
  // POST /api/ble/scan     → { devices: [{ name, mac, rssi }] }
  // ─────────────────────────────────────────────────────────────────────
  app.get('/api/ble/device', async (_req, res) => {
    try {
      const { HARDCODED_DEVICE } = await import('./ble-driver/device-config.js');
      res.json({ name: HARDCODED_DEVICE.name, mac: HARDCODED_DEVICE.mac });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? String(e) });
    }
  });

  app.put('/api/ble/device', async (req, res) => {
    try {
      const { name, mac } = req.body ?? {};
      if (typeof name !== 'string' || typeof mac !== 'string' || !/^[0-9a-fA-F:]{11,17}$/.test(mac)) {
        return res.status(400).json({ ok: false, error: 'body needs { name: string, mac: "AA:BB:..." }' });
      }
      const { setDeviceConfig } = await import('./ble-driver/device-config.js');
      setDeviceConfig({ name, mac });
      setItem('lamp-device', JSON.stringify({ name, mac }));
      res.json({ ok: true, device: { name, mac } });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  app.post('/api/ble/scan', async (req, res) => {
    try {
      const durationMs = Math.max(2000, Math.min(15000, Number(req.body?.durationMs) || 6000));
      const { startBleEngineMinimal } = await import('./ble/engine-start-minimal.js');
      await startBleEngineMinimal();
      const { scanForDevices } = await import('./ble-driver/connect.js');
      const devices = await scanForDevices(durationMs);
      res.json({ devices });
    } catch (e: any) {
      res.status(500).json({ error: e?.message ?? String(e) });
    }
  });

  // Jamnhet: gap mellan levererade ljuspaket (p90/median = 08-30-mattet).
  app.get('/api/ble/gaps', async (_req, res) => {
    const { getSentGapStats } = await import('./ble-driver/protocol.js');
    res.json(getSentGapStats());
  });

  // --- BLE Fade Test borttaget 2026-04-21 ---
  // sendRawColor + fade-test endpoints raderade när BLE-arkitekturen reducerades
  // till två vägar (idle keep-alive + active sendToBLE). Test-verktyget användes
  // bara i dev/benchmark — inte i normal drift.
}
