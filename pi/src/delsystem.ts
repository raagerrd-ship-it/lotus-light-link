/**
 * Delsystemens start (lotus): inspelaren, motorn, mikrofonen och Sonos, och modulerna de håller. index.ts (uppstarten och
 * main) anropar starterna härifrån. Flyttat ordagrant ur index.ts 12-15.
 */
import { getItem } from './storage.js';
import { isDebugEnabled } from './debugLog.js';
import { orderPaletteByContrast } from './colorPick.js';
import { markSubsystemStarting, markSubsystemReady, markSubsystemError, getSubsystemState, type SubsystemId } from './ble/subsystem-state.js';

/** LANGFANGST FOR SEKTIONSFACIT (2026-09-20, BARA inlarning - aldrig i drift): LOTUS_SECTION_CAPTURE_S (max 150) slar pa; i stallet
 *  for 30 s-tempofangsten tas en lang snutt fran 5 s in i laten for hogst LOTUS_SECTION_CAPTURE_MAX latar (40). PC:n kor
 *  all-in-one pa hela snutten -> sektionsetiketter som facit for analysatorns realtidssektioner (frame.section). Byter laten
 *  mitt i behalls snutten och events.truncatedAtMs sager var PC:n ska klippa. Raknaren ligger i DATA_DIR/section-captures.json. */
export const SECTION_CAPTURE_S: number = 0;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan LOTUS_SECTION_CAPTURE_S ar borta). 0 = langfangsten av sedan 09-22; satt 150 har om sektionsfacit behover fler latar.
export const SECTION_CAPTURE_MAX = 200;

// --- Config ---
// Gatewayen flyttades till brew-Pi:n (2026-08-29) — den finns INTE lokalt.
// Ingen fallback-gissning: saknas BRIDGE_URL ska det märkas, inte döljas.
export const SONOS_BUDDY_API_URL: string | null =
  process.env.BRIDGE_URL && process.env.BRIDGE_URL.trim().length > 0
    ? process.env.BRIDGE_URL.trim().replace(/\/$/, '')
    : null;
export const TICK_MS = 18;   // BLE-slot-lease strax UNDER ramtiden (18.67 ms) — varje ram levereras
                      // FFT:n). tickInner körs på varje FFT-frame; BLE-leveransen
                      // är frikopplad via 1-plats-slot (senaste vinner).

// --- Lazy module references (filled by starters) ---
type AlsaMicModule = typeof import('./alsaMic.js');
/** LÅTENS MINNE: längsta Sonos-spår som räknas som EN låt. Längre = mix (flera låtar i ett spår), där är låtgränsen inte säker. */
export const SONG_MAX_MS = 10 * 60_000;
type SonosModule = typeof import('./sonosPoller.js');
type EngineModule = typeof import('./piEngine.js');

export let alsaMic: AlsaMicModule | null = null;
export let sonos: SonosModule | null = null;
export let engineMod: EngineModule | null = null;
/** Katalogtempo-cachen (tempoLookup.ts), satt vid boot. null = ingen katalog -> analysatorn som forr. */
export let tempoCacheRef: import('./tempoLookup.js').TempoCache | null = null;
export let engineInstance: import('./piEngine.js').PiLightEngine | null = null;
export let configServer: typeof import('./configServer.js') | null = null;

export const _inflight: Partial<Record<SubsystemId, Promise<void>>> = {};

// A3: EN onSonosChange-prenumeration (registreras i startSonosSubsystem).
// Lifecycle registrerar sin playing-handler via ignite-dep:n och får senast
// kända state replay:at direkt. Två prenumerationer = två boot-fetches, eftersom
// onSonosChange gör en färsk fetchStatusOnce per registrering.
export let _sonosPlayingHandler: ((playing: boolean) => Promise<void> | void) | null = null;
export let _lastSonosPlaying: boolean | null = null;

// ── INSPELAREN (2026-09-24): egen modul bredvid analysatorn (recorder/recorder.ts, samma fil i pi-dmx). ──
// Den far rasamplen fran input-lagret (alsaMic) och laser drop/sektion/gridfas ur analysatorns Frame; allt
// lotus-specifikt (latnyckel, tempocache, ljusstyrka, motorns pulser, Sonos-lage) kommer in som krokar har.
// Fangsterna (tempo 10 s in / 30 s, drop 15+15 s, max 2 per lat, ko 30) hamtas av PC:n via /api/tempo/snippets.
// PUT /api/tempo/capture-enabled {enabled} = brytaren (sparas i tempo-capture.json).
export let recorder: import('./recorder/recorder.js').Recorder | null = null;
export async function startRecorder(): Promise<void> {
  // SAMMA BRYTARE SOM DMX (DMX_RECORDER, 2026-10-04 agaren): inspelaren ar en PC-/inlarningsmodul och laddas BARA med
  // LOTUS_RECORDER=1 (drop-in + omstart) - annars importeras den inte alls: ingen forbuffert, ingen dropbevakning, inga fangster.
  if (process.env.LOTUS_RECORDER !== '1') return;
  if (recorder || !alsaMic) return;
  const { Recorder } = await import('./recorder/recorder.js');
  const { DATA_DIR } = await import('./storage.js');
  const { songKey } = await import('./tempoLookup.js');
  const { getLastSent } = await import('./ble-driver/protocol.js');
  const mic: any = alsaMic;
  recorder = new Recorder({
    // Laddad (LOTUS_RECORDER=1) = fangster PA, som DMX; PUT /api/debug/verbose {enabled:false} / capture-enabled stanger under drift.
    dir: DATA_DIR + '/snippets', sampleRate: 48000, enabled: true,
    sectionS: SECTION_CAPTURE_S, sectionMax: SECTION_CAPTURE_MAX, sectionCountFile: DATA_DIR + '/section-captures.json',
  }, {
    latestFrame: () => mic?.getLatestFrame?.() ?? null,
    recentKicks: () => mic?.getRecentKicks?.() ?? [],
    brightness: () => getLastSent()?.pct,
    pulses: (since) => engineInstance?.slagstarterSedan(since) ?? [],
    beatInfo: () => engineInstance?.getBeatInfo() ?? null,
    isPlaying: () => !!_lastSonosPlaying,
    ready: () => !!tempoCacheRef && !!engineInstance && !!alsaMic,
    songKey: (artist, title) => songKey(artist, title),
    hasTempo: (key) => { const row: any = tempoCacheRef?.get(key); return !!(row && row.bpm > 0 && tempoCacheRef!.hasPc(key)); },
    hasSection: (key) => { const row: any = tempoCacheRef?.get(key); return !!(row && row.secAt); },
    markSection: (key) => { (tempoCacheRef as any)?.update?.(key, { secAt: Date.now() }); },
    sectionBlocked: () => !!(engineInstance as any)?.isTvMode?.(),
    takeManual: () => configServer?.takeManualCapture?.() ?? null,
  });
  mic.attachRecorder?.(recorder);
  recorder.enablePreroll(recorder.isEnabled());   // 15 s forbuffert @48 kHz for dropfangster (1,44 MB); bara med fangster PA (setEnabled foljer)
  configServer?.setCaptureToggle?.(() => recorder!.isEnabled(), (on: boolean) => recorder!.setEnabled(on));
  recorder.start();
}

/** Sparad config får aldrig tyst peka lokalt — gatewayen körs på en annan maskin. */
export function normalizeSonosBaseUrl(raw: string | null | undefined, isLocal: (u: string | null) => boolean): string | null {
  const trimmed = (raw ?? '').trim().replace(/\/$/, '');
  if (trimmed.length === 0) return SONOS_BUDDY_API_URL;
  if (isLocal(trimmed)) {
    console.warn(`[Sonos] Sparad gateway-adress ${trimmed} pekar lokalt — ignoreras (gatewayen körs inte på den här maskinen)`);
    return SONOS_BUDDY_API_URL;
  }
  return trimmed;
}

// Profiler BORTTAGNA (2026-08-25): EN global inställnings-uppsättning.
// TV-läge loggas men byter inte längre kalibrering.

export function applySonosStateToEngine(state: {
  playbackState: string;
  isTvMode: boolean;
  volume: number | null;
  palette: [number, number, number][] | null;
  albumArtUrl: string | null;
}, lastArtUrlRef?: { current: string | null }, wasTvModeRef?: { current: boolean }, lastPaletteSigRef?: { current: string | null }, lastChosenRef?: { current: [number, number, number] | null }): void {
  if (!engineInstance) return;

  // OBS: engine.setPlaying(...) styrs nu UTESLUTANDE av engineLifecycle.ts.
  // Här uppdaterar vi enbart palette/volym/TV-mode-side-effects.
  if (state.isTvMode) {
    if (wasTvModeRef && !wasTvModeRef.current) {
      console.log('[Engine] → TV-läge');
      wasTvModeRef.current = true;
      engineInstance.setTvMode(true);
    }
  } else if (wasTvModeRef?.current) {
    console.log('[Engine] TV-läge → Normal');
    wasTvModeRef.current = false;
    engineInstance.setTvMode(false);
  }

  // Autogainen lär BARA när musik spelar och inte i TV-läge (icke-normaliserat TV-ljud).
  const isPlaying = state.playbackState.includes('PLAYING');
  alsaMic?.setGainLearnGate?.(isPlaying, state.isTvMode);
  alsaMic?.setMicPlaybackGate?.(isPlaying);

  if (state.volume != null) {
    // Autogain per Sonos-volym (12-13).
    alsaMic?.setAutoGainFromVolume(state.volume);
  }


  if (!state.isTvMode) {
    const artChanged = !!lastArtUrlRef && state.albumArtUrl !== lastArtUrlRef.current;
    if (artChanged) {
      if (lastArtUrlRef) lastArtUrlRef.current = state.albumArtUrl;
      if (lastPaletteSigRef) lastPaletteSigRef.current = null;
      engineInstance.setPalette([]);
      console.log('[Color] Track changed → cleared engine palette, awaiting new from gateway');
    }

    if (state.palette && state.palette.length > 0) {
      const paletteSig = state.palette.map(c => c.join(',')).join('|');
      const paletteChanged = !lastPaletteSigRef || paletteSig !== lastPaletteSigRef.current;
      if (paletteChanged) {
        if (lastPaletteSigRef) lastPaletteSigRef.current = paletteSig;
        // Gatewayen skickar fyra PLATSER men sallan fyra farger (den fyller ut
        // genom att upprepa huvudfargen). Valj den kandidat som star langst
        // fran foregaende lats farg, men bara bland dem som har kulor kvar --
        // se colorPick.ts. Faller alla bort blir det [0] precis som forut.
        const pick = orderPaletteByContrast(state.palette, lastChosenRef?.current ?? null);
        if (lastChosenRef) lastChosenRef.current = pick.ordered[0];
        engineInstance.setColor(pick.ordered[0]);
        engineInstance.setPalette(pick.ordered);
        const _why = pick.swapped
          ? ` → valde rgb(${pick.ordered[0]}) (dE ${pick.chosenDe?.toFixed(0)} mot dominantens ${pick.primaryDe?.toFixed(0)})`
          : '';
        console.log(`[Color] Palette from gateway: ${state.palette.map(c => `rgb(${c})`).join(', ')}${_why}`);
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Eager engine init — körs vid boot (FÖRE ignite()) så att lifecycle.toMotorOn()
// kan kalla engineInstance.setPlaying(true) omedelbart utan att vänta på att
// startMicSubsystem skapar engine. Engine.start() körs fortfarande först när
// mic startas (tickInner kräver mic-frames för att göra något meningsfullt).
// ─────────────────────────────────────────────────────────────────────────────
export async function ensureEngineInstance(): Promise<void> {
  if (engineInstance) return;
  engineMod = await import('./piEngine.js');
  // Compute-ticken är låst till FFT-takten (TICK_MS). Ett gammalt sparat
  // tick-ms (t.ex. 25 från nedsamplings-eran) får inte sätta smoothing-basen.
  const savedTickMs = Number(getItem('tick-ms'));
  const tick = savedTickMs >= TICK_MS && savedTickMs <= 50 ? savedTickMs : TICK_MS;
  engineInstance = new engineMod.PiLightEngine(tick);

  // ── KATALOGTEMPO (09-18) ── Deezer via Sonos artist+titel, cache per lat. Se tempoLookup.ts.
  // Oberoende av latminnet: faller katalogen bort kor motorn pa analysatorn som forr.
  try {
    const { TempoCache, songKey } = await import('./tempoLookup.js');
    const tc = new TempoCache((await import('./storage.js')).DATA_DIR + '/tempo-cache.json');
    tc.load(); tempoCacheRef = tc;
    configServer?.setTempoCache?.(tc);   // 09-23: /api/tempo/cache ska svara aven fore forsta laten (se configServer.setTempoCache)
    engineInstance.setMetaVerdictSaver((a, t, verdict, analyserBpm, ratio) => {
      tc.update(songKey(a, t), { verdict, analyserBpm, ratio, verdictAt: Date.now() });
    });
    engineInstance.setLearnSaver((a, t, summary) => {
      // DOM VID LATSLUT (09-19): motorns forsta dom faller pa analysatorns forsta sakra varde, som ofta
      // ar instabilt ("All In": 121/103 -> avvisat, 30 s senare 131 = facit 130,8). Har doms facit mot
      // hela latens median i stallet - det ar den domen lardatan ska anvanda.
      const key = songKey(a, t); const e = tc.get(key); const med = summary.bpmMedian || 0;
      let verdictEnd: string | undefined;
      if (e && e.bpm > 0 && med > 0) {
        const r = e.bpm / med; const cls = [0.5, 1, 2, 2 / 3, 1.5, 4 / 3, 0.75].find((x) => Math.abs(r / x - 1) < 0.05);
        verdictEnd = cls === undefined ? 'avvisat' : ((cls === 0.5 || cls === 1 || cls === 2) ? (cls === 1 ? 'ok' : `ok-oktav-${cls}`) : `ok-fantom-${cls.toFixed(2)}`);
        (summary as Record<string, number>).facitRatioEnd = Math.round(r * 100) / 100;
      }
      // OKTAV- OCH TEMPOLEDTRÅDARNA (parkerade 09-20 bakom LOTUS_TEMPO_HINTS) är borttagna 11-30: tempots oktav är analysatorns.
      // Domen och lärdatan sparas som förr (statistik).
      tc.upsert(key, a, t, { learn: summary, learnAt: Date.now(), ...(verdictEnd ? { verdictEnd } : {}) });
      console.log(`[tempo] inlärning: "${a} - ${t}"${verdictEnd ? ` facit ${e!.bpm} -> ${verdictEnd} |` : ''} analysator ${summary.bpmMedian} (${summary.bpmMin}-${summary.bpmMax}, conf ${summary.confMedian}) ring ${summary.ringIntervalMs} ms x${summary.ringPerBeat}/slag reg ${summary.ringRegular} n=${summary.ringN} ${summary.durationS}s`);
    });
    console.log(`[tempo] katalogcache: ${tc.size} låtar, journal ${(tc.bakedBytes / 1024).toFixed(0)} KB inbakad (facit-läge: katalogen driver ${JSON.parse(getItem('light-calibration') || '{}').useMetaTempo === true ? 'PÅ' : 'av'})`);
  } catch (e) { console.log('[tempo] katalogcache kunde inte laddas:', (e as Error).message); }

  



  // Additiv registrering (listener-lista i connect.ts) — main:s hook
  // läggs till separat, ingen globalThis-indirektion behövs.
  const { setEngineBleCallbacks } = await import('./ble-driver/connect.js');
  setEngineBleCallbacks(
    () => engineInstance?.onBleConnected(),
    () => engineInstance?.onBleDisconnected(),
  );

  try {
    const savedGamma = getItem('dimming-gamma');
    if (savedGamma) {
      const g = parseFloat(savedGamma);
      if (g >= 1 && g <= 3) {
        const { setDimmingGamma } = await import('./ble/index.js');
        setDimmingGamma(g);
      }
    }
  } catch {}
}

// ─────────────────────────────────────────────────────────────────────────────
// Subsystem: Mikrofon (alsa-capture native)
// ─────────────────────────────────────────────────────────────────────────────
export async function startMicSubsystem(): Promise<void> {
  if (_inflight.mic) return _inflight.mic;
  // Statusen lämnar aldrig 'ready' (ingen markSubsystemIdle finns), så efter
  // stopMic() vid idle returnerade vi tidigt medan capture === null → micen
  // vaknade aldrig (45–60 s mörk lampa). isMicActive() = capture !== null.
  if (getSubsystemState('mic').status === 'ready' && (alsaMic as any)?.isMicActive?.() !== false) return;

  _inflight.mic = (async () => {
    markSubsystemStarting('mic');
    try {
      console.log('[Subsystem:mic] importing alsaMic (native ALSA-bindning)…');
      alsaMic = await import('./alsaMic.js');
      

      // A2: gain + cal-punkter laddas ENBART av alsaMic (mic-state.json). Att
      // läsa legacy-nycklarna här skrev över nyss auto-kalibrerade värden.
      const savedAlsaDevice = getItem('alsa-device');
      if (savedAlsaDevice) alsaMic.setAlsaDevice(savedAlsaDevice);

      await ensureEngineInstance();

      const eng = engineInstance!;
      configServer?.attachConfigRuntime?.({
        engine: eng,
        mic: alsaMic,
        tempoCache: tempoCacheRef,
        invalidateIdleColorCache: engineMod?.invalidateIdleColorCache,
      });

      // TIDTAGNING PER STEG (10-02): sessioner efter idle gav en stall pa ~700 ms nagra s in - vilket steg ar det?
      const tS0 = performance.now();
      alsaMic.startMic();
      const tS1 = performance.now();
      await startRecorder();   // inspelaren (egen modul bredvid analysatorn): 15 s forbuffert @48 kHz + fangstlogik
      const tS2 = performance.now();
      eng.start();
      const tS3 = performance.now();
      try {
        await alsaMic.waitForFirstAudio(3000);
        console.log(`[Subsystem:mic] start: oppna mic ${(tS1 - tS0).toFixed(0)} ms, inspelare ${(tS2 - tS1).toFixed(0)} ms, motor ${(tS3 - tS2).toFixed(0)} ms, forsta ljud efter ${(performance.now() - tS3).toFixed(0)} ms`);
      } catch (e: any) {
        try { eng.stop(); } catch {}
        try { alsaMic.stopMic(); } catch {}
        throw e;
      }

      if (sonos?.getSonosState) {
        applySonosStateToEngine(sonos.getSonosState());
      }
      markSubsystemReady('mic');
      markSubsystemReady('engine');
    } catch (e: any) {
      markSubsystemError('mic', e?.message ?? String(e));
      throw e;
    } finally {
      delete _inflight.mic;
    }
  })();
  return _inflight.mic;
}

// ─────────────────────────────────────────────────────────────────────────────
// Subsystem: Sonos-poller
// ─────────────────────────────────────────────────────────────────────────────
export async function startSonosSubsystem(): Promise<void> {
  if (_inflight.sonos) return _inflight.sonos;
  if (getSubsystemState('sonos').status === 'ready') return;

  _inflight.sonos = (async () => {
    markSubsystemStarting('sonos');
    try {
      console.log('[Subsystem:sonos] importing sonosPoller…');
      sonos = await import('./sonosPoller.js');

      const savedAutoTv = getItem('auto-tv-mode');
      if (savedAutoTv === 'true') sonos.setAutoTvMode(true);

      let baseUrl = SONOS_BUDDY_API_URL;
      try {
        const saved = getItem('sonos-gateway');
        if (saved) {
          const parsed = JSON.parse(saved);
          baseUrl = normalizeSonosBaseUrl(parsed?.baseUrl, sonos.isLocalGatewayUrl);
        }
      } catch {}

      if (!baseUrl) {
        const msg = 'Ingen Sonos-gateway-adress: sätt BRIDGE_URL till gatewayen (brew-Pi:n). Gatewayen körs inte längre lokalt.';
        console.error(`[Sonos] ${msg}`);
        sonos.setSonosGatewayError(msg);
        markSubsystemError('sonos', msg);
        return;
      }
      sonos.setSonosGatewayError(null);

      const cfg = { baseUrl };   // vägar, pollintervall och SSE: sonosPollerns standard (/events, /status, 2000 ms, SSE på)
      await sonos.startSonosPoller(cfg);

      const lastArtUrl = { current: null as string | null };
      const wasTvMode = { current: false };
      const lastPaletteSig = { current: null as string | null };
      // Fargen lampan lyser med nu. Overlever setPalette([])-clearen vid
      // latbyte, sa nasta lat har nagot att stalla sin kontrast mot.
      const lastChosen = { current: null as [number, number, number] | null };
      // ── Låtbyte → hint till beat-trackern ──
      // Gatewayen kan glitcha trackName (tom sträng mitt i en låt, dubbel-event) - hanteras i noteTrackName nedan.
      // Hinten är mjuk: tempot behålls som startgissning, sökningen vidgas tillfälligt.
      let lastTrackName: string | null = null;
      let lastArtist: string | null = null;
      // ETT LATBYTE AR BARA ATT NAMNET ANDRADES (2026-10-04, agaren: "strunta i vilken lat det ar"). Tomt namn (TV, glitch
      // mitt i en lat) ar ingen information och rör inte lastTrackName; samma namn igen (dubbel-event) ar inget byte. Darfor
      // behovs inte langre 1,5 s-debouncen - hinten gar direkt sa analysatorn borjar lasa nya laten 1,5 s tidigare.
      // Katalogen (facit) bara med felsokning.
      const noteTrackName = (name: string | null, artist?: string | null) => {
        if (artist !== undefined) lastArtist = artist;
        recorder?.noteTrack(name, artist);
        if (!name || name === lastTrackName) return;
        lastTrackName = name;
        engineInstance?.gcIfNearLimit('låtbyte');   // full GC bara när gamla minnet är nära gränsen (drift.ts)
        engineInstance?.notifyTrackChange(lastArtist, name);
        if (isDebugEnabled()) void resolveMetaTempo(lastArtist, name);
        recorder?.trackChanged(lastArtist, name);
      };
      // FANGSTERNA (snutt/drop/sektion + handelselogg) bor i inspelaren (recorder/recorder.ts), se startRecorder().
      // Katalogtempo for den nya laten: cache forst (0 ms), annars Deezer (~0,8 s). Svaret
      // skickas bara om laten fortfarande ar densamma; motorn kontrollerar ocksa sjalv.
      const resolveMetaTempo = async (artist: string | null, title: string) => {
        if (!tempoCacheRef || !engineInstance) return;
        try {
          const { resolveTempo } = await import('./tempoLookup.js');
          const { hit, cached } = await resolveTempo(tempoCacheRef, artist, title);
          if (title !== lastTrackName) return;                 // laten hann byta
          if (hit) engineInstance.setMetaTempo(hit.bpm, hit.source + (cached ? ' (cache)' : ''), artist || '', title);
          else console.log(`[tempo] inget katalogtempo for "${artist ?? '?'} - ${title}"${cached ? ' (cache)' : ''}`);
        } catch (e) { console.log('[tempo] uppslag misslyckades:', (e as Error).message); }
      };
      // await så fresh-status race (≤1500ms) hinner trigga setPlaying(true)
      // FÖRE markSubsystemReady — annars kan engine starta i paused-state
      // även om Sonos redan spelar.
      // EN prenumeration (A3): dispatchar till både engine-side-effects och
      // lifecycle:s playing-handler.
      await sonos.onSonosChange((state) => {
        applySonosStateToEngine(state, lastArtUrl, wasTvMode, lastPaletteSig, lastChosen);
        // LÅTENS MINNE (11-13, källarväxlingen): ett Sonos-spår med namn och vanlig låtlängd är EN låt - då är låtgränsen säker och ett
        // nytt tempo utan låtgräns är samma låt. Mix (längre än SONG_MAX_MS), radio (ingen längd) och tv är det inte: där går klockan som förr.
        // Sätts före låtbyteshinten nedan så nya låtens minne börjar i rätt läge.
        alsaMic?.setAnalyserBoundSure?.(!state.isTvMode && !!state.trackName && (state.durationMs ?? 0) > 0 && (state.durationMs ?? 0) <= SONG_MAX_MS);
        noteTrackName(state.trackName ?? null, state.artistName ?? null);
        // TV-läge håller motorn IGÅNG så den reaktiva TV-profilen tickar.
        // Idle gäller enbart äkta "spelar inte".
        const playing = typeof state.playbackState === 'string'
          && state.playbackState.includes('PLAYING');
        _lastSonosPlaying = playing;
        void _sonosPlayingHandler?.(playing);
      });

      markSubsystemReady('sonos');
    } catch (e: any) {
      markSubsystemError('sonos', e?.message ?? String(e));
      throw e;
    } finally {
      delete _inflight.sonos;
    }
  })();
  return _inflight.sonos;
}


// ── main() laddar de här modulerna och kopplar tändningens hanterare; variablerna kan bara sättas i sin egen fil. ──
export async function laddaConfigServer(): Promise<typeof import('./configServer.js')> { configServer = await import('./configServer.js'); return configServer; }
export async function laddaMic(): Promise<AlsaMicModule> { alsaMic = await import('./alsaMic.js'); return alsaMic; }
export function settSonosPlayingHandler(fn: (playing: boolean) => Promise<void> | void): void { _sonosPlayingHandler = fn; }
