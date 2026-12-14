/**
 * DRIFT (lotus): minnet och GC - städning i tystnad (LOTUS_GC_QUIET_MS), städning vid låtbyte när gamla minnet är nära gränsen
 * (LOTUS_GC_TRACK) och GC-mätaren (bara med felsökning). Styr inget ljus. Utbrutet ur piEngine.ts 2026-11-30 utan att ändra något.
 */
import { getHeapStatistics, getHeapSpaceStatistics } from 'v8';
import { constants as perfConstants, PerformanceObserver } from 'node:perf_hooks';
import { dlog, isDebugEnabled } from './debugLog.js';

/** STADA I TYSTNADEN (se efterTick): ms tystnad innan full GC; 0 = av. Kraver node --expose-gc (annars ingen effekt). */
const GC_QUIET_MS = Number(process.env.LOTUS_GC_QUIET_MS ?? 0);
const GC_FN: (() => void) | null = typeof (globalThis as any).gc === 'function' ? (globalThis as any).gc : null;
/** STÄDA VID LÅTBYTE NÄR GAMLA MINNET ÄR NÄRA GRÄNSEN (opt-in LOTUS_GC_TRACK=<andel 0..1>, 2026-10-18, ägaren: 'smart städning vid
 *  låtbyten ... fylla mer innan det rensas'). Med --heap-growing-percent=200 får gamla minnet växa till ~3x det levande innan V8 städar
 *  stort själv (~var 60:e min, mitt i en låt). Vid ett Sonos-låtbyte görs i stället en full GC (global.gc, kräver --expose-gc) - men BARA
 *  om gamla minnet nått <andel> av gränsen (levande efter senaste storstädning x tillväxtfaktorn ur nodens egna flaggor), högst en per
 *  60 s. En tvingad GC är en stopp-städning utan inkrementell märkning (~100 ms på Zero 2 W, 09-30) - därför bara när den annars snart
 *  hade kommit mitt i musiken. 0 = av. Loggas '[gc] låtbyte: ...'. */
const GC_TRACK_FRAC = 0.6;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan LOTUS_GC_TRACK ar borta). 0,35 var matlaget 10-18.
const HEAP_GROW = (() => { const a = process.execArgv.find((x) => x.startsWith('--heap-growing-percent=')); return a ? 1 + Number(a.split('=')[1]) / 100 : 1.4; })();
function oldUsedBytes(): number {   // allt utom unga generationen (det är den som fylls mot gränsen)
  let n = getHeapStatistics().used_heap_size;
  for (const sp of getHeapSpaceStatistics()) if (sp.space_name === 'new_space' || sp.space_name === 'new_large_object_space') n -= sp.space_used_size;
  return n;
}

export class Drift {
  private _quietSince = 0; private _musicSinceGc = false; private _lastQuietGc = -1e9;   // LOTUS_GC_QUIET_MS
  private _oldLive = 0; private _lastTrackGc = -1e9; private _gcObs: PerformanceObserver | null = null;   // LOTUS_GC_TRACK
  /** Anropas direkt efter tystnads-GC:n (index.ts: tempocachen sparas i samma paus). */
  onQuietGc: (() => void) | null = null;

  /** Låtbytesstädningen (se GC_TRACK_FRAC): anropas av index.ts vid varje nytt låtnamn. */
  gcIfNearLimit(why: string): void {
    if (!(GC_TRACK_FRAC > 0 && GC_FN)) return;
    if (!this._gcObs) {   // levande storlek efter varje storstädning (naturlig eller vår egen)
      this._gcObs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          const k = (e as any).detail?.kind ?? (e as any).kind;
          if (k === perfConstants.NODE_PERFORMANCE_GC_MAJOR) setImmediate(() => { this._oldLive = oldUsedBytes(); });
        }
      });
      this._gcObs.observe({ entryTypes: ['gc'] });
      this._oldLive = oldUsedBytes();   // startvärde tills första storstädningen (överskattar levande -> städar hellre för sent än för tidigt)
    }
    const n = performance.now();
    if (n - this._lastTrackGc < 60000 || this._oldLive <= 0) return;
    const used = oldUsedBytes(), limit = this._oldLive * HEAP_GROW, mb = (b: number) => (b / 1048576).toFixed(1);
    if (used < GC_TRACK_FRAC * limit) return;
    this._lastTrackGc = n;
    setImmediate(() => {
      const t0 = performance.now(); GC_FN!(); const dt = performance.now() - t0;
      const after = oldUsedBytes(); this._oldLive = after;
      console.log(`[gc] ${why}: full GC ${dt.toFixed(1)} ms (gamla minnet ${mb(used)} MB = ${(100 * used / limit).toFixed(0)} % av ~${mb(limit)} MB, efter ${mb(after)} MB)`);
    });
  }

  /** Full GC nu (tystnad eller latbyte, se LOTUS_GC_QUIET_MS): hogst en per 60 s och bara om musik spelats sedan forra. */
  gcNow(why: string): void {
    if (!(GC_QUIET_MS > 0 && GC_FN)) return;
    const n = performance.now();
    if (!this._musicSinceGc || n - this._lastQuietGc < 60000) return;
    this._lastQuietGc = n; this._musicSinceGc = false;
    setImmediate(() => {
      const t0 = performance.now(); GC_FN!();
      console.log(`[gc] ${why}: full GC ${(performance.now() - t0).toFixed(1)} ms`);
      try { this.onQuietGc?.(); } catch { /* sparningen far aldrig falla motorn */ }
    });
  }

  /** STÄDA I TYSTNADEN (ägaren 2026-09-30), efter varje tick: med LOTUS_GC_QUIET_MS > 0 och node --expose-gc görs en full GC när det
   *  varit tyst (effektens tystnad) så länge - mellan låtar eller i ett tyst break, där lampan ändå står vid golvet. Högst en per 60 s. */
  efterTick(tyst: boolean): void {
    if (GC_QUIET_MS > 0 && GC_FN) {
      const _qn = performance.now();
      if (!tyst) { this._quietSince = 0; this._musicSinceGc = true; }
      else if (this._quietSince === 0) this._quietSince = _qn;
      else if (_qn - this._quietSince >= GC_QUIET_MS) this.gcNow('tyst ogonblick');
    }
  }

  /** GC-mätare (09-21, stall-jakten): V8:s GC-pauser via perf_hooks — --trace-gc gar inte via NODE_OPTIONS.
   *  Loggar pauser >= 20 ms (max 1 rad/s) och summerar per 10 s i [gc]-raden. kind: 1 scavenge, 2 mark-sweep-compact, 4 incremental, 8 weak. */
  startaGcMatare(): void {
    try {
      let gcN = 0, gcMs = 0, gcMax = 0, gcBig = 0, gcLogAt = 0, gcRepAt = Date.now();
      const obs = new PerformanceObserver((list) => {
        if (!isDebugEnabled()) return;   // GC-matningen bara med felsokning (2026-10-04)
        for (const e of list.getEntries()) {
          const d = e.duration; gcN++; gcMs += d; if (d > gcMax) gcMax = d;
          const kind = (e as any).detail?.kind ?? (e as any).kind ?? 0;
          if (d >= 20) { gcBig++; if (Date.now() - gcLogAt > 1000) { gcLogAt = Date.now(); console.log(`[gc] paus ${d.toFixed(0)} ms kind ${kind}`); } }
        }
        if (Date.now() - gcRepAt >= 10_000) {
          dlog(`[gc] 10 s: ${gcN} pauser, summa ${gcMs.toFixed(0)} ms, max ${gcMax.toFixed(0)} ms, >=20 ms: ${gcBig}`);
          gcRepAt = Date.now(); gcN = 0; gcMs = 0; gcMax = 0; gcBig = 0;
        }
      });
      obs.observe({ entryTypes: ['gc'] });
    } catch (e) { console.log('[gc] matare kunde inte startas:', (e as Error).message); }
  }
}
