/**
 * OUTPUT (lotus, ritningen 2026-11-29): ljuset (0..1) till lampan över BLE. Flyttat ordagrant ur piEngine.tickInner.
 * Ordningen:
 *   SLÄCKGRÄNSEN  toNormalized: lampans släckgräns..100 -> pct (ägaren 11-30: "output skall enbart ha lampans släckgräns inget annat
 *               golv. så den mappas om rätt"). Släckgränsen = lägsta procent där en full färgkanal ger steg 1 av 255 genom drivrutinens
 *               dimkurva (gamma 1,8 -> 5 %). TV-läget har inget eget golv här sedan 12-02 (ägaren: "eller om vi bara använder den nya
 *               output justeringen till tv mode"): TV-kalibreringen har sitt golv i utGolv, genom samma mappning som musiken.
 *   GOLV OCH TAK  ägarens två rattar (12-02; cal.utGolv och cal.utTak, procent av lampans ljus): ljuset 0..1 mappas om till
 *               golvet..taket innan släckgränsen läggs på. 0 och 100 = hela lampan. Ägaren: "Då får jag ju möjligheten att själv
 *               justera dynamiken enkelt".
 *   [SHOWEN]    krok till lotus-ramen (info.show): en inspelad låtshow ersätter pct (useRecording, av live). Hör inte till ritningen.
 *   [TV-FADE]   bara i TV-läget: egen upp/ner-tidskonstant på slutnivån (cal.tvFadeInMs/OutMs). Hör till TV-effekten men räknas på
 *               slutnivån efter showen, därför här.
 *   STROBESKYDD slutnivån faller aldrig snabbare än cal.fallMinMs och stiger aldrig snabbare än cal.riseMinMs (0 = av).
 *   LAMPFYSIK   avrundning, golv, anti-fladder-dödband (cal.flickerDeadband, perceptuellt skalat), färgkalibreringen (gamma/offset-LUT).
 *   [FÄRGEN]    palettens färg med 3 s-tvining, showens tvätt mot vitt, färg-tilt på spektralbalansen (vilar i effektens tystnad),
 *               och klapp-läget. Hör inte till ritningen (ritningen har ingen färg), ligger här för att de skriver på
 *               samma paket.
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

/** Färgtiltens utjämning av basandelen (ms, 12-14). */
const TILT_MS = 1000;

export class LotusOutput implements OutputBlock<LotusInfo, LotusLjus> {
  private _bassShareSm = NaN;
  // ── färgen ──
  color: [number, number, number] = [255, 80, 0];
  /** Fade-mål: setColor/setPalette sätter detta; ticken tvinar `color` hit över colorFadeMs. */
  colorTarget: [number, number, number] = [255, 80, 0];
  colorFadeMs = 3000;
  palette: [number, number, number][] = [];
  paletteVersion = 0;
  private _lastSeenPaletteVersion = -1;
  lastColorIdx = -1;
  lastTickAtForFade = 0;
  /** Färgen efter kalibreringen (samma array varje tick). */
  readonly finalColor: [number, number, number] = [0, 0, 0];
  // ── nivån ──
  /** TV-fadens tillstånd (pct, flyttal); -1 = starta på nästa värde. */
  tvPctSm = -1;
  private _fallPct = 0;
  /** Senast skickad pct (dödbandets referens); -1 = inget. */
  lastSentPct = -1;
  // ── ut denna tick (för diagnostik, inspelning och emit i lotus-ramen) ──
  outN = 0;
  /** Golvet denna tick (pct): lampans släckgräns, i TV-läget TV-golvet. */
  golvPct = 0;
  pct = 0;
  isPunch = false;
  skickat: WriteResult | null = null;
  frameTap: ((pct: number, r: number, g: number, b: number) => void) | null = null;

  /** Ny session (play/anslutning). */
  nollstallSession(): void { this.lastSentPct = -1; this.lastTickAtForFade = 0; }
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
    // ── [SHOWEN] ──
    pct = info.show(pct);
    // ── [TV-FADE] ──
    if (info.tv && ((cal.tvFadeInMs ?? 0) > 0 || (cal.tvFadeOutMs ?? 0) > 0)) {
      if (this.tvPctSm < 0) this.tvPctSm = pct;
      else {
        const ms = (pct > this.tvPctSm ? cal.tvFadeInMs : cal.tvFadeOutMs) ?? 0;
        this.tvPctSm += (ms > 0 ? 1 - Math.exp(-(info.tickMs || 18) / ms) : 1) * (pct - this.tvPctSm);
      }
      pct = this.tvPctSm;
    }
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

    // ── [FÄRGEN]: palettens mål, showens tvätt mot vitt (huen behålls), tidsbaserad tvining ──
    const _wash = info.showTvatt();
    if (_wash >= 0 && this.palette.length > 0) {
      const pc = this.palette[0];
      this.colorTarget[0] = pc[0] + (255 - pc[0]) * _wash;
      this.colorTarget[1] = pc[1] + (255 - pc[1]) * _wash;
      this.colorTarget[2] = pc[2] + (255 - pc[2]) * _wash;
      this._lastSeenPaletteVersion = this.paletteVersion;
    } else if (this.paletteVersion !== this._lastSeenPaletteVersion && this.palette.length > 0) {
      const p0 = this.palette[0];
      this.colorTarget[0] = p0[0];
      this.colorTarget[1] = p0[1];
      this.colorTarget[2] = p0[2];
      this._lastSeenPaletteVersion = this.paletteVersion;
      this.lastColorIdx = 0;
    }
    const _tickStart = info.tickStart;
    const _prevFadeAt = this.lastTickAtForFade || _tickStart;
    const k = this.colorFadeMs > 0
      ? Math.min(1, (_tickStart - _prevFadeAt) / this.colorFadeMs)
      : 1;
    this.lastTickAtForFade = _tickStart;
    if (k < 1) {
      const c = this.color; const t = this.colorTarget;
      // Energibevarande tween: linjär sRGB-lerp går rött → grönt via smutsgult.
      const ik = 1 - k;
      c[0] = Math.sqrt(ik * c[0] * c[0] + k * t[0] * t[0]);
      c[1] = Math.sqrt(ik * c[1] * c[1] + k * t[1] * t[1]);
      c[2] = Math.sqrt(ik * c[2] * c[2] + k * t[2] * t[2]);
    } else {
      this.color[0] = this.colorTarget[0];
      this.color[1] = this.colorTarget[1];
      this.color[2] = this.colorTarget[2];
    }
    // Bara punchWhiteThreshold (peak-detektorn) tvingar vitt.
    let isPunch = (cal.punchWhiteThreshold < 100 && pct >= cal.punchWhiteThreshold);
    if (info.klapp) {
      const on = info.klappPa;
      pct = on ? 100 : 5; isPunch = on; this.lastSentPct = -1;   // ingen deadband: varje tick skickas
    }
    // FÄRG-TILT på spektralbalansen (aldrig brightness): bas-tung mix → varmare, diskant-tung → svalare.
    const tilt = cal.colorSpectralTilt;
    let cr = this.color[0], cg = this.color[1], cb = this.color[2];
    // Basandelen jämnas ut över TILT_MS (12-14, ägaren: kvarvarande fladder = rött hoppade 5-10 steg per paket med basandelen).
    const _bs = info.bands.bassShare ?? 0.5;
    this._bassShareSm = this._bassShareSm === this._bassShareSm ? this._bassShareSm + (_bs - this._bassShareSm) * Math.min(1, info.tickMs / TILT_MS) : _bs;
    if (tilt > 0 && !ljus.tyst) {
      const balance = this._bassShareSm * 2 - 1;
      const warm = 1 + balance * tilt;
      const cool = 1 - balance * tilt;
      cr = Math.min(255, cr * warm);
      cb = Math.min(255, cb * cool);
    }
    this.kalibrera(cr, cg, cb, tc);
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
    this.pct = pct; this.isPunch = isPunch; this.skickat = writeResult;
  }
}
