/**
 * Vägarna för BLE: motorstart, anslutning, livscykel, enhetsval, skanning, takt och autotune. Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { setItem } from './storage.js';
import { bleStats, getSlotLeaseMs, setSlotLeaseMs } from './ble/index.js';
import { requireEngine } from './serverTillstand.js';

export function bleVagar(app: Express): void {
  // ─────────────────────────────────────────────────────────────────────
  // Hardcoded BLE flow — den enda flödet UI:t använder.
  //
  // POST /api/ble/engine/start  → lazy-laddar noble + väntar poweredOn
  // POST /api/ble/connect        → scan-then-connect mot HARDCODED_DEVICE
  // POST /api/ble/disconnect     → kopplar från
  // ─────────────────────────────────────────────────────────────────────
  app.post('/api/ble/engine/start', async (_req, res) => {
    try {
      const { startBleEngineMinimal } = await import('./ble/engine-start-minimal.js');
      const r = await startBleEngineMinimal();
      if (r.ready) {
        res.json({ ready: true, durationMs: r.durationMs, rawState: r.rawState });
      } else {
        res.status(500).json({ ready: false, durationMs: r.durationMs, rawState: r.rawState, error: r.error });
      }
    } catch (e: any) {
      console.error('engine/start FEL:', e?.message ?? e);
      res.status(500).json({ ready: false, error: e?.message ?? String(e) });
    }
  });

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

  // POST /api/ble/power { on: boolean } — manuell power-toggle av lampans LED-driver.
  // BLEDOM har separat power-state från BLE-länk; denna endpoint tänder/släcker
  // lampan utan att röra connection. Auto-wake sker även automatiskt vid connect.
  app.post('/api/ble/power', async (req, res) => {
    try {
      const { on } = req.body ?? {};
      if (typeof on !== 'boolean') {
        return res.status(400).json({ ok: false, error: 'body needs { on: true|false }' });
      }
      const { sendPower } = await import('./ble-driver/protocol.js');
      const result = await sendPower(on);
      res.json({ ok: result === 'sent', result, on });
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

  // --- BLE write slot-lease (legacy alias: rate-limit) ---
  // Strict lease-slot: 1 tick = 1 BLE-paket. slotLeaseMs = engine.tickMs.
  // Detta endpoint exponerar samma värde under det gamla namnet för
  // bakåtkompatibilitet. Engine skriver över vid nästa setTickMs.
  app.get('/api/ble/rate-limit', (_req, res) => {
    const ms = getSlotLeaseMs();
    res.json({ minWriteIntervalMs: ms, slotLeaseMs: ms, maxHz: +(1000 / ms).toFixed(1) });
  });

  app.put('/api/ble/rate-limit', (req, res) => {
    const { minWriteIntervalMs } = req.body ?? {};
    const v = Number(minWriteIntervalMs);
    if (!Number.isFinite(v) || v < 5 || v > 100) {
      return res.status(400).json({ error: 'minWriteIntervalMs must be 5–100 (number) — overrides slot-lease tills nästa setTickMs' });
    }
    setSlotLeaseMs(v);
    res.json({ ok: true, minWriteIntervalMs: getSlotLeaseMs(), slotLeaseMs: getSlotLeaseMs(), maxHz: +(1000 / v).toFixed(1) });
  });

  // --- BLE connection params (live från noble) ---
  // Visar faktisk negotiated connection interval / latency / supervision timeout.
  // Om intervalMs är null = vi kunde inte introspekta noble's HCI-conn.
  // Om intervalMs ≥ 30ms = controllern föll tillbaka till default → BLE-länken
  // är långsam oavsett vad vi skickar i HCI-tweaks.
  // Kedje-svepet (2026-09-18): byt conn interval pa levande lank, noll omstart.
  app.put('/api/ble/interval', async (req, res) => {
    const units = Number(req.body?.units);
    if (!Number.isFinite(units) || units < 6 || units > 3200) return res.status(400).json({ error: 'units 6..3200' });
    const { setConnIntervalUnits } = await import('./ble-driver/forceConnInterval.js');
    const { getAttachedHandle } = await import('./ble-driver/controllerDrain.js');
    const { bleStats } = await import('./ble-driver/state.js');
    const r = await setConnIntervalUnits(units, getAttachedHandle, bleStats as any, (m) => console.log(m));
    res.status(r.ok ? 200 : 503).json(r);
  });
  // Jamnhet: gap mellan levererade ljuspaket (p90/median = 08-30-mattet).
  app.get('/api/ble/gaps', async (_req, res) => {
    const { getSentGapStats } = await import('./ble-driver/protocol.js');
    res.json(getSentGapStats());
  });

  app.get('/api/ble/conn-params', async (_req, res) => {
    try {
      const { getNoble } = await import('./ble-driver/noble-singleton.js');
      const { getAttachedHandle, isControllerDrainAttached } = await import('./ble-driver/controllerDrain.js');
      const handle = getAttachedHandle();
      const noble: any = getNoble();
      if (handle == null) {
        return res.json({ ok: false, attached: isControllerDrainAttached(), handle: null, error: 'no handle' });
      }
      const hci = noble?._bindings?._hci;
      const conn = hci?._aclConnections?.get?.(handle) ?? hci?._handles?.[handle];
      if (!conn) {
        return res.json({ ok: false, attached: true, handle, error: 'no conn object', hciKeys: hci ? Object.keys(hci).slice(0, 20) : [] });
      }
      const interval = conn.interval ?? conn.connInterval ?? null;
      const latency  = conn.latency  ?? conn.connLatency  ?? null;
      const sup      = conn.supervisionTimeout ?? conn.timeout ?? null;
      res.json({
        ok: true,
        attached: true,
        handle,
        intervalUnits: interval,
        intervalMs: typeof interval === 'number' ? +(interval * 1.25).toFixed(2) : null,
        latency,
        supervisionTimeoutUnits: sup,
        supervisionTimeoutMs: typeof sup === 'number' ? sup * 10 : null,
        connKeys: Object.keys(conn),
      });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  // --- BLE Auto-tune ---
  let _autotuneRunning = false;
  app.post('/api/ble/autotune', async (_req, res) => {
    if (_autotuneRunning) {
      return res.status(409).json({ error: 'Auto-tune already running' });
    }
    const engine = requireEngine(res);
    if (!engine) return;

    _autotuneRunning = true;
    const STEPS = [30, 25, 20, 15, 12, 10, 8, 7.5];
    const BLOCK_MS = 5000;
    const SETTLE_MS = 500;
    const originalTickMs = engine.getTickMs();
    const results: Array<{
      tickMs: number; stallReleases: number; writeFail: number;
      controllerStuck: number; sent: number; passed: boolean;
    }> = [];

    console.log(`[Autotune] Start — sweep ${STEPS.length} steg, ${BLOCK_MS}ms/steg, original=${originalTickMs}ms`);

    try {
      for (const step of STEPS) {
        engine.setTickMs(step);
        engine.restartTimer();
        await new Promise(r => setTimeout(r, SETTLE_MS));
        const stallStart = bleStats.writeStallReleaseCount ?? 0;
        const failStart = bleStats.writeFailCount;
        const stuckStart = bleStats.controllerStuckCount ?? 0;
        const sentStart = bleStats.sentCount;

        await new Promise(r => setTimeout(r, BLOCK_MS));

        const stallDelta = (bleStats.writeStallReleaseCount ?? 0) - stallStart;
        const failDelta = bleStats.writeFailCount - failStart;
        const stuckDelta = (bleStats.controllerStuckCount ?? 0) - stuckStart;
        const sentDelta = bleStats.sentCount - sentStart;
        const passed = stallDelta === 0 && failDelta === 0 && stuckDelta === 0;

        results.push({ tickMs: step, stallReleases: stallDelta, writeFail: failDelta, controllerStuck: stuckDelta, sent: sentDelta, passed });
        console.log(`[Autotune] tickMs=${step} → stallReleases=${stallDelta} writeFail=${failDelta} controllerStuck=${stuckDelta} sent=${sentDelta} ${passed ? '✓' : '✗'}`);
      }

      const passing = results.filter(r => r.passed);
      const lowestSafe = passing.length > 0
        ? passing.reduce((a, b) => (b.tickMs < a.tickMs ? b : a)).tickMs
        : originalTickMs;

      engine.setTickMs(lowestSafe);
      engine.restartTimer();
      setItem('tick-ms', String(lowestSafe));

      console.log(`[Autotune] Done — vald tickMs=${lowestSafe}ms (${passing.length}/${STEPS.length} steg klarade)`);
      res.json({
        ok: true,
        chosenTickMs: lowestSafe,
        chosenSlotLeaseMs: lowestSafe,
        originalTickMs,
        results,
      });
    } catch (e: any) {
      console.error('[Autotune] Error:', e);
      try { engine.setTickMs(originalTickMs); engine.restartTimer(); } catch {}
      res.status(500).json({ error: e?.message ?? String(e) });
    } finally {
      _autotuneRunning = false;
    }
  });

  app.get('/api/ble/autotune/status', (_req, res) => {
    res.json({ running: _autotuneRunning });
  });

  // --- BLE Fade Test borttaget 2026-04-21 ---
  // sendRawColor + fade-test endpoints raderade när BLE-arkitekturen reducerades
  // till två vägar (idle keep-alive + active sendToBLE). Test-verktyget användes
  // bara i dev/benchmark — inte i normal drift.
}
