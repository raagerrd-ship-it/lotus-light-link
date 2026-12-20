/**
 * Vägarna för inställningarna: kalibrering (musik och TV), färg, tick, mikrofon, dimgamma, auto-TV och Sonos-gatewayen.
 * Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { getItem, setItem, getJson } from './storage.js';
import { setDimmingGamma, getDimmingGamma } from './ble/index.js';
import { loadTvCalibration, TV_CAL_DEFAULTS } from './piEngine.js';
import { kandaNycklar, TV_KEYS } from './installningar.js';
import { getPollerConfig, stopSonosPoller, startSonosPoller, setAutoTvMode, getAutoTvMode, isLocalGatewayUrl, setSonosGatewayError, type SonosPollerConfig } from './sonosPoller.js';
import { attachedEngine, invalidateIdleColorCacheFn, getMic, requireEngine, requireMic } from './serverTillstand.js';

export function installningVagar(app: Express): void {
  // TV-kalibrering: overlay som slar in nar Sonos spelar TV (htastream). Egen
  // nyckel sa musikens kalibrering aldrig rors. Tomt body i PUT = defaults.
  app.get('/api/tv-calibration', (_req, res) => {
    res.json({ active: attachedEngine?.isTvMode() ?? false, calibration: loadTvCalibration(), defaults: TV_CAL_DEFAULTS });
  });
  app.put('/api/tv-calibration', (req, res) => {
    const merged = { ...loadTvCalibration(), ...kandaNycklar(req.body, TV_KEYS) };
    setItem('tv-calibration', JSON.stringify(merged));
    attachedEngine?.reloadTvCalibration();
    res.json({ ok: true, active: attachedEngine?.isTvMode() ?? false, calibration: merged });
  });

  app.get('/api/calibration', (_req, res) => {
    res.json(kandaNycklar(getJson<Record<string, unknown>>('light-calibration', {})));
  });

  app.put('/api/calibration', (req, res) => {
    const engine = requireEngine(res);
    if (!engine) return;
    const merged = kandaNycklar({ ...getJson<Record<string, unknown>>('light-calibration', {}), ...req.body });
    setItem('light-calibration', JSON.stringify(merged));
    engine.reloadCalibration();
    // `audioClock` i anropet styr ljudklockan i REALTID (A/B utan omstart, pi/tools/kick-ab.py). Sparas inte.
    if (req.body && 'audioClock' in req.body) {
      import('./alsaMic.js').then((m) => m.setAudioClockEnabled(!!req.body.audioClock)).catch(() => {});
    }
    res.json({ ok: true });
  });


  // --- Color ---
  app.put('/api/color', (req, res) => {
    const engine = requireEngine(res);
    if (!engine) return;
    // A4: typeof NaN === 'number' → NaN/negativa/>255 slank igenom. Klampa.
    const { r, g, b } = req.body;
    if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
      const c = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
      engine.setColor([c(r), c(g), c(b)]);
      res.json({ ok: true });
    } else {
      res.status(400).json({ error: 'Need finite r, g, b' });
    }
  });

  // --- Idle color ---
  app.get('/api/idle-color', (_req, res) => {
    res.json(getJson<number[]>('idle-color', [255, 60, 0]));
  });

  app.put('/api/idle-color', (req, res) => {
    const { color } = req.body;
    if (Array.isArray(color) && color.length === 3 && color.every((v) => Number.isFinite(v))) {
      const clamped = color.map((v: number) => Math.max(0, Math.min(255, Math.round(v))));
      setItem('idle-color', JSON.stringify(clamped));
      invalidateIdleColorCacheFn?.();
      res.json({ ok: true });
    } else {
      res.status(400).json({ error: 'Need color: [r,g,b]' });
    }
  });

  // --- Tick rate ---
  app.put('/api/tick-ms', (req, res) => {
    const engine = requireEngine(res);
    if (!engine) return;
    const { tickMs } = req.body;
    if (typeof tickMs === 'number' && tickMs >= 5 && tickMs <= 50) {
      engine.setTickMs(tickMs);
      engine.restartTimer();
      setItem('tick-ms', String(tickMs));
      res.json({ ok: true, tickMs, slotLeaseMs: tickMs });
    } else {
      res.status(400).json({ error: 'tickMs must be 5-50 (BLE slot-lease följer tick)' });
    }
  });

  // --- Microphone device ---
  app.get('/api/mic-device', (_req, res) => {
    const mic = getMic();
    res.json({ device: mic ? mic.getAlsaDevice() : (getItem('alsa-device') || 'hw:0,0') });
  });

  app.put('/api/mic-device', (req, res) => {
    const mic = requireMic(res);
    if (!mic) return;
    const { device } = req.body;
    if (typeof device === 'string' && device.length > 0) {
      mic.setAlsaDevice(device);
      setItem('alsa-device', device);
      res.json({ ok: true, device });
    } else {
      res.status(400).json({ error: 'Need device string (e.g. "hw:0,0")' });
    }
  });




   // --- Auto-gain toggle ---
   // Ingångens gain (12-20): ingen ratt — gainen sänks när sampeltoppen når taket och kryper upp mycket sakta, per Sonos-volym.
   app.get('/api/auto-gain', (_req, res) => {
     const mic = getMic();
     res.json({
       effective: mic ? mic.getEffectiveGain() : null,
       health: mic ? mic.getMicHealth() : null,
       table: mic ? mic.getAutoGainTable() : [],
     });
   });
   // --- Dimming gamma ---
  app.get('/api/dimming-gamma', (_req, res) => {
    res.json({ gamma: getDimmingGamma() });
  });

  app.put('/api/dimming-gamma', (req, res) => {
    const { gamma } = req.body;
    if (typeof gamma === 'number' && gamma >= 1.0 && gamma <= 3.0) {
      setDimmingGamma(gamma);
      setItem('dimming-gamma', String(gamma));
      res.json({ ok: true, gamma });

    } else {
      res.status(400).json({ error: 'gamma must be 1.0-3.0' });
    }
  });

  // --- Auto TV-mode ---
  app.get('/api/auto-tv-mode', (_req, res) => {
    res.json({ enabled: getAutoTvMode() });
  });

  app.put('/api/auto-tv-mode', (req, res) => {
    const { enabled } = req.body;
    if (typeof enabled === 'boolean') {
      setAutoTvMode(enabled);
      setItem('auto-tv-mode', enabled ? 'true' : 'false');
      res.json({ ok: true, enabled });
    } else {
      res.status(400).json({ error: 'Need enabled: boolean' });
    }
  });

  // --- TV-profil BORTTAGEN (2026-08-25): inga profiler längre ---


  // --- Record / Playback BORTTAGET (2026-06-02) ---
  // Inspelning/offline-playback och låt-studio är helt borttagna (2026-06-03).





  // --- Sonos gateway config ---
  // Gatewayen körs INTE på den här maskinen (flyttad 2026-08-29). En lokal adress
  // ignoreras med varning istället för att tyst frysa playbackState på IDLE.
  const normalizeSonosGatewayConfig = (config: Partial<SonosPollerConfig> | null | undefined): SonosPollerConfig => {
    const rawBaseUrl = typeof config?.baseUrl === 'string' && config.baseUrl.trim().length > 0
      ? config.baseUrl.trim().replace(/\/$/, '')
      : '';
    let baseUrl = rawBaseUrl;
    if (isLocalGatewayUrl(baseUrl)) {
      console.warn(`[Sonos] Gateway-adress ${baseUrl} pekar lokalt — ignoreras (gatewayen körs på en annan maskin)`);
      baseUrl = '';
    }

    return {
      baseUrl,
      ssePath: config?.ssePath ?? '/events',
      statusPath: config?.statusPath ?? '/status',
      pollIntervalMs: config?.pollIntervalMs,
      pollTimeoutMs: config?.pollTimeoutMs,
      disableSSE: config?.disableSSE,
    };
  };

  // /api/sonos-gateway/detect borttagen 2026-08-29: gatewayen (Sonos Buddy /
  // Cast Away) flyttades till brew-Pi:n, så en localhost-scan kan bara ge
  // felaktiga adresser. Adressen anges explicit i UI istället.


  app.get('/api/sonos-gateway', (_req, res) => {
    const savedRaw = getItem('sonos-gateway');
    let saved: SonosPollerConfig | null = null;
    if (savedRaw) {
      try {
        saved = normalizeSonosGatewayConfig(JSON.parse(savedRaw));
        if (savedRaw !== JSON.stringify(saved)) setItem('sonos-gateway', JSON.stringify(saved));
      } catch {}
    }

    const current = getPollerConfig();
    res.json({
      saved,
      active: current ? normalizeSonosGatewayConfig(current) : null,
    });
  });

  app.put('/api/sonos-gateway', (req, res) => {
    const config = normalizeSonosGatewayConfig(req.body);
    if (!config.baseUrl) {
      return res.status(400).json({ error: 'Need baseUrl (får inte peka på localhost/127.0.0.1 — gatewayen körs på en annan maskin)' });
    }
    setItem('sonos-gateway', JSON.stringify(config));
    stopSonosPoller();
    setSonosGatewayError(null);
    startSonosPoller(config).catch((e: any) => console.warn('[Sonos] Restart failed:', e.message));
    res.json({ ok: true, config });
  });
}
