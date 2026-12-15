/**
 * Vägarna för status och diagnostik: subsystemens start, health, live, perf, status, version och diagnostics.
 * Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { bleStats, BLE_BUILD_TAG, getDimmingGamma, getAllSubsystemStates, getSubsystemState, getSubsystemTransitions, type SubsystemId } from './ble/index.js';
import { FRAME_MS } from './alsaMic.js';
import { getRuntimeHealth, getBleDownForMs } from './runtimeHealth.js';
import { getPerf } from './perfStats.js';
// FIX 2: statiska imports i stället för await import() per request — interna
// moduler, ingen load-order-fara när servern lyssnar.
import { getHardcodedConnected, getLastDisconnectReason } from './ble-driver/connect.js';
import { getRestartHistory } from './restartLog.js';
import { getMicRecoveryStatus } from './micRecovery.js';
import { getLastSent } from './ble-driver/protocol.js';
import { isControllerDrainAttached, getQueuedPackets } from './ble-driver/controllerDrain.js';
import { getLifecycleState, isManualOverrideOff, getPendingShutdownInMs } from './engineLifecycle.js';
import { getSonosState, getPollerConfig, getSonosGatewayError, getSonosDataAgeMs } from './sonosPoller.js';
import { attachedMic, _starters, SERVICE_VERSION, GIT_COMMIT, GIT_COMMIT_SHORT, GIT_BRANCH, START_TIME, refreshVersionInfo, getEngine, getMic, requireEngine } from './serverTillstand.js';
import { _captureGet } from './vagarMatning.js';

export function statusVagar(app: Express): void {
  /** Sektionsminnet (workern) — EN sanning for bade /api/live och /api/status (2026-09-22: /api/status saknade det helt,
   *  sa den som bara tittade dar sag inga sektioner alls). null nar micen inte levererar nagon frame. */
  const sectionBlock = () => {
    const f: any = getMic()?.getLatestFrame?.();
    if (!f) return null;
    return {
      section: f.section, prev: f.prevSection, expectHighInMs: f.expectHighInMs,
      levelVsHighDb: +(f.sectionLevelVsHighDb ?? 0).toFixed(1), bars: +(f.sectionBars ?? 0).toFixed(1),
      repeatSim: +(f.repeatSim ?? 0).toFixed(2), index: f.sectionIndex ?? 0, tier: f.sectionTier ?? null,
      ageMs: Math.round(f.sectionAgeMs ?? 0),
    };
  };

  const startSubsystem = async (id: SubsystemId, res: any) => {
    if (!_starters) {
      return res.status(503).json({ error: 'Subsystem-starters inte attachade ännu' });
    }
    const before = getSubsystemState(id);
    // 'ready' racker inte for micen: efter stopMic() vid idle kan statusen ljuga (2026-09-22). Kravet ar att ALSA-capture
    // faktiskt lever - annars ska anropet starta om den, vilket ar hela poangen med den manuella vagen.
    const micDead = id === 'mic' && (attachedMic as any)?.isMicActive?.() === false;
    if (before.status === 'ready' && !micDead) {
      return res.json({ ok: true, alreadyReady: true, subsystem: before });
    }
    try {
      if (id === 'mic') await _starters.startMic();
      else if (id === 'sonos') await _starters.startSonos();
      else return res.status(400).json({ error: `Okänt subsystem: ${id}` });
      res.json({ ok: true, subsystem: getSubsystemState(id) });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e), subsystem: getSubsystemState(id) });
    }
  };

  app.post('/api/subsystem/mic/start',   (_req, res) => startSubsystem('mic', res));
  app.post('/api/subsystem/sonos/start', (_req, res) => startSubsystem('sonos', res));

  app.post('/api/diagnostics/manual-start-all', async (req, res) => {
    try {
      const { recordRestart } = await import('./restartLog.js');
      const detail = typeof req.body?.detail === 'string'
        ? req.body.detail
        : 'Användaren tryckte Starta allt / Starta om i UI';
      recordRestart('manual-start-all', detail);
      res.json({ ok: true });
    } catch (e: any) {
      res.status(500).json({ ok: false, error: e?.message ?? String(e) });
    }
  });

  // --- Health (Pi Control Center standard) ---
  app.get('/api/health', async (_req, res) => {
    refreshVersionInfo();
    const mem = process.memoryUsage();
    const { getHardcodedConnected } = await import('./ble-driver/connect.js');
    const c = getHardcodedConnected();
    const rss = Math.round(mem.rss / 1024 / 1024);

    let status: 'ok' | 'degraded' | 'error' = 'ok';
    if (rss > 100) status = 'degraded';

    res.json({
      status,
      service: 'lotus-light-engine',
      version: SERVICE_VERSION,
      uptime: Math.floor((Date.now() - START_TIME) / 1000),
      memory: {
        rss,
        heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        heapTotal: Math.round(mem.heapTotal / 1024 / 1024),
      },
      ble: {
        connected: c.connected ? 1 : 0,
      },
      timestamp: new Date().toISOString(),
    });
  });

  // --- Live (mager poll-endpoint, ~1 Hz från UI) ---
  // /api/status skickar restarts/transitions/subsystems/analyser/paletter som
  // det monterade UI:t inte läser. Denna returnerar bara de fält UI:t använder.
  app.get('/api/live', (_req, res) => {
    const sonos = getSonosState();
    const engine = getEngine();
    const c = getHardcodedConnected();
    const sent = getLastSent();
    let micTotal = 0;
    try { micTotal = getMic()?.getLatestBands?.()?.totalRms ?? 0; } catch {}
    res.json({
      ok: true,
      ble: { connected: c.connected ? 1 : 0, lastSent: sent },
      live: { inputLevel: Math.max(0, Math.min(1, micTotal)) },
      sonos: { playbackState: sonos?.playbackState ?? null, volume: sonos?.volume ?? null, songSure: (getMic() as any)?.getAnalyserBoundSure?.() ?? false /* LÅTENS MINNE: spåret räknas som EN låt */ },
      engine: engine
        ? { running: true, tickMs: engine.getTickMs(), hz: Math.round(1000 / FRAME_MS), palette: engine.getPalette(), tvMode: engine.isTvMode() }
        : { running: false, tickMs: null, hz: null, palette: [] },
      beat: engine?.getBeatInfo?.() ?? null,
      // Sektionsminnet (workern): sektion, forvarning (ms till vantad refrang, -1 ingen), niva mot senaste refrangen (dB)
      section: sectionBlock(),
      sync: (engine as any)?.getSyncDiag?.() ?? null,   // tick-synk mot BLE-rastret (raster.ts), mätare även när synken är av
      captureEnabled: _captureGet ? _captureGet() : false,
    });
  });


  // GC-stopp per sort, ticktid och händelseloopens fördröjning per minut - alltid på (perfStats.ts, 10-18, samma som dmx-control)
  app.get('/api/perf', (_req, res) => { res.json(getPerf()); });

  // --- Status (full app status) ---
  app.get('/api/status', async (_req, res) => {
    refreshVersionInfo();
    const sonos = getSonosState();
    const engine = getEngine();
    const c = getHardcodedConnected();
    // Live UI-strip: input/output/queue/palette/låt
    // Input = rå RMS efter mic-gain (samma källa som VU-mätaren i Avancerat).
    //   max(bass, midHi) * 4 → matchar VuMeter-skalningen (bassRms*400%) så att
    //   topp-stapeln i LiveStrip alltid visar samma värde som högsta band-stapeln
    //   i Avancerat. INNAN engine-smoothing/normalisering/dynamics.
    // Output = engine.brightnessPct (samma källa som /api/live).
    //   Detta är engine-resultatet efter floor/gamma/punch — INTE sista
    //   faktiskt sända BLE-paketet (som hoppas över vid små deltan / full kö).
    const diag = engine?.getDiagnostics?.() ?? null;
    let micTotal = 0;
    let micContentFrozenMs = 0;
    let micStableContentFrozenMs = 0;
    let analyserFrame: any = null;
    let analyserCost: any = null;
    try {
      const m = getMic();
      const b = m?.getLatestBands?.();
      if (b) { micTotal = b.totalRms ?? 0; }
      micContentFrozenMs = (m as any)?.getMicContentFrozenMs?.() ?? 0;
      micStableContentFrozenMs = (m as any)?.getMicStableContentFrozenMs?.() ?? 0;
      const f = (m as any)?.getLatestFrame?.();
      if (f) {
        analyserFrame = {
          bpm: f.bpm, bpmConfidence: f.bpmConfidence,
          // 'analys' = realtidsanalysen
          // 'katalog' = publicerat BPM (Deezer via Sonos artist+titel) som stamde med analysatorn
          beatMode: (getEngine() as any)?.metaTempo?.drives ? 'katalog' : 'analys',
          metaTempo: (getEngine() as any)?.metaTempo ?? null,
          memory: (getEngine() as any)?.memoryStatus ?? null,
          intensity: f.intensity, buildUp: f.buildUp, inRiser: f.inRiser,
          dropCount: f.dropCount, inZone: f.levelInZone, breaking: f.levelBreaking,
          level: f.level, kick: f.kick,
          profile: f.profile,
        };
      }
      // Kostnadsbudget: ms/hop @ 375 Hz. Överskrids 2.67 ms tappar ALSA samples
      // TYST — mät detta, inte CPU-%. Konsumeras (max/overBudget nollställs).
      analyserCost = (m as any)?.getAnalyserCost?.() ?? null;
    } catch {}
    // EN COHERENT KEDJA (2026-08-24): input-baren visar den LINJÄRA totalnivån
    // (levelVU efter Sonos-gain) — INTE max(bass, midHi), som är band-ANDELAR
    // normaliserade mot 0.5 och därför alltid pinnas nära 1.0 för det
    // dominerande bandet. outputBrightness är EXAKT lastSent.pct → bar = lampa.
    const inputLevel = Math.max(0, Math.min(1, micTotal));
    const sent = getLastSent();
    const lampPct = sent?.pct ?? (diag?.brightnessPct ?? 0);
    const outputBrightness = Math.max(0, Math.min(1, lampPct / 100));
    // Kö = bara noble's _aclQueue (mjukvarukö för vår handle), INTE pending.
    // pending=1 är normalt (paketet just nu i flygning till controllern) och
    // hör inte hemma i ett "kö"-mått — då skulle värdet alltid vara ≥1.
    let queueLen = 0;
    if (isControllerDrainAttached()) queueLen = getQueuedPackets();
    let lifecycleState: string | null = null;
    let lifecycleOverride = false;
    let pendingShutdownInMs: number | null = null;
    lifecycleState = getLifecycleState();
    lifecycleOverride = isManualOverrideOff();
    pendingShutdownInMs = getPendingShutdownInMs();
    res.json({
      ok: true,
      lifecycle: { state: lifecycleState, manualOverrideOff: lifecycleOverride, pendingShutdownInMs },
      ble: {
        connected: c.connected ? 1 : 0,
        downForMs: getBleDownForMs(),
        devices: c.connected ? [c.name] : [],
        stats: bleStats,
        lastSent: sent,                              // {r,g,b,brightness} | null
        outstanding: bleStats.controllerOutstandingCount ?? 0,
      },
      commit: GIT_COMMIT_SHORT,
      branch: GIT_BRANCH,
      version: SERVICE_VERSION,
      uptime: Math.floor((Date.now() - START_TIME) / 1000),
      startedAt: new Date(START_TIME).toISOString(),
      sonos,
      // Vilken gateway-adress motorn FAKTISKT använder + tydligt fel om den saknas.
      // Under flytten 2026-08-29 gick det inte att se adressen utan att läsa disk.
      sonosGateway: {
        gatewayUrl: getPollerConfig()?.baseUrl ?? null,
        error: getSonosGatewayError(),
        dataAgeMs: getSonosDataAgeMs(),
      },
      sonosGatewayError: getSonosGatewayError(),
      live: {
        inputLevel,                                  // 0..1 (rå RMS×4, matchar VU-meter)
        outputBrightness,                            // 0..1 (engine brightnessPct/100)
        buildUp: analyserFrame?.buildUp ?? 0,        // 0..1 pre-drop-tension
        micContentFrozenMs,                          // >0 = byte-identisk mic-buffert (I2S-wedge)
        micStableContentFrozenMs,                     // >0 = nästan konstant RMS under PLAYING
        micRecovery: getMicRecoveryStatus(),          // stegen: försökslogg + gaveUp (mic död)


        // Färg-rader visar nu Sonos-paletten (nuvarande + nästa låt) — inte
        // den faktiska BLE-utskickade färgen. UI:t bryr sig om "vad spelas",
        // inte om motorns mellanresultat.
        paletteCurrent: sonos?.palette ?? null,      // [r,g,b][] | null
        paletteNext: sonos?.nextPalette ?? null,     // [r,g,b][] | null
        track: sonos?.trackName ?? null,
        artist: sonos?.artistName ?? null,
        nextTrack: sonos?.nextTrackName ?? null,
        nextArtist: sonos?.nextArtistName ?? null,
        playbackState: sonos?.playbackState ?? null,
        queue: queueLen,
        autoGain: (getMic() as any)?.getAutoGainTable?.() ?? null,

      },
      engine: engine
        ? {
            running: true,
            tickMs: engine.getTickMs(),
            hz: Math.round(1000 / FRAME_MS),
            palette: engine.getPalette(),
            tvMode: engine.isTvMode(),
          }
        : {
            running: false,
            tickMs: null,
            hz: null,
            palette: [],
          },
      idle: engine
        ? {
            enteredAt: engine.getIdleEnteredAt?.() ?? null,
            disconnectInMs: engine.getIdleEnteredAt?.()
              ? Math.max(0, (engine.getIdleEnteredAt()! + 2 * 60 * 1000) - Date.now())
              : null,
            micPausedForIdle: engine.isMicPausedForIdle?.() ?? false,
            lastDisconnectReason: getLastDisconnectReason(),
          }
        : null,
      // Portable analyser-snapshot (parallell pipe, driver inget än — exponerad
      // för UI/framtida BPM-pulse, drop-orkestrering, mood-auto-select).
      analyser: analyserFrame,
      section: sectionBlock(),   // sektionsminnet aven har (samma kalla som /api/live)
      // Taktklockan: locked/bpm/phase/nextBeatMs/beatErr/slagstarter/leadMs
      beat: engine?.getBeatInfo?.() ?? null,
      analyserCost, // { msEMA, msMax, hops, overBudget, budgetMs } — larma om msMax>budgetMs
      measuring: (await import('./debugLog.js')).isDebugEnabled(),   // runtime/analyserCost/GC mats bara med felsokning pa (2026-10-04)
      // Runtime-hälsa: event-loop-lag, tick-jitter och verklig FFT-takt (80 Hz @ HOP=600).
      runtime: getRuntimeHealth(),

      // Restart-historik (senaste 20, nyaste sist) — UI visar reason + tid
      // så användaren ser om motorn dör ofta och varför.
      restarts: (() => {
        try { return getRestartHistory().slice(-20); }
        catch { return []; }
      })(),
      // Subsystem-transitions (senaste 30, nyaste sist) — visar varje gång ett
      // subsystem byter status (inkl. ready→error/idle), så vi kan se exakt
      // när och varför något föll bort utan journalctl.
      subsystemTransitions: (() => {
        try { return getSubsystemTransitions().slice(-30); }
        catch { return []; }
      })(),
      // Subsystem-states — UI visar vad som är aktivt under tändning vs motor.
      subsystems: (() => {
        try {
          const states: any = getAllSubsystemStates();
          // "ready" ska betyda LEVERERAR. Under flytten stod sonos=ready i flera
          // minuter medan noll data kom in → degraded efter 30 s utan data.
          const age = getSonosDataAgeMs();
          if (states?.sonos?.status === 'ready' && (age === null || age > 30_000)) {
            states.sonos = { ...states.sonos, status: 'degraded', error: age === null ? 'ingen data mottagen' : `ingen data i ${Math.round(age / 1000)}s` };
          }
          return states;
        } catch { return null; }
      })(),
    });
  });

  // --- Version ---
  app.get('/api/version', (_req, res) => {
    refreshVersionInfo();
    res.json({
      name: 'lotus-light-link',
      version: SERVICE_VERSION,
      commit: GIT_COMMIT,
      commitShort: GIT_COMMIT_SHORT,
      branch: GIT_BRANCH,
    });
  });

  app.get('/api/diagnostics', (_req, res) => {
    const engine = requireEngine(res);
    if (!engine) return;
    const mic = getMic();
    const diag = engine.getDiagnostics();
    const cal = engine.getCalibration();
    res.json({
      pipeline: diag,
      ble: bleStats,
      calibration: {
        dimmingGamma: getDimmingGamma(),
      },
      micGain: {
        effective: mic ? mic.getEffectiveGain() : null,
        health: mic ? mic.getMicHealth() : null,
      },

      build: { bleTag: BLE_BUILD_TAG },
    });
  });
}
