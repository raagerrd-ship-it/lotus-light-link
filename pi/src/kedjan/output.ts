/**
 * OUTPUT (lotus, ritningen 2026-11-29): ljuset (0..1) och färgen till lampan över BLE. Bara mappning mot vad lampan klarar
 * (ägaren: "I output skall ju lampornas kalibrering ligga"); ljusets form och färgvalet ligger i effekten och heartbeat-blocket.
 * Ordningen:
 *   GOLV OCH TAK  ägarens två rattar (12-02; cal.utGolv och cal.utTak, procent av lampans ljus): ljuset 0..1 mappas om till
 *               golvet..taket innan släckgränsen läggs på. 0 och 100 = hela lampan. Ägaren: "Då får jag ju möjligheten att själv
 *               justera dynamiken enkelt". TV-läget har egna värden i sin kalibrering, genom samma mappning.
 *   SLÄCKGRÄNSEN  toNormalized: lampans släckgräns..100 -> pct (ägaren 11-30: "output skall enbart ha lampans släckgräns inget annat
 *               golv. så den mappas om rätt"). Släckgränsen = lägsta procent där en full färgkanal ger steg 1 av 255 genom drivrutinens
 *               dimkurva (gamma 1,6 -> 4 %).
 *   STROBESKYDD slutnivån faller aldrig snabbare än cal.fallMinMs och stiger aldrig snabbare än cal.riseMinMs (0 = av).
 *   LAMPFYSIK   avrundning, släckgränsen, anti-fladder-dödband (cal.flickerDeadband, perceptuellt skalat), färgkalibreringen
 *               (gamma/offset-LUT på ljusets r/g/b; ljus.vit = vitt förbi kalibreringen).
 *   MÄTLÄGE     ljus.rak: formen är lampans procent rakt av (inget golv/tak, strobeskydd eller dödband).
 *   SÄNDNING    sendToBLE (1-plats-slot) + frame-tap.
 */
import { sendToBLE, type WriteResult } from '../ble-driver/protocol.js';
import { bleStats } from '../ble-driver/state.js';
import { getDimmingGamma } from '../ble-driver/protocol.js';
import { toNormalized } from './puls.js';
import type { TickConstants } from '../installningar.js';
import type { OutputBlock } from './motor.js';
import type { LotusInfo } from './input.js';
import type { LotusLjus } from './effekt.js';

export class LotusOutput implements OutputBlock<LotusInfo, LotusLjus> {
  /** Färgen efter kalibreringen (samma array varje tick). */
  readonly finalColor: [number, number, number] = [0, 0, 0];
  // ── nivån ──
  private _fallPct = 0;
  /** Senast skickad pct (dödbandets referens); -1 = inget. */
  lastSentPct = -1;
  // ── ut denna tick (för diagnostik, inspelning och emit i lotus-ramen) ──
  outN = 0;
  /** Golvet denna tick (pct): släckgränsen + ägarens golv. */
  golvPct = 0;
  pct = 0;
  /** Vitt skickades i stället för färgen (ljus.vit). */
  vit = false;
  skickat: WriteResult | null = null;
  frameTap: ((pct: number, r: number, g: number, b: number) => void) | null = null;

  /** Ny session (play/anslutning). */
  nollstallSession(): void { this.lastSentPct = -1; }
  sanera(): void { if (!Number.isFinite(this.lastSentPct)) this.lastSentPct = -1; }

  /** Fast color calibration — offset/gamma via LUT. */
  private kalibrera(r: number, g: number, b: number, tc: TickConstants): void {
    let ri = (r + 0.5) | 0;
    ri = ri < 0 ? 0 : ri > 255 ? 255 : ri;
    let gi = (g + 0.5) | 0;
    gi = gi < 0 ? 0 : gi > 255 ? 255 : gi;
    let bi = (b + 0.5) | 0;
    bi = bi < 0 ? 0 : bi > 255 ? 255 : bi;
    const f = this.finalColor;
    f[0] = tc.lutR[ri];
    f[1] = tc.lutG[gi];
    f[2] = tc.lutB[bi];
  }

  steg(ljus: LotusLjus, info: LotusInfo): void {
    const cal = info.cal, tc = info.tc;
    // ── SLÄCKGRÄNSEN (lampfysik): under den lyser lampan inte alls ──
    const slack = Math.ceil(100 * Math.pow(1 / 255, 1 / getDimmingGamma()));
    const floor = slack;
    // ── GOLV OCH TAK (ägarens rattar; TV-läget har egna värden i sin kalibrering): ljuset mappas om till golvet..taket ──
    let g = +cal.utGolv / 100, tk = +cal.utTak / 100;
    if (!(g > 0)) g = 0; else if (g > 1) g = 1;
    if (!(tk < 1)) tk = 1; else if (tk < g) tk = g;
    this.golvPct = floor + (100 - floor) * g;
    const outN = toNormalized(g + (tk - g) * ljus.form, floor / 100);
    this.outN = outN;
    let pct = outN * 100;
    if (ljus.rak) {
      // ── MÄTLÄGE: formen är lampans procent rakt av; ingen deadband (varje tick skickas) ──
      pct = (ljus.form * 100 + 0.5) | 0;
      this.lastSentPct = -1;
    } else {
      // ── STROBESKYDD (ägaren 11-12: 'output golvet är ju bara så det inte blir strobe om effekten inte kör mjukt'): rena gränser,
      // inga filter - en effekt som rör sig långsammare går igenom orörd. ──
      { const _p = this._fallPct, _t = info.tickMs || 18, _f = +cal.fallMinMs || 0, _r = +cal.riseMinMs || 0;
        if (pct < _p) { if (_f > 0) { const _g = _p * Math.exp(-_t / _f); if (pct < _g) pct = _g; } }
        else if (_r > 0) { const _c = 100 - (100 - _p) * Math.exp(-_t / _r); if (pct > _c) pct = _c; }
        this._fallPct = pct; }
      // ── LAMPFYSIK: avrundning + släckgränsen ──
      pct = (pct + 0.5) | 0;
      if (pct > 100) pct = 100;
      if (pct < floor) pct = floor;
      // Anti-flicker perceptuell deadband (Weber-Fechner): ~0.5×base vid pct=0, ~1.5×base vid pct=100. Under tröskeln behålls
      // lastSentPct (stale-write i protocol.ts håller länken vid liv).
      if (this.lastSentPct >= 0 && cal.flickerDeadband > 0) {
        const deadbandPct = cal.flickerDeadband * 100 * (1.6 - 1.4 * (pct / 100));
        if (Math.abs(pct - this.lastSentPct) < deadbandPct) {
          pct = this.lastSentPct;
          bleStats.deadbandBlockedCount++;
        }
      }
      this.lastSentPct = pct;
    }

    // ── FÄRGKALIBRERINGEN (LUT) ──
    const isPunch = ljus.vit;
    this.kalibrera(ljus.r, ljus.g, ljus.b, tc);
    const fc = this.finalColor;

    // ── SÄNDNING (asynkron 1-slot: writern levererar senaste frame när BLE kan) ──
    const writeResult: WriteResult = isPunch
      ? sendToBLE(255, 255, 255, pct)
      : sendToBLE(fc[0], fc[1], fc[2], pct);
    switch (writeResult) {
      case 'sent':         bleStats.tickOkCount++; break;
      case 'no-device':    bleStats.tickAbortNoDeviceCount++; break;
    }
    if (this.frameTap && writeResult === 'sent') {
      if (isPunch) this.frameTap(pct, 255, 255, 255);
      else this.frameTap(pct, fc[0], fc[1], fc[2]);
    }
    this.pct = pct; this.vit = isPunch; this.skickat = writeResult;
  }
}
