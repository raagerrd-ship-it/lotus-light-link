#!/usr/bin/env node
/**
 * Lotus Light Link — Headless Pi runtime (lazy-subsystem variant).
 *
 * Boot startar BARA configServer. Inga native-bindningar, inga subsystem
 * laddas förrän användaren explicit triggar dem:
 *   - BLE-motor:  POST /api/ble/engine/start (engine-start-minimal.ts)
 *   - Lampa:      POST /api/ble/connect      (connect-hardcoded.ts)
 *   - Mic:        POST /api/subsystem/mic/start
 *   - Sonos:      POST /api/subsystem/sonos/start
 */

import './v8Tiering.js';   // FORST: V8 optimerar om efter 100 anrop i st f 3000 (skrapet halveras, se filen)
import { installLocalStorageShim } from './storage.js';
installLocalStorageShim();

import { logDebugBanner, isDebugEnabled, dlog } from './debugLog.js';
logDebugBanner();

// B2: minimal crash-handler REDAN här. main() installerar de fullständiga
// (med restart-logg) långt senare — en krasch under boot-importerna lämnade
// tidigare bara ett tomt systemd-exit utan reason.
const bootCrash = (tag: string) => (e: unknown) => {
  console.error(`[Fatal/boot:${tag}]`, e);
  process.exit(1);
};
const _bootUncaught = bootCrash('uncaughtException');
const _bootRejection = bootCrash('unhandledRejection');
process.once('uncaughtException', _bootUncaught);
process.once('unhandledRejection', _bootRejection);

import { getItem, setItem } from './storage.js';
import { SONOS_BUDDY_API_URL, alsaMic, sonos, engineInstance, _inflight, _sonosPlayingHandler, _lastSonosPlaying, startRecorder, ensureEngineInstance, startMicSubsystem, startSonosSubsystem, laddaConfigServer, laddaMic, settSonosPlayingHandler } from './delsystem.js';

// ── ISO-TIDSSTAMPEL PA VARJE LOGGRAD ────────────────────────────────────────
// systemd skriver stdout/stderr rakt till engine.log (StandardOutput=append:),
// utan journald och darmed utan tidsstamplar. Raderna bar bara "+NNNNms"
// relativt nagot som inte gar att aterskapa. Det gjorde det OMOJLIGT att
// korrelera BLE-tapp med refinerns uppladdningar — alltsa att avgora om WiFi
// faktiskt svalter BLE. Prefixet gor den fragan matbar.
{
  const _stamp = (fn: (...a: any[]) => void) => (...a: any[]) => fn(new Date().toISOString(), ...a);
  console.log = _stamp(console.log.bind(console));
  console.warn = _stamp(console.warn.bind(console));
  console.error = _stamp(console.error.bind(console));
}

// Applicera ev. tidigare vald BLE-lampa (annars seed:a BLEDOM01 default).
// Måste ske före första connect så connect.ts läser rätt target.
void (async () => {
  try {
    const savedDevice = getItem('lamp-device');
    if (savedDevice) {
      const d = JSON.parse(savedDevice);
      if (d?.name && d?.mac) {
        const { setDeviceConfig } = await import('./ble-driver/device-config.js');
        setDeviceConfig({ name: d.name, mac: d.mac });
        console.log(`[boot] BLE-lampa från sparat val: ${d.name} (${d.mac})`);
      }
    } else {
      const defaultDevice = { name: 'ELK-BLEDOM01', mac: 'BE:67:00:15:09:41' };
      setItem('lamp-device', JSON.stringify(defaultDevice));
      const { setDeviceConfig } = await import('./ble-driver/device-config.js');
      setDeviceConfig(defaultDevice);
      console.log(`[boot] BLE-lampa default seedad: ${defaultDevice.name} (${defaultDevice.mac})`);
    }
  } catch {}
})();
// lightRecorder borttaget (2026-06-02): inspelning/offline-playback avvecklad, allt körs realtime.

// PCC sätter PORT direkt på engine. Fallback: räkna från UI_PORT + 50
// (samma offset som services.json portOffset). Sista fallback: 3050.
const CONFIG_PORT = Number(
  process.env.PORT ??
  process.env.ENGINE_PORT ??
  process.env.BACKEND_PORT ??
  (process.env.UI_PORT ? Number(process.env.UI_PORT) + 50 : null) ??
  3050
);

// ─────────────────────────────────────────────────────────────────────────────
// Boot
// ─────────────────────────────────────────────────────────────────────────────
async function logRuntimePermissions(): Promise<void> {
  try {
    const fs = await import('node:fs');
    const uid = process.getuid?.() ?? -1;
    const gid = process.getgid?.() ?? -1;
    const groups = process.getgroups?.() ?? [];
    console.log(`[Boot/Perms] uid=${uid} gid=${gid} supplementary-gids=[${groups.join(',')}]`);


    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const capLines = status.split('\n').filter(l => l.startsWith('Cap'));
      for (const line of capLines) console.log(`[Boot/Perms] ${line}`);
    } catch {}

    try {
      fs.accessSync('/dev/rfkill', fs.constants.R_OK | fs.constants.W_OK);
      console.log('[Boot/Perms] /dev/rfkill: read+write OK ✓');
    } catch (e: any) {
      console.warn(`[Boot/Perms] /dev/rfkill: NO ACCESS (${e?.code}) — netdev-grupp saknas i processen`);
    }
  } catch (e: any) {
    console.warn('[Boot/Perms] kunde inte logga runtime permissions:', e?.message ?? e);
  }
}

async function main() {
  console.log('╔═══════════════════════════════════════════╗');
  console.log('║   Lotus Light Link — Pi Headless Runtime  ║');
  console.log('║   (lazy-subsystem variant)                ║');
  console.log('╚═══════════════════════════════════════════╝');
  console.log(`  Config API: :${CONFIG_PORT}`);
  console.log(`  Bridge: ${SONOS_BUDDY_API_URL}`);
  console.log('');

  await logRuntimePermissions();

  console.log('');
  console.log('  Tändning aktiv vid boot — Sonos PLAYING startar motorn automatiskt.');
  console.log('  Manuella override-endpoints (UI):');
  console.log('    BLE-motor:  POST /api/ble/engine/start');
  console.log('    Lampa:      POST /api/ble/connect / disconnect');
  console.log('    Mic/Sonos:  POST /api/subsystem/<mic|sonos>/start');
  console.log('    Lifecycle:  POST /api/lifecycle/override { off: true|false }');

  const configServer = await laddaConfigServer();
  configServer.startConfigServer(CONFIG_PORT);
  configServer.attachSubsystemStarters({
    startMic: startMicSubsystem,
    startSonos: startSonosSubsystem,
  });

  // (Playback-watchdog registreras EN gång längre ner — se FIX 24. Den tidigare
  //  duplicerade kopian här togs bort 2026-08-20: två 2s-timers med samma
  //  ansvar gav dubbla wakeups och risk för dubbel exit(1).)


  console.log('[Boot] ✓ configServer up — ignite() startar BLE-stack + sonos-poller');

  // ── Gemensam 1 Hz-scheduler (2026-08-20) ────────────────────────────────
  // Varje fristående setInterval är en egen timer-wakeup som konkurrerar med
  // tick-loopen på Zero 2W:s svaga kärnor. Watchdog (2s) och spotify-poll (5s)
  // körs nu från EN 1 Hz-timer med räknare istället för två egna timers.
  const secTasks: Array<{ everySec: number; fn: () => void; n: number }> = [];
  function everySeconds(everySec: number, fn: () => void): void {
    secTasks.push({ everySec, fn, n: 0 });
  }
  setInterval(() => {
    for (const t of secTasks) {
      if (++t.n < t.everySec) continue;
      t.n = 0;
      try { t.fn(); } catch { /* en task får aldrig döda schedulern */ }
    }
  }, 1000);

  // Runtime-hälsa (event-loop-lag, tick-jitter, FFT-fps) — samplas av samma timer.
  {
    const { sample } = await import('./runtimeHealth.js');
    everySeconds(1, () => {
      if (!isDebugEnabled()) return;   // halsoprovet = ren diagnostik, bara med felsokning (2026-10-04)
      let fftCount = 0;
      try { fftCount = alsaMic?.getFFTFrameCount?.() ?? 0; } catch {}
      sample(fftCount);
    });
  }


  // ── BLE-down-larm (FIX 8): när BLE tappas under MOTOR_ON fryser ljus-pipelinen
  // tyst — micen är frisk så ingen befintlig watchdog ser det. Larma EN gång per
  // nedtid. Ingen omstart utlöses; recordRestart används som händelselogg.
  {
    const { getHardcodedConnected } = await import('./ble/index.js');
    const lc = await import('./engineLifecycle.js');
    const { recordRestart } = await import('./restartLog.js');
    const { setBleDownForMs } = await import('./runtimeHealth.js');
    const ALARM_AFTER_MS = 15000;
    let downSinceMs = 0;
    let alarmed = false;
    everySeconds(1, () => {
      if (lc.getLifecycleState() !== 'MOTOR_ON' || getHardcodedConnected().connected) {
        downSinceMs = 0; alarmed = false; setBleDownForMs(0);
        return;
      }
      if (!downSinceMs) downSinceMs = Date.now();
      const downMs = Date.now() - downSinceMs;
      setBleDownForMs(downMs);
      if (!alarmed && downMs >= ALARM_AFTER_MS) {
        alarmed = true;
        console.error(`[BLE-Down] ljuset fryst ${downMs}ms — BLE ej ansluten under MOTOR_ON`);
        try { recordRestart('ble-down-light-frozen', `BLE nere ${downMs}ms under MOTOR_ON (ingen omstart)`); } catch {}
      }
    });
  }





  // ── Playback-Watchdog — analys-tick, inte BLE-delivery ──
  // 2026-08-25: BLE-leverans är asynkron 1-slot. Watchdogen får därför ALDRIG
  // hard-restarta för ren delivery-stall; den tittar på engineTickTotal. BLE får
  // hacka/droppa frames under WiFi-contention, men analys-ticken ska fortsätta.
  void (async () => {
    try {
      const { bleStats } = await import('./ble/index.js');
      const lc = await import('./engineLifecycle.js');
      const { getWriteDiag } = await import('./ble-driver/protocol.js');
      const { recordRestart, markGracefulShutdown } = await import('./restartLog.js');
      const { getRuntimeHealth, msSinceLastTick, getEngineTickTotal } = await import('./runtimeHealth.js');

      let lastEngineTicks = 0;
      let lastAudioCbs = 0;
      let stuckMs = 0;
      let recoveryAttempts = 0;
      const INTERVAL_MS = 2000;
      const STUCK_THRESHOLD_MS = 8000;
      const MAX_RECOVERY_ATTEMPTS = 3;

      everySeconds(INTERVAL_MS / 1000, () => {
        try {
          // Mic-stall fångas direkt, oberoende av lifecycle: utan audio-callbacks
          // finns ingen FFT och därmed ingen tick alls.
          if (alsaMic?.isMicStalled?.()) {
            alsaMic.restartCapture('mic-stall-watchdog');
          }

          // Motorn tickar bara nar den SPELAR (setPlaying(false) stoppar loopen). Efter PAUSED ligger lifecycle kvar i
          // MOTOR_ON i 180 s (cancellerbar shutdown) - da ar "inga ticks" korrekt vila, inte frysning. Kroniskt fel 09-15..09-21:
          // 1-3 'playback-watchdog-stuck'-omstarter per dag, alla ~10 s efter PAUSED.
          if (lc.getLifecycleState() !== 'MOTOR_ON' || (engineInstance as any)?.playing !== true) {
            stuckMs = 0;
            recoveryAttempts = 0;
            lastEngineTicks = getEngineTickTotal();
            lastAudioCbs = alsaMic?.getAudioCbStats?.().count ?? 0;
            return;
          }

          const curTickOk = bleStats.tickOkCount;
          const curEngineTicks = getEngineTickTotal();
          const curAudioCbs = alsaMic?.getAudioCbStats?.().count ?? 0;

          if (curEngineTicks !== lastEngineTicks) {
            stuckMs = 0;
            recoveryAttempts = 0;
            lastEngineTicks = curEngineTicks;
            lastAudioCbs = curAudioCbs;
            return;
          }

          stuckMs += INTERVAL_MS;
          if (stuckMs < STUCK_THRESHOLD_MS) return;

          // ── Frys-dump: säger definitivt vilket delsystem som står still ──
          const micFrozen = curAudioCbs === lastAudioCbs;
          const engineFrozen = curEngineTicks === lastEngineTicks;
          const wd = getWriteDiag();
          const rh = getRuntimeHealth();
          console.warn(
            `[Playback-Watchdog] FROZEN ${stuckMs}ms — tickOk=${curTickOk} ` +
            `engineTicks=${curEngineTicks} (${engineFrozen ? 'frozen' : 'running'}) ` +
            `audioCbs=${curAudioCbs} (${micFrozen ? 'frozen' : 'running'}) ` +
            `lastTickAge=${Math.round(msSinceLastTick())}ms ` +
            `writePending=${wd.writePending} pendingAge=${wd.pendingAgeMs}ms ` +
            `lastWriteAge=${wd.lastWriteAgeMs}ms slotLocked=${wd.slotLockedForMs}ms ` +
            `writeStallReleases=${bleStats.writeStallReleaseCount} ` +
            `writeSyncMax=${bleStats.writeSyncMaxMs}ms ` +
            `writeSyncSlow=${bleStats.writeSyncSlowCount} ` +
            `controllerStuck=${bleStats.controllerStuckCount} ` +
            `maxNativeCall=${rh.maxNativeCallMs}ms ` +
            `slowNative=${rh.slowNativeCallTotal}` +
            (rh.lastSlowNativeCall ? ` last=${rh.lastSlowNativeCall.op}/${rh.lastSlowNativeCall.ms}ms` : '')
          );

          recoveryAttempts++;
          if (recoveryAttempts <= MAX_RECOVERY_ATTEMPTS) {
            // Riktad soft recovery — återställ analyskedjan, aldrig BLE-delivery.
            if (micFrozen) {
              console.warn(`[Playback-Watchdog] soft recovery ${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS}: mic-capture restart`);
              alsaMic?.restartCapture?.('playback-watchdog');
            } else {
              console.warn(`[Playback-Watchdog] soft recovery ${recoveryAttempts}/${MAX_RECOVERY_ATTEMPTS}: engine tick scheduler restart`);
              try { engineInstance?.restartTimer?.(); } catch {}
            }
            stuckMs = 0;
            lastEngineTicks = curEngineTicks;
            lastAudioCbs = curAudioCbs;
            return;
          }

          // Alla riktade försök misslyckades → hård restart via systemd.
          const reason = micFrozen ? 'mic-capture' : 'engine-tick';
          console.error(
            `[Playback-Watchdog] engine tick still frozen after ${MAX_RECOVERY_ATTEMPTS} ` +
            `soft recoveries (${reason}). Exit(1) for systemd restart.`
          );
          try {
            recordRestart('playback-watchdog-stuck', `engineTick frozen ${stuckMs}ms, ${reason}, after ${MAX_RECOVERY_ATTEMPTS} soft recoveries`);
            markGracefulShutdown();
          } catch {}
          process.exit(1);
        } catch { /* watchdog must never crash */ }
      });
      console.log(`[Boot] Playback-Watchdog active (threshold ${STUCK_THRESHOLD_MS}ms, ${MAX_RECOVERY_ATTEMPTS} targeted soft recoveries first)`);

      // ── Content-Freeze-watchdog: tyst I2S-DMA-wedge matar byte-identisk buffert.
      // FIX 15: eskalering sker via mic-återställningens steg (ombindning → reboot →
      // ge upp), speglat från brew-control/spi_recovery.py. En intern reopen räcker
      // aldrig efter en ombindning — processen håller handtag på gamla styrenheten.
      {
        const { escalateMicRecovery, clearMicRecovery } = await import('./micRecovery.js');
        const { getSonosState } = await import('./sonosPoller.js');
        const CONTENT_FREEZE_MS = 4000;      // 4s byte-identiskt = otvetydig wedge
        const STABLE_CONTENT_FREEZE_MS = 15000; // heuristisk (EMA) → längre fönster
        const WDB_STUCK_MS = 20000;          // wdb rör sig <0.5 dB på 20s under PLAYING
        const WDB_TOLERANCE_DB = 0.5;
        const HEALTHY_CLEAR_MS = 60000;      // 60s varierande data → glöm försöken
        let contentSteps = 0;
        let wdbRefDb: number | null = null;
        let wdbRefAt = 0;
        let healthySince = 0;
        let lastContentTick = engineInstance?.getDiagnostics?.().tickCount ?? 0;
        let lastContentAudioCb = alsaMic?.getAudioCbStats?.().count ?? 0;

        const onGiveUp = () => { try { engineInstance?.setMicSafeMode?.(true); } catch {} };

        everySeconds(2, () => {
          try {
            if (lc.getLifecycleState() !== 'MOTOR_ON') {
              contentSteps = 0; wdbRefDb = null; healthySince = 0;
              lastContentTick = engineInstance?.getDiagnostics?.().tickCount ?? 0;
              lastContentAudioCb = alsaMic?.getAudioCbStats?.().count ?? 0;
              return;
            }
            const now = Date.now();
            const currentContentTick = engineInstance?.getDiagnostics?.().tickCount ?? 0;
            const currentContentAudioCb = alsaMic?.getAudioCbStats?.().count ?? 0;
            const tickAdvancing = currentContentTick > lastContentTick;
            const audioAdvancing = currentContentAudioCb > lastContentAudioCb;
            lastContentTick = currentContentTick;
            lastContentAudioCb = currentContentAudioCb;
            const frozenMs = alsaMic?.getMicContentFrozenMs?.() ?? 0;
            const stableFrozenMs = alsaMic?.getMicStableContentFrozenMs?.() ?? 0;
            const hardFreezeMs = frozenMs >= CONTENT_FREEZE_MS ? frozenMs : 0;
            const junkMsRaw = alsaMic?.getMicJunkChannelMs?.() ?? 0;
            const junkMs = junkMsRaw >= CONTENT_FREEZE_MS ? junkMsRaw : 0;   // skräpkanal (12-13): höger ≠ 0 i 4 s

            // Andra villkoret: flera av nattens frysningar hade micContentFrozenMs=0
            // medan micen var helt död — wdb låste sig på ett värde som varierade i
            // sista decimalen. Mät wdb-rörelse under Sonos PLAYING.
            const playing = /PLAYING/i.test(getSonosState().playbackState ?? '');
            const wdb = engineInstance?.getDiagnostics?.().wdb;
            let wdbStuckMs = 0;
            if (playing && tickAdvancing && audioAdvancing && typeof wdb === 'number' && Number.isFinite(wdb)) {
              if (wdbRefDb === null || Math.abs(wdb - wdbRefDb) > WDB_TOLERANCE_DB) {
                wdbRefDb = wdb; wdbRefAt = now;
              } else if (now - wdbRefAt >= WDB_STUCK_MS) {
                wdbStuckMs = now - wdbRefAt;
              }
            } else {
              wdbRefDb = null;
            }

            const freezeMs = Math.max(
              hardFreezeMs,
              junkMs,
              stableFrozenMs >= STABLE_CONTENT_FREEZE_MS ? stableFrozenMs : 0,
              wdbStuckMs,
            );

            if (freezeMs === 0) {
              contentSteps = 0;
              // Frisk mic i 60s → rensa försökslogg så en isolerad stall nästa
              // vecka inte räknas mot dagens försök.
              if (playing) {
                if (!healthySince) healthySince = now;
                else if (now - healthySince >= HEALTHY_CLEAR_MS) {
                  clearMicRecovery();
                  healthySince = now;
                }
              } else {
                healthySince = 0;
              }
              return;
            }
            healthySince = 0;
            contentSteps++;
            const kind = hardFreezeMs > 0 ? 'byte-identisk' : junkMs > 0 ? 'skräpkanal' : (wdbStuckMs > 0 ? 'wdb-låst' : 'nästan-konstant RMS');
            console.warn(`[Content-Freeze] mic-innehåll fruset ${freezeMs}ms (${kind}) — steg ${contentSteps}`);
            if (contentSteps === 1) {
              alsaMic?.restartCapture?.('content-freeze');       // steg 1: reopen ALSA (rör ej BLE)
            } else if (contentSteps >= 3) {
              // Reopen hjälpte inte → styrenheten, inte givaren. Stegen tar över.
              recordRestart('mic-content-freeze', `frozen ${freezeMs}ms (${kind}), reopen hjälpte ej`);
              markGracefulShutdown();
              escalateMicRecovery(`${kind} ${freezeMs}ms`, onGiveUp);
              contentSteps = 0;   // gav upp → sluta räkna, safe mode råder
            }
          } catch { /* watchdog must never crash */ }
        });
        console.log('[Boot] Content-Freeze-Watchdog active (byte-identisk buffert, skräpkanal 4s, nästan-konstant RMS, wdb-låst 20s med tick+audio-liveness)');
      }

    } catch (e: any) {
      console.warn('[Boot] Playback-Watchdog failed to start:', e?.message ?? e);
    }
  })();

  // Spotify-features auto-profil BORTTAGEN (2026-08-25): inga profiler —
  // Dirigenten har EN global inställnings-uppsättning.

  // ── Restart-log: detektera om förra processen dog ofrivilligt ──
  // noteBootStart() kollar om SESSION_MARKER finns kvar (graceful shutdown
  // skulle ha tagit bort den). Om ja → logga 'unknown-systemd-restart'
  // (täcker OOM-kill, segfault, kill -9 etc) såvida ingen explicit reason
  // redan loggats inom 5s (då har crash-handler eller BLE-fail-path hunnit
  // logga den specifika orsaken).
  const { noteBootStart, markSessionAlive, markGracefulShutdown, recordRestart } =
    await import('./restartLog.js');
  noteBootStart();

  // Wire ble-driverns restart-hook → restart-loggning (drivern är annars
  // fristående och loggar inget). Speglar tidigare inline-logik i connect.ts.
  // EN felsökningsbrytare (12-20): drivrutinens dlog går genom motorns dlog och följer PUT /api/debug/verbose.
  // Förr läste drivrutinen bara LOTUS_DEBUG vid start, så brytaren under drift gav inga rader från BLE.
  try {
    const { setLogger } = await import('./ble-driver/log.js');
    setLogger(dlog);
  } catch (e: any) {
    console.warn('[Boot] kunde inte koppla BLE-loggen:', e?.message ?? e);
  }

  try {
    const { setRestartHook } = await import('./ble-driver/connect.js');
    setRestartHook(({ count, error }) => {
      recordRestart('ble-consecutive-failures', `${count} consecutive failures, last error: ${error}`);
      markGracefulShutdown();
    });
  } catch (e: any) {
    console.warn('[Boot] kunde inte koppla BLE restart-hook:', e?.message ?? e);
  }

  // Hook in BLE-connect-callback: uppdatera session-marker när lampan ansluts
  // så restart-loggens uptimeBeforeMs blir korrekt. Additiv registrering —
  // engine:s egna callbacks sattes redan i ensureEngineInstance().
  try {
    const { setEngineBleCallbacks } = await import('./ble-driver/connect.js');
    setEngineBleCallbacks(() => { markSessionAlive(); }, () => {});
  } catch (e: any) {
    console.warn('[Boot] kunde inte koppla post-connect hook:', e?.message ?? e);
  }

  // ── Sonos-driven lifecycle (bil-tändning-modell) ─────────────────────────
  // Sonos playbackState är källan till sanning för om motorn ska köra.
  // (Den gamla /tmp/lotus-auto-reconnect-on-boot-flaggan är borttagen — den
  //  skrevs överallt men drev inget boot-beslut.)
  // Eager engine init: skapa engineInstance INNAN ignite() så lifecycle.toMotorOn()
  // kan kalla setPlaying(true) omedelbart utan race mot startMicSubsystem.
  try {
    await ensureEngineInstance();
    console.log('[Boot] ✓ engineInstance skapad eagerly (mic startas vid PLAYING)');
    // MIC-MODULEN VID UPPSTART (agaren 10-02): importen av alsaMic (native ALSA-bindning + analysatorn) tog ~1 s och gav
    // stallar 300-1100 ms forsta sessionen efter omstart. Nu laddas modulen och inspelaren vid boot; micen OPPNAS fortfarande
    // forst vid PLAYING (idle-regeln), sa inget ljud fangas i onodan.
    const tPre = performance.now();
    const alsaMic = await laddaMic();
    await startRecorder();
    console.log(`[Boot] ✓ mic-modul + inspelare forladdade (${(performance.now() - tPre).toFixed(0)} ms)`);
    // UPPVARMNING (2026-10-04, portad fran pi-dmx): analysatorns kod varms pa en skrapinstans i bakgrunden direkt efter boot
    // (05:00), sa forsta sessionen inte far JIT-stallarna (0,3-0,85 s). Se alsaMic.warmUpAnalyserInBackground.
    const wp = '/opt/lotus-light/warmup/warmup.wav';
    alsaMic.warmUpAnalyserInBackground(wp, (r: { hops: number; ms: number; secs: number } | null) => {
      if (r) console.warn(`[warmup] klar: ${r.secs.toFixed(0)} s ljud, ${r.hops} hop pa ${(r.ms / 1000).toFixed(1)} s (i bakgrunden)`);
      else console.warn(`[warmup] inte klar: avbruten (se raden ovan) eller ${wp} saknas/fel format (mono 16-bit 48 kHz)`);
    });
  } catch (e: any) {
    console.warn('[Boot] ensureEngineInstance fel:', e?.message ?? e);
  }

  void (async () => {
    try {
      const { ignite } = await import('./engineLifecycle.js');
      const { startBleEngineMinimal } = await import('./ble/engine-start-minimal.js');
      const {
        connectHardcoded, getHardcodedConnected,
        requestAutoReconnect, cancelAutoReconnect,
      } = await import('./ble-driver/connect.js');
      const { waitForConnectCooldown, setChurnHook } = await import('./ble-driver/connect-throttle.js');
      setChurnHook(({ attempts, pauseMs }) => {
        recordRestart('ble-churn-guard', `${attempts} connect-försök på 30s — pausar ${pauseMs}ms`);
      });
      await ignite({
        startBleEngineMinimal,
        startSonosSubsystem,
        startMicSubsystem,
        connectHardcoded: () => connectHardcoded(),
        getHardcodedConnected,
        requestAutoReconnect,
        cancelAutoReconnect,
        waitForConnectCooldown: () => waitForConnectCooldown(),
        getEngineInstance: () => engineInstance as any,

        onSonosPlayingChange: async (fn) => {
          settSonosPlayingHandler(fn);
          // Replay:a senast kända state — annars missas ett PLAYING som
          // anlände mellan startSonosSubsystem() och ignite().
          if (_lastSonosPlaying != null) await fn(_lastSonosPlaying);
        },
      });
    } catch (e: any) {
      console.warn('[Boot] ignite() fel:', e?.message ?? e);
    }
  })();

  // Crash-handlers: logga reason, exit. systemd Restart=always tar oss tillbaka.
  // Boot-handlarna lämnar plats åt dessa (annars dubbel-exit utan restart-logg).
  process.off('uncaughtException', _bootUncaught);
  process.off('unhandledRejection', _bootRejection);
  process.on('uncaughtException', (err) => {
    console.error('[Fatal/uncaughtException]', err);
    try {
      recordRestart('uncaught-exception', err?.stack ?? err?.message ?? String(err));
      markGracefulShutdown(); // säg åt nästa boot att INTE logga 'unknown' — vi har loggat reason
    } catch {}
    process.exit(1);
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[Fatal/unhandledRejection]', reason);
    try {
      const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
      recordRestart('unhandled-rejection', detail);
      markGracefulShutdown();
    } catch {}
    process.exit(1);
  });

  // Graceful shutdown — UI eller user-initiated. Markera session-marker
  // så nästa boot inte loggar en falsk 'unknown-systemd-restart'.
  const shutdown = async () => {
    console.log('\n[Shutdown] Cleaning up…');
    markGracefulShutdown();
    try { engineInstance?.stop(); } catch {}
    try { alsaMic?.stopMic(); } catch {}
    try { sonos?.stopSonosPoller(); } catch {}
    try {
      const { disconnectHardcoded } = await import('./ble-driver/connect.js');
      // Bounded (1500ms): ren disconnect om lampan hinner svara, annars ge upp
      // snabbt så processen alltid hinner ut innan systemd SIGKILL:ar.
      const timedOut = await Promise.race([
        disconnectHardcoded().then(() => false),
        new Promise<boolean>((r) => setTimeout(() => r(true), 1500)),
      ]);
      if (timedOut) console.warn('[Shutdown] BLE disconnect timeout (1500ms) — avslutar ändå');
    } catch {}
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  console.error('[Fatal]', err);
  process.exit(1);
});
