/**
 * LAMPAN (lotus, output-sidan): vem som äger BLE-länken, spelar/pausar, viloläget med idle-färg och keep-alive, frånkopplingen
 * efter paus (lifecycle -> shutdownToIgnition), ägarvakten och mic-safe-mode. Utbrutet ur piEngine.ts 2026-11-30 utan att ändra
 * något.
 *
 * BLE owner-switch: EN väg åt gången: 'idle' (keep-alive @200ms bär idle-färg + länk), 'active' (sendToBLE per tick under play),
 * eller 'none' (BLE ej ansluten). Övergångar sker via onBleConnected/onBleDisconnected/setPlaying. Motorns tick returnerar tidigt om
 * owner !== 'active' (skydd mot sen tick som försöker skriva efter pause).
 */
import { sendToBLE, clearQueuedWrite, flushQueuedWriteNow, hasQueuedWrite, setIdleColor, startKeepAlive, stopKeepAlive } from './ble-driver/protocol.js';
import { triggerIdleDisconnect, getHardcodedConnected } from './ble-driver/connect.js';
import { isControllerDrainAttached, getOutstandingPackets } from './ble-driver/controllerDrain.js';
import { stopMic } from './alsaMic.js';
import { resetSubsystem } from './ble/subsystem-state.js';
import { loadIdleColor } from './installningar.js';
import { diag } from './diagnostik.js';
import { dlog } from './debugLog.js';

/** Det lampan behöver av resten av motorn. */
export interface LampaKrokar {
  /** Tick-loopen (tick-synken) startas/stoppas med play/paus. */
  loopStart(): void;
  loopStopp(): void;
  /** Ny session: effektens puls och form, OUTPUT:s dödband/fade och INPUT:s dt-klocka börjar om (TV-ankaret behålls). */
  nollstallKedjan(): void;
  /** Play: TV-ankaret får följa snabbt en stund (volymen kan ha bytts under pausen). */
  vaknar(): void;
  /** Klapp-läget håller motorn i aktivt läge. */
  arKlapp(): boolean;
}

export class Lampa {
  playing = false;
  owner: 'idle' | 'active' | 'none' = 'none';
  private ownerTimer: NodeJS.Timeout | null = null;

  // ── Idle-disconnect (2 min utan musik → koppla från lampan + stoppa ALSA) ──
  // Sparar ~20-25% CPU på Pi Zero 2 W under långa pauser. Reconnect triggas
  // enbart av Sonos PLAYING-event (audio-wake medvetet uteslutet pga rumssamtal).
  // Se mem://pi/runtime/idle-disconnect-policy.
  private _idleDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private _idleEnteredAt: number | null = null;
  private _idleColorPending = false;
  private _micPausedForIdle = false;
  private _lastPlayingChangeAt = 0;
  private static readonly PLAYING_DEBOUNCE_MS = 500;

  // ── Mic-safe-mode (FIX 15) ──
  // Sätts när mic-återställningens steg är uttömda: lampan låses på idle-färg
  // och ticken skriver inte längre från fruset mic-underlag.
  micSafeMode = false;

  constructor(private readonly k: LampaKrokar) {}

  forceIdleNow(): void {
    const idle = loadIdleColor();
    const r = idle[0] | 0, g = idle[1] | 0, b = idle[2] | 0;
    setIdleColor(r, g, b);
    // Reflektera idle-färgen i diagnostics så /api/live visar rätt
    // färg i UI:t. Ticken uppdaterar bara diag i playing-mode, så utan
    // detta visar UI:t 0,0,0 (svart) hela tiden lampan står i idle.
    diag.finalR = r;
    diag.finalG = g;
    diag.finalB = b;
    diag.brightnessPct = 100;
  }

  /** Status-getter för /api/status. Null om ingen idle-timer aktiv. */
  getIdleEnteredAt(): number | null { return this._idleEnteredAt; }
  isMicPausedForIdle(): boolean { return this._micPausedForIdle; }

  private clearIdleDisconnectTimer(): void {
    if (this._idleDisconnectTimer) {
      clearTimeout(this._idleDisconnectTimer);
      this._idleDisconnectTimer = null;
    }
    this._idleEnteredAt = null;
  }

  /** Publik nedrivning som lifecycle anropar vid PAUSED→IGNITION-övergång.
   *  Skickar idle-färg @ 100%, drainar HCI, stoppar keep-alive, BLE off, mic stop.
   *  Mid-flight aborts om this.playing flippar tillbaka. */
  async shutdownToIgnition(): Promise<void> { return this.handleIdleDisconnect(); }

  private async handleIdleDisconnect(): Promise<void> {
    this._idleDisconnectTimer = null;
    if (this.owner === 'none') {
      this._idleColorPending = true;
      this._idleEnteredAt = null;
      dlog('[Engine] shutdownToIgnition: BLE nere — idle-färg schemalagd till nästa connect');
      return;
    }
    this._idleColorPending = false;
    dlog('[Engine] Idle-disconnect: idle-färg @ 100% → drain HCI → BLE off → ALSA stop');

    // 1. Sista write: idle-färg @ full ljusstyrka så lampan står lyst efter disconnect.
    const idle = loadIdleColor();
    try { sendToBLE(idle[0], idle[1], idle[2], 100); } catch (e: any) {
      dlog(`[Engine] sendIdleFullBrightness failed: ${e?.message ?? e}`);
    }
    flushQueuedWriteNow();

    // 2. Vänta tills 1-slot + HCI-kön är tom så paketet faktiskt går iväg (max 500ms).
    const deadline = Date.now() + 500;
    while (hasQueuedWrite() || (isControllerDrainAttached() && getOutstandingPackets() > 0)) {
      if (Date.now() > deadline) {
        dlog('[Engine] Outstanding-wait timeout — fortsätter ändå');
        break;
      }
      await new Promise(r => setTimeout(r, 20));
      // Mid-flight abort: Sonos PLAYING kan komma in under drain-fönstret.
      // Då har wake-pathen i index.ts redan kallat alsaMic.startMic() och
      // ev. connectHardcoded() — vi får INTE fortsätta riva ner.
      if (this.playing) {
        dlog('[Engine] Idle-disconnect avbruten under drain — Sonos PLAYING kom emellan');
        this._idleEnteredAt = null;
        return;
      }
    }

    // 3. Stoppa keep-alive innan disconnect (förhindrar race med write-failure).
    stopKeepAlive();

    // 4. Disconnect (markeras som auto → Sonos PLAYING får reconnecta senare).
    try { await triggerIdleDisconnect(); } catch (e: any) {
      dlog(`[Engine] triggerIdleDisconnect failed: ${e?.message ?? e}`);
    }

    // Mid-flight abort #2: även efter triggerIdleDisconnect kan PLAYING ha
    // landat. Skippa stopMic så wake-pathens startMic() inte direkt dödas.
    if (this.playing) {
      dlog('[Engine] Idle-disconnect: BLE redan disconnectad men PLAYING kom — hoppar över stopMic');
      this._idleEnteredAt = null;
      return;
    }

    // 5. Stoppa ALSA-mic → ~20-25% CPU-besparing under idle.
    try {
      stopMic();
      // STATUSEN MASTE FOLJA VERKLIGHETEN (2026-09-22): subsystemet stod kvar pa 'ready' efter stopMic(), och da hoppade
      // bade lifecycle:s toMotorOn och POST /api/subsystem/mic/start over starten -> ALSA oppnades aldrig igen. Ljuset frots
      // pa sista bandvardet i 45 min (bara gridpulsen rorde sig). 'idle' = micen ar nere och far startas om.
      resetSubsystem('mic');
      this._micPausedForIdle = true;
      dlog('[Engine] ALSA-mic stoppad (subsystem → idle) — väntar på Sonos PLAYING-event');
    } catch (e: any) {
      dlog(`[Engine] stopMic failed: ${e?.message ?? e}`);
    }

    this._idleEnteredAt = null;
  }

  /** Anropas av connect-hardcoded EFTER lyckad anchor write.
   *  Keep-alive kör BARA i idle-mode. Under playing räcker tick-write-kedjan
   *  (med min 5 pkt/s garanti via stale-write-force i protocol.ts) för att
   *  hålla länken vid liv. Det hindrar att keep-alive bygger kö parallellt
   *  med active path. */
  onBleConnected(): void {
    if (this.owner !== 'none') return;
    this.owner = this.playing ? 'active' : 'idle';
    // Färsk session — rensa ev. pending idle-disconnect-timer + mic-paus-flagga.
    this.clearIdleDisconnectTimer();
    this._micPausedForIdle = false;
    if (!this.playing) {
      if (this._idleColorPending) {
        this._idleColorPending = false;
        dlog('[Engine] pending idle-färg → skickar direkt vid connect');
      }
      this.forceIdleNow();
      clearQueuedWrite();
      startKeepAlive();
      dlog(`[Engine] BLE connected → idle mode (keep-alive PÅ)`);
    } else {
      // Ren start: effektens puls och form börjar om, så första riktiga slaget ger en tydlig puls
      // i stället för att blandas med gammalt tillstånd från förra sessionen.
      // (TV-ankaret BEHALLS, 09-21: en ny sådd gav 6 min klättring vid varje paus/anslutning/omstart.)
      this.k.nollstallKedjan();
      stopKeepAlive();
      dlog(`[Engine] BLE connected → active mode (keep-alive AV — FFT-writes håller länken)`);
    }
  }

  /** Anropas av connect-hardcoded vid disconnect (peripheral.disconnect-event). */
  onBleDisconnected(): void {
    if (this.owner === 'none') return;
    this.owner = 'none';
    clearQueuedWrite();
    stopKeepAlive();
    // Rensa idle-timer (kan vara pending om disconnect kom innan timeout fyrade).
    this.clearIdleDisconnectTimer();
    dlog('[Engine] BLE disconnected → owner=none, keep-alive STOPPAD');
  }

  setPlaying(playing: boolean): void {
    if (!playing && this.k.arKlapp()) { dlog('[klapp] setPlaying(false) ignoreras i klapp-lage'); return; }
    const now = Date.now();
    const wasPlaying = this.playing;
    if (playing === wasPlaying) return;

    // Anti-flap debounce: Sonos kan rapportera PLAYING→STOPPED→PLAYING
    // inom <1s vid trackbyte. 500ms guard filtrerar bort snabba PAUSED-flaps.
    // VIKTIGT: debouncen gäller ENBART PLAYING→PAUSED. PLAYING måste alltid
    // släppas igenom omedelbart — annars riskerar vi att engine fastnar i
    // idle om en spurious PAUSED kom precis innan riktig PLAYING.
    //
    // BUGFIX 2026-05-02: tidigare returnerade vi UTAN att schemalägga
    // re-check, vilket innebar att PAUSED-eventet tappades för gott
    // (nästa poll såg playing===wasPlaying och tog tidig return). Det
    // gjorde att idle-disconnect aldrig triggade om paus skedde nära ett
    // trackbyte. Nu schemalägger vi en deferred re-call så state följer
    // verkligheten även när första PAUSED-flippen kommer för tidigt.
    if (!playing && now - this._lastPlayingChangeAt < Lampa.PLAYING_DEBOUNCE_MS) {
      const remaining = Lampa.PLAYING_DEBOUNCE_MS - (now - this._lastPlayingChangeAt);
      dlog(`[Engine] setPlaying(false) debounced — re-checkar om ${remaining}ms`);
      setTimeout(() => {
        // Vid re-check: om engine fortfarande tror att vi spelar OCH
        // ingen ny PLAYING har kommit emellan → applicera PAUSED nu.
        if (this.playing) this.setPlaying(false);
      }, remaining + 10);
      return;
    }
    this._lastPlayingChangeAt = now;

    this.playing = playing;
    dlog(`[Engine] setPlaying(${playing}) — wasPlaying=${wasPlaying}, owner=${this.owner}`);

    if (playing) this._idleColorPending = false;

    if (!playing) {
      // active → idle: effekten (puls och form) börjar om + force idle-färg, starta keep-alive.
      this.k.nollstallKedjan();   // TV-ankaret behålls (se onBleConnected)
      this.k.loopStopp();
      if (this.owner !== 'none') {
        this.owner = 'idle';
        clearQueuedWrite();
        this.forceIdleNow();
        startKeepAlive();
        dlog('[Engine] → idle mode (owner=idle, keep-alive PÅ — väntar på lifecycle.shutdownToIgnition)');
        // Lifecycle (engineLifecycle.ts) schemalägger shutdownToIgnition()
        // efter IGNITION_REENTRY_GRACE_MS och cancellerar om PLAYING kommer tillbaka.
      } else {
        dlog('[Engine] → idle mode (BLE ej ansluten)');
      }
    } else {
      // idle → active: stoppa keep-alive (tick-writes tar över), starta loop.
      // Keep-alive får ALDRIG köra parallellt med active path — det skulle
      // bygga kö i HCI-lagret.
      this.clearIdleDisconnectTimer();
      this.k.vaknar();
      this.k.loopStart();
      if (this.owner !== 'none') {
        this.owner = 'active';
        stopKeepAlive();
        dlog('[Engine] → active mode (owner=active, keep-alive AV, FFT-writes håller länken)');
      } else {
        dlog('[Engine] → active mode (BLE ej ansluten, loop startad men inga writes)');
      }
    }
  }

  /** Suspend engine output (for BLE tests etc.) — stops loop + keep-alive */
  suspend(): void {
    this.k.loopStopp();
    clearQueuedWrite();
    stopKeepAlive();
    dlog('[Engine] Suspended (BLE test mode)');
  }

  /** Resume engine output after suspend */
  resume(): void {
    this.k.loopStart();
    if (!this.playing && this.owner !== 'none') {
      this.owner = 'idle';
      this.forceIdleNow();
      startKeepAlive();
    }
    dlog(`[Engine] Resumed (${this.playing ? 'active' : 'idle'})`);
  }

  setMicSafeMode(on: boolean): void {
    if (this.micSafeMode === on) return;
    this.micSafeMode = on;
    if (on) this.forceIdleNow();
  }

  /** Ägarvakten (var 1 s): owner sätts normalt på flanker. Reparera bara när avvikelsen varit
   *  stabil i 3s — BLE-status kan pendla legitimt under ett connect-försök. */
  startaAgarvakt(): void {
    let ownerMismatch: 'connected' | 'disconnected' | null = null;
    let ownerMismatchSince = 0;
    this.ownerTimer = setInterval(() => {
      try {
        const connected = getHardcodedConnected().connected;
        const mismatch = connected && this.owner === 'none'
          ? 'connected'
          : (!connected && this.owner !== 'none' ? 'disconnected' : null);
        if (!mismatch) {
          ownerMismatch = null;
          ownerMismatchSince = 0;
          return;
        }
        if (mismatch !== ownerMismatch) {
          ownerMismatch = mismatch;
          ownerMismatchSince = Date.now();
          return;
        }
        if (Date.now() - ownerMismatchSince < 3000) return;
        ownerMismatch = null;
        ownerMismatchSince = 0;
        if (mismatch === 'connected') {
          console.warn('[Engine] owner-repair: BLE ansluten men owner=none → onBleConnected()');
          this.onBleConnected();
        } else {
          console.warn('[Engine] owner-repair: BLE nere men owner≠none → onBleDisconnected()');
          this.onBleDisconnected();
        }
      } catch {}
    }, 1000);
  }

  stoppaAgarvakt(): void {
    if (this.ownerTimer) { clearInterval(this.ownerTimer); this.ownerTimer = null; }
  }
}
