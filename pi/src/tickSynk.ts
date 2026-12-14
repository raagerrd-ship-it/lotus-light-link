/**
 * TICK-SYNKEN (lotus, output-sidan): motorns tick schemaläggs i fas med radions anslutningshändelser, plus guard-svepet och
 * rastermätaren. Utbrutet ur piEngine.ts 2026-11-30 utan att ändra något.
 *
 * TICK-SYNK (2026-09-21; sedan 11-30 kod, inte opt-in - Pi:n körde LOTUS_TICK_SYNC=1): motorn tickar i fas med radions
 * anslutningshändelser (raster.ts) i stället för på band-ramen. Varje tick räknas klart TICK_SYNC_GUARD_MS före nästa förutsagda
 * radiohändelse på färskaste analysatorstate, så paketet lämnar Pi:n utan att ligga och vänta 0–intervall. Band-ramen
 * (BAND_EVERY_HOPS) uppdaterar bara bands; LOTUS_BAND_EVERY_HOPS lågt (3 = 8 ms) håller underlaget färskt. Tickperioden är rastret
 * (nominellt intervall × 1,25 ms); blockens filter räknas på TICK_PERIOD_MS.
 * PULSEN räknas i effekten andning för paketets visningsögonblick (visasMs() = nästa radiohändelse), se kedjan/heartbeat.ts AndningPuls.
 */
import { nextRasterEventAt, getRasterStats, resetRasterWindow, NOMINAL_PERIOD_MS } from './ble-driver/raster.js';
import { renderBegin, renderEnd } from './perfStats.js';   // GC/tick/loop alltid på, GET /api/perf (10-18, samma fil som dmx-control)
import { dlog, isDebugEnabled } from './debugLog.js';

const TICK_SYNC_GUARD_MS = 4;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan LOTUS_TICK_SYNC_GUARD_MS ar borta).
/** Självsökande guard (alltid på; flaggan LOTUS_TICK_SYNC_ADAPT togs bort 12-14): bergsklättring 1 ms/2 s-fönster på write→kvitto p50.
 *  Kurvan är en sågtand — för liten guard missar radiohändelsen och paketet tar nästa (+intervall). */
const TICK_SYNC_ADAPT = true;
export const TICK_PERIOD_MS = NOMINAL_PERIOD_MS;

export class TickSynk {
  /** Loopen är igång (start/play); band-ramen och ticken gör ingenting annars. */
  aktiv = false;
  private _syncTimer: NodeJS.Timeout | null = null;
  private _syncTarget = 0.5;   // decimalform från start
  private readonly _syncTickFn = (): void => this.syncTick(this._syncTarget);
  private _guardMs = TICK_SYNC_GUARD_MS;
  private _sweepG = 0;            // 0 = inget svep pågår; annars guard som provas
  private _sweepWin: number[] = [];   // p50 per 2 s-fönster för aktuell guard
  private _sweepRes: number[] = [];   // median-p50 per guard (index = guard)
  private _sweepDoneAt = 0;
  private _syncTicks = 0;
  private _lateLogAt = 0;
  private _syncLate = 0;       // ticks som kom > 2 ms efter mål (timerjitter/GC)
  private _syncLateMax = 0;

  /** tick = motorns tick (piEngine.tickInner). */
  constructor(private readonly tick: () => void) {}

  /** Synk-tick: kör ticken strax före nästa radiohändelse och boka nästa. */
  private syncTick(target: number): void {
    this._syncTimer = null;
    if (!this.aktiv) return;
    const now = performance.now();
    const late = now - target;
    if (late > 2) { this._syncLate++; if (late > this._syncLateMax) this._syncLateMax = late; }
    // Stall-jakt (09-21): en sen tick > 40 ms loggas med tid (max 1/s) sa den kan korreleras med raden fore i loggen.
    // raknarna (sync.late) alltid, raden bara vid felsokning (2026-10-04)
    if (late > 40 && isDebugEnabled() && Date.now() - this._lateLogAt > 1000) { this._lateLogAt = Date.now(); console.log(`[synk] sen tick ${late.toFixed(0)} ms (event-loop-stall)`); }
    this._syncTicks++;
    renderBegin(); try { this.tick(); } finally { renderEnd(); this.scheduleSyncTick(); }
  }
  private scheduleSyncTick(): void {
    if (this._syncTimer || !this.aktiv) return;
    const now = performance.now();
    // Mål = förutsagd radiohändelse − guard; minst 1 ms fram så vi aldrig snurrar.
    const target = Math.max(now + 1, nextRasterEventAt(now + 1, this._guardMs) - this._guardMs);
    this._syncTarget = target;   // (10-18, skräp: förr en ny closure per tick - nu en återanvänd funktion som läser fältet)
    this._syncTimer = setTimeout(this._syncTickFn, Math.max(1, Math.round(target - now)));
  }

  startLoop(): void {
    if (this.aktiv) return;
    this.aktiv = true;
    this.scheduleSyncTick();
  }

  stopLoop(): void {
    this.aktiv = false;
    if (this._syncTimer) { clearTimeout(this._syncTimer); this._syncTimer = null; }
  }

  /** När paketet som räknas nu visas (väggtid): radions nästa händelse. Effekten räknar pulsen för det ögonblicket. */
  visasMs(): number {
    const pn = performance.now();
    return Date.now() + (nextRasterEventAt(pn, this._guardMs) - pn);
  }

  getSyncDiag(): { on: boolean; guardMs: number; ticks: number; late: number; lateMaxMs: number; raster: ReturnType<typeof getRasterStats> } {
    return { on: true, guardMs: this._guardMs, ticks: this._syncTicks, late: this._syncLate, lateMaxMs: Math.round(this._syncLateMax * 10) / 10, raster: getRasterStats() };
  }

  /** Raster-mätaren (alltid, var 2 s): write→kvitto p50/p90 = hur gammalt paketet är när det lämnar Pi:n, och guard-svepet.
   *  Loggas bara när det finns skrivningar i fönstret (spelning). */
  startaRasterMatare(): void {
    let _rasterLogAt = 0;
    setInterval(() => {
      try {
        const r = getRasterStats();
        if (r.w2n.n < 20) return;
        const now = Date.now();
        // GUARD-SVEP (deterministiskt, 2026-09-21): håll guard 1..period−1 i tre 2 s-fönster var, median-p50 per guard,
        // välj minimum. Kurvan är en sågtand: för liten guard → paketet missar händelsen och w2n ≈ intervall; vid
        // catch-punkten faller w2n till ≈ guard. Svepet körs vid lås och görs om var 10:e minut (driftkontroll).
        if (TICK_SYNC_ADAPT && r.locked && r.w2n.n >= 40) {
          const lim = Math.max(2, Math.floor(r.periodMs - 1));
          if (this._sweepG === 0 && now - this._sweepDoneAt > 600_000) { this._sweepG = 1; this._sweepWin = []; this._sweepRes = []; this._guardMs = 1; }
          if (this._sweepG > 0) {
            this._sweepWin.push(r.w2n.p50Ms);
            if (this._sweepWin.length >= 3) {
              const w = [...this._sweepWin].sort((a, b) => a - b); this._sweepRes[this._sweepG] = w[1]; this._sweepWin = [];
              if (this._sweepG < lim) { this._sweepG++; this._guardMs = this._sweepG; }
              else {
                let best = 1; for (let g = 1; g <= lim; g++) if (this._sweepRes[g] != null && this._sweepRes[g] < this._sweepRes[best]) best = g;
                // Minimum ligger PÅ sågtandens kant (12:23: g8 20,8 → g10 10,9) och pendlar då 10/21 mellan fönstren
                // — lägg 2 ms marginal ovanför kanten så paketet alltid hinner med händelsen.
                const chosen = Math.min(lim, best + 2);
                this._guardMs = chosen; this._sweepG = 0; this._sweepDoneAt = now;
                console.log(`[raster] guard-svep: ${this._sweepRes.map((v, g) => (g > 0 && v != null ? `g${g} ${v.toFixed(1)}` : '')).filter(Boolean).join(' · ')} → min g${best}, vald ${chosen} ms`);
              }
            }
          }
        }
        const logNow = now - _rasterLogAt >= 10_000;
        if (logNow) {
          _rasterLogAt = now;
          const s = ` | synk ticks ${this._syncTicks} sena ${this._syncLate} (max ${this._syncLateMax.toFixed(1)} ms) guard ${this._guardMs}`;
          dlog(`[raster] period ${r.periodMs} ms jitter ${r.jitterMs} ms kvitton ${r.events} las ${r.locked ? 1 : 0} | write→kvitto p50 ${r.w2n.p50Ms} p90 ${r.w2n.p90Ms} max ${r.w2n.maxMs} ms (n ${r.w2n.n})${s}`);
          this._syncLate = 0; this._syncLateMax = 0;
        }
        resetRasterWindow();
      } catch { /* mätaren får aldrig falla motorn */ }
    }, 2_000);
  }
}
