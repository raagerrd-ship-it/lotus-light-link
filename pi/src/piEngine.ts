/**
 * PiLightEngine — lotus-ramen: startar, stoppar och kopplar ihop delarna (2026-11-30, ägarens ritning 11-29).
 *
 *   MOTOR (kedjan/motor.ts) kör blocken INPUT → (analysatorn) → DIRIGENT → EFFEKT → HEARTBEAT → OUTPUT i kedjan/.
 *   Delarna runt kedjan, en fil per roll:
 *     installningar.ts  kalibreringen, TV-överlägget, rå-läget, idle-färgen, tick-konstanterna
 *     show.ts           låtbytet, låtklockan, låtminnet och den inspelade showen (krokar i OUTPUT), synkmätningen mot micen,
 *                       landmärkesinspelningen, tempofacit/inlärningen
 *     tickSynk.ts       ticken i fas med radions anslutningshändelser, guard-svepet, rastermätaren
 *     lampa.ts          BLE-ägarskapet, play/paus, viloläget och frånkopplingen, ägarvakten, mic-safe-mode
 *     drift.ts          minnet och GC (tystnads- och låtbytesstädningen, GC-mätaren)
 *     diagnostik.ts     diagnostikbilden, taktinfon, ram-inspelaren, klapp-läget
 *
 * Pipeline: Mic PCM → analysatorn (alsaMic, band-ramen) ... tick i fas med radion → kedjan → BLE write.
 * Ljuset, takten och pulsen räknas i blocken (takten = analysatorns klocka), inte här.
 */
import { getLatestBands, onFluxReady } from './alsaMic.js';
import { clearQueuedWrite, setSlotLeaseMs, stopKeepAlive } from './ble-driver/protocol.js';
import { Motor } from './kedjan/motor.js';
import { LotusInput, type LotusInfo } from './kedjan/input.js';
import { Dirigent, type DirigentVal } from './kedjan/dirigent.js';
import { LotusEffekt, LOTUS_EFFEKTER, heartbeatFallMs, type LotusLjus } from './kedjan/effekt.js';
import { Heartbeat } from './kedjan/heartbeat.js';
import { LotusOutput } from './kedjan/output.js';
import { Installningar, type LightCalibration } from './installningar.js';
import { Show } from './show.js';
import { TickSynk, TICK_PERIOD_MS } from './tickSynk.js';
import { Lampa } from './lampa.js';
import { Drift } from './drift.js';
import { Diagnostik, Klapp, beatInfo, diag, type BeatInfo, type DiagSnapshot } from './diagnostik.js';
import { dlog } from './debugLog.js';
import { noteTick } from './runtimeHealth.js';

// Det som andra filer (index.ts, configServer.ts) hämtade ur piEngine före uppdelningen.
export { computeTickConstants, TV_CAL_DEFAULTS, loadTvCalibration, invalidateIdleColorCache, type LightCalibration, type TickConstants } from './installningar.js';
export { normalizeFixed, type DiagSnapshot, type BeatInfo } from './diagnostik.js';
export { TICK_PERIOD_MS } from './tickSynk.js';

export class PiLightEngine {
  private volume: number | undefined;
  private _running = false;
  private saveTimer: NodeJS.Timeout | null = null;
  /** Analys-tap: anropas per band-ram (~75Hz) med RÅ band/flux FÖRE ljus-estetik. (Frame-tapen ligger i OUTPUT.) */
  private _analysisTap: ((bassRms: number, midHiRms: number, totalRms: number, flux: number) => void) | null = null;

  // ── Delarna ──
  private readonly _inst: Installningar;
  private readonly _showen: Show;
  private readonly _synk = new TickSynk((): void => this.tickInner());
  private readonly _drift = new Drift();
  private readonly _diagn = new Diagnostik();
  private readonly _klapp = new Klapp();

  // ── KEDJAN (ritningen 11-29): blocken och motorn som kör dem. Samma info-objekt varje tick (inget skräp per tick). ──
  private readonly _eff = new LotusEffekt(TICK_PERIOD_MS, diag);
  private readonly _dir = new Dirigent<LotusInfo>(LOTUS_EFFEKTER, (i: LotusInfo): number => i.tickStart);
  private readonly _hb = new Heartbeat<LotusInfo, DirigentVal, LotusLjus>(heartbeatFallMs, (i: LotusInfo): number => i.tickMs || 18);
  private readonly _out = new LotusOutput();
  private readonly _info: LotusInfo = {
    frame: null, bands: null as any, level: 0, dtMs: 0, tickStart: 0, tickMs: 0, cal: null as any, tc: null as any,
    tv: false, klapp: false, takt: false, bpm: 0, visasMs: 0,
    pos: (): number | null => this._showen.songPositionMs,
    show: (pct: number): number => this._showen.steg(pct),
    showTvatt: (): number => this._showen.tvatt(),
    klappPa: false,
  };
  private readonly _inp = new LotusInput(this._info);
  private readonly _motor = new Motor<LotusInfo, DirigentVal, LotusLjus>(this._inp, this._dir, this._eff, this._hb, this._out);

  private readonly _lampa = new Lampa({
    loopStart: (): void => this._synk.startLoop(),
    loopStopp: (): void => this._synk.stopLoop(),
    nollstallKedjan: (): void => { this._eff.nollstallSession(); this._out.nollstallSession(); this._inp.nollstall(); },
    vaknar: (): void => { this._eff.ankareSnabbtTill = Date.now() + 20_000; },   // TV-ankaret: volymen kan ha bytts under pausen
    arKlapp: (): boolean => this._klapp.pa,
  });

  constructor(tickMs = 25) {
    this._inst = new Installningar(tickMs);
    this._showen = new Show(this._eff, this._out, this._inst);
    this._eff.nollstallForm();
    this._inst.rakna();
    setSlotLeaseMs(Math.round(TICK_PERIOD_MS * 0.6)); // synk: leasen får aldrig blockera nästa rasterfasade write
  }

  // ── Inställningar ──
  getTickMs(): number { return this._inst.tickMs; }
  setTickMs(ms: number) {
    this._inst.tickMs = ms;
    this._eff.nollstallForm();
    this._inst.rakna();
    setSlotLeaseMs(Math.round(TICK_PERIOD_MS * 0.6));
  }
  getCalibration(): LightCalibration { return this._inst.cal; }
  /** configServer läser `engine.cal` direkt (/api/toggles, statusens beatMode) - förr motorns eget fält. */
  get cal(): LightCalibration { return this._inst.cal; }
  reloadCalibration(): void { this._inst.reload(); }
  /** TV-lage pa/av (Sonos spelar htastream). */
  setTvMode(on: boolean): void {
    if (on === this._inst.tvMode) return;
    this._out.tvPctSm = -1;
    if (on) this._showen.tvBorjar();
    this._inst.setTvMode(on);
  }
  isTvMode(): boolean { return this._inst.tvMode; }
  /** PUT /api/tv-calibration: aterapplicera om TV-laget ar aktivt. */
  reloadTvCalibration(): void { this._inst.reloadTv(); }
  setRawMode(on: boolean): void { this._inst.setRawMode(on); }
  isRawMode(): boolean { return this._inst.rawMode; }
  setVolume(vol: number | undefined) { this.volume = vol; }

  // ── Färgen (OUTPUT) ──
  getPalette(): [number, number, number][] { return this._out.palette; }
  setColor(rgb: [number, number, number]) {
    this._out.colorTarget = [rgb[0], rgb[1], rgb[2]];
  }
  /** Palette — lagras i OUTPUT (färgen); färgen sätts via setColor vid låtbyte. */
  setPalette(palette: [number, number, number][]) {
    if (palette.length > 0) {
      const p = palette[0];
      this._out.colorTarget = [p[0], p[1], p[2]];
    }
    this._out.palette = palette;
    this._out.paletteVersion++;
  }
  /** Justera fade-tid i ms för övergången mellan gammal och ny palette-färg. */
  setColorFadeMs(ms: number) {
    this._out.colorFadeMs = Math.max(0, ms | 0);
    this._inst.rakna();
  }
  /** Sätt frame-tap (eller null för att koppla bort). */
  setFrameTap(cb: ((pct: number, r: number, g: number, b: number) => void) | null) {
    this._out.frameTap = cb;
  }
  /** Sätt analys-tap (rå band/flux per FFT-frame), eller null för att koppla bort. */
  setAnalysisTap(cb: ((bassRms: number, midHiRms: number, totalRms: number, flux: number) => void) | null) {
    this._analysisTap = cb;
  }

  // ── Showen och låtminnet ──
  setSongLookup(fn: ((artist: string, title: string) => { bpm: number } | null) | null): void { this._showen.setSongLookup(fn); }
  notifyCaptureStart(seconds: number, label: string): void { this._showen.notifyCaptureStart(seconds, label); }
  setMetaVerdictSaver(fn: ((artist: string, title: string, verdict: string, analyserBpm: number, ratio: number) => void) | null): void { this._showen.setMetaVerdictSaver(fn); }
  setLearnSaver(fn: ((artist: string, title: string, summary: Record<string, number>) => void) | null): void { this._showen.setLearnSaver(fn); }
  setMetaTempo(bpm: number, source: string, artist: string, title: string): void { this._showen.setMetaTempo(bpm, source, artist, title); }
  get metaTempo(): { bpm: number; source: string; ratio: number; verdict: string; drives: boolean } { return this._showen.metaTempo; }
  setSongOffsetSaver(fn: ((artist: string, title: string, ms: number) => void) | null): void { this._showen.setSongOffsetSaver(fn); }
  enableLandmarks(on: boolean): void { this._showen.enableLandmarks(on); }
  get songBpm(): number { return this._showen.songBpm; }
  onSonosPosition(posMs: number | null): void { this._showen.onSonosPosition(posMs); }
  songClockState() { return this._showen.songClockState(); }
  get songPositionMs(): number | null { return this._showen.songPositionMs; }
  get songSection(): string { return this._showen.songSection; }
  get memoryStatus() { return this._showen.memoryStatus; }
  notifyTrackChange(artist?: string | null, title?: string | null): void { this._showen.notifyTrackChange(artist, title); }

  // ── Lampan: BLE, play/paus, viloläge ──
  get playing(): boolean { return this._lampa.playing; }
  setPlaying(playing: boolean): void { this._lampa.setPlaying(playing); }
  onBleConnected(): void { this._lampa.onBleConnected(); }
  onBleDisconnected(): void { this._lampa.onBleDisconnected(); }
  async shutdownToIgnition(): Promise<void> { return this._lampa.shutdownToIgnition(); }
  getIdleEnteredAt(): number | null { return this._lampa.getIdleEnteredAt(); }
  isMicPausedForIdle(): boolean { return this._lampa.isMicPausedForIdle(); }
  setMicSafeMode(on: boolean): void { this._lampa.setMicSafeMode(on); }
  isMicSafeMode(): boolean { return this._lampa.micSafeMode; }
  suspend(): void { this._lampa.suspend(); }
  resume(): void { this._lampa.resume(); }

  // ── Drift (GC) ──
  gcIfNearLimit(why: string): void { this._drift.gcIfNearLimit(why); }
  gcNow(why: string): void { this._drift.gcNow(why); }
  get onQuietGc(): (() => void) | null { return this._drift.onQuietGc; }
  set onQuietGc(fn: (() => void) | null) { this._drift.onQuietGc = fn; }

  // ── Diagnostik ──
  getDiagnostics(): DiagSnapshot { return diag; }
  getBeatInfo(): BeatInfo { return beatInfo(this._eff, this._dir.val, this._inst.cal, this._showen.reacqUntil); }
  /** Pulsstarter (väggtid = slaget − lead) sedan sinceMs, kronologiskt - räknade i effekten andning (events.pulses för PC-analysens slagfas). */
  getRecentPulses(sinceMs: number): number[] { return this._eff.puls.pulser(sinceMs); }
  getSyncDiag() { return this._synk.getSyncDiag(); }
  setClapMode(on: boolean): void {
    this._klapp.satt(on); this._out.lastSentPct = -1; console.log(`[klapp] lage ${on ? 'PA' : 'AV'}`);
    if (on && !this._lampa.playing) this.setPlaying(true);
  }
  isClapMode(): boolean { return this._klapp.pa; }

  /** Initialize engine — call once at boot. Loop only starts when setPlaying(true). */
  start(): void {
    if (this._running) return;
    this._running = true;

    // Band-ramen: klapp-läget, tempofacit och analys-tapen. Ticken går på radiorastret (tick-synken).
    onFluxReady(() => {
      const flux = getLatestBands().flux;   // samma tal som alsaMic forr skickade som argument (satt strax fore anropet)
      if (this._klapp.pa) this._klapp.detect(flux);
      if (this._synk.aktiv && this._lampa.playing && this._lampa.owner === 'active') {
        const bands = getLatestBands();
        // Tempofacit och inlärning (statistik, styr inget ljus). Takten och pulsen räknas i blocken ur analysatorns klocka.
        this._showen.tempoFacit();
        // Analys-tap: rapportera RÅ band/flux (oförvrängd källa) @75Hz till recorder.
        if (this._analysisTap && bands) {
          this._analysisTap(bands.bassRms, bands.midHiRms, bands.totalRms, flux);
        }
      }
    });
    // Always start the loop — CPU is negligible
    this._synk.startLoop();
    // Keep-alive och idle-heartbeat startar INTE här — de startas först när
    // BLE faktiskt är ansluten (via onBleConnected från connect-hardcoded).
    // Annars spammar writeAsync mot null-device innan användaren tryckt connect.

    this.saveTimer = setInterval(() => this._inst.sparaOmAndrad(), 10_000);
    this._drift.startaGcMatare();
    this._synk.startaRasterMatare();
    this._lampa.startaAgarvakt();

    dlog(`[Engine] Initialized (${this._inst.tickMs}ms, loop always active, idle heartbeat until playback)`);
  }

  stop(): void {
    this._running = false;
    this._synk.stopLoop();
    clearQueuedWrite();
    stopKeepAlive();
    onFluxReady(null);
    if (this.saveTimer) { clearInterval(this.saveTimer); this.saveTimer = null; }
    this._lampa.stoppaAgarvakt();

    dlog('[Engine] Stopped');
  }

  /** Restart tick scheduling — preserves all smoothing state */
  restartTimer(): void {
    this._synk.stopLoop();
    if (this._lampa.playing) this._synk.startLoop();
    const tickMs = this._inst.tickMs;
    dlog(`[Engine] Timer restarted (${tickMs}ms min interval = ${(1000 / tickMs + 0.5) | 0} Hz max, ${this._lampa.playing ? 'active' : 'idle'})`);
  }

  /** Guard against NaN/Infinity corrupting smoothing state */
  private sanitizeState(): void {
    this._diagn.sanera();
    this._eff.sanera();
    this._out.sanera();
  }

  /** En tick (tick-synken anropar): lotus-ramen fyller sin del av informationen, MOTORN kör blocken (kedjan/motor.ts), sedan
   *  GC i tystnad och diagnostik. Ingen ljusmatematik här. */
  tickInner(): void {
    // Liveness, inte leverans: en stängd playing/BLE-grind är korrekt vila och
    // får inte tolkas som en wedgad motor av Playback-Watchdog.
    const _tickStart = performance.now();
    noteTick(_tickStart, this._inst.tickMs);

    // Mic-safe-mode: stegen är uttömda och micen är död. Lampan står i idle-färg
    // och får inte pulsa på fruset underlag.
    if (this._lampa.micSafeMode) return;

    // Skip processing när engine inte spelar ELLER när vi inte är BLE-active-owner.
    // Sista guard mot sen tick som anländer efter setPlaying(false) → annars
    // kan en mic-write krocka med keep-alive som just tagit över.
    if (!this._lampa.playing || this._lampa.owner !== 'active') return;

    try {
      // ── Lotus-ramens del av informationen ──
      const inf = this._info, inst = this._inst;
      inf.tickStart = _tickStart; inf.tickMs = inst.tickMs; inf.cal = inst.cal; inf.tc = inst.tc;
      inf.tv = inst.tvMode; inf.klapp = this._klapp.pa;
      // När paketet visas: radions nästa händelse (tick-synken). Effekten räknar pulsen för det ögonblicket.
      inf.visasMs = this._synk.visasMs();
      inf.klappPa = this._klapp.blixt(_tickStart);

      // ── MOTORN: INPUT → (analysatorn) → DIRIGENT → EFFEKT → HEARTBEAT → OUTPUT ──
      if (!this._motor.tick()) return;

      this._drift.efterTick(this._eff.tyst);
      this._diagn.efterTick(inf, this._eff, this._hb, this._out);
    } catch (e) {
      console.error('[Engine] tick error (recovering):', e);
      this.sanitizeState();
    }
  }
}
