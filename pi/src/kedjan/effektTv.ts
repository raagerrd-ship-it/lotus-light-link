/**
 * EFFEKTEN TV (lotus, 2026-12-15; ägaren: "tv-delen är det inte enklare bara som egen effekt?"). Dirigenten väljer den när Sonos
 * spelar TV (nyckeln tv = info.tv). Effekten formar sitt ljus själv och säger NEJ till heartbeat: TV-ljud har ingen takt att slå i.
 *   NIVÅN     eget dB-fönster mot ett auto-ankare på bandens nivå (frekvensviktad).
 *   MJUKA     nivåns utjämning och attack/släpp.
 *   TONINGEN  egen upp/ner-tidskonstant på ljuset ut (cal.tvFadeInMs / tvFadeOutMs).
 * Rattarna är TV-kalibreringens (TvForm i installningar.ts, TV_CAL_DEFAULTS). Koden är flyttad ordagrant ur heartbeat-blocket, där
 * TV-nivån förr gick vidare genom musikens tak och hjärtslag.
 */
import type { LotusInfo } from './input.js';
import type { TvCalibration } from '../installningar.js';

/** Diagnostikfälten TV-nivån skriver (DiagSnapshot i diagnostik.ts). */
export interface EffektDiag { wlevel?: number; wdb?: number; wdbSlow?: number; anchorDb?: number }

export class TvEffekt {
  private _wlevelSm?: number;   // asymmetrisk EMA av frekvensviktad nivå före dB-mappning
  private _wdbSlow?: number;    // långsamt dB-ankare; följer uppåt tre gånger långsammare
  private _lastShape?: number;
  private _clipRunMs = 0;
  private _ankareMs = 0;        // tid med signal sedan ankaret såddes
  /** Ankaret följer med tau/10 fram till denna tid (play-start/anslutning). */
  ankareSnabbtTill = 0;
  /** Utjämnad nivå (ram-inspelarens kolumn shape). */
  shapeSm?: number;
  /** Attack/släpp-nivån. */
  smoothed = 0;
  /** TONINGENS tillstånd (formen 0..1); -1 = starta på nästa värde. */
  tvSm = -1;
  constructor(private readonly periodMs: number, private readonly diag: EffektDiag) {}

  /** Ny session (play/anslutning): nivån börjar om. Ankaret behålls (09-21). */
  nollstallSession(): void { this.smoothed = 0; this._wlevelSm = undefined; this.shapeSm = undefined; }
  /** Ny tickperiod/initiering. */
  nollstallForm(): void { this._wlevelSm = undefined; this._wdbSlow = undefined; this.shapeSm = undefined; }
  sanera(): void {
    if (!Number.isFinite(this.smoothed)) this.smoothed = 0;
    if (!Number.isFinite(this._wlevelSm)) this._wlevelSm = undefined;
  }

  /** NIVÅN: eget dB-fönster mot ett auto-ankare på bandens nivå. */
  private niva(info: LotusInfo): number {
    const cal = info.cal as TvCalibration, P = this.periodMs;
    let shape: number;
    // TV-LÄGET: eget dB-fönster mot ett auto-ankare (TV_CAL_DEFAULTS: offset 12, fönster 10), på bandens nivå (FREKVENSVIKTAD:
    // bredbandssignalen är i praktiken en basmätare - mid/diskant bär ~3× mer).
    const bands = info.bands;
    const wlevelRaw = bands.midHiRms * (cal.lightHiWeight ?? 1.0)
                    + bands.bassRms  * (cal.lightBassWeight ?? 0.0);
    // AVBRUSA: kort EMA (~lightSmoothMs) tar bort frame-brus utan att sakta riktiga stegringar märkbart.
    const downMs = Math.max(1, cal.lightSmoothMs ?? 60);
    const upMs = cal.lightRiseMs ?? 0;
    const rising = this._wlevelSm !== undefined && wlevelRaw > this._wlevelSm;
    const aSm = rising && upMs <= 0 ? 1 : 1 - Math.exp(-P / (rising ? Math.max(1, upMs) : downMs));
    this._wlevelSm = this._wlevelSm === undefined
      ? wlevelRaw
      : this._wlevelSm + (wlevelRaw - this._wlevelSm) * aSm;
    const wlevel = this._wlevelSm;
    const wdb = 20 * Math.log10(Math.max(wlevel, 1e-4));
    let anchorDb = cal.anchorDb ?? -4;
    if ((cal.autoAnchor ?? 0) > 0) {
      // ANKARET SÄS BARA UR SIGNAL (2026-09-20): ingen uppdatering under tystnadsgränsen, första sådd = första ram med signal,
      // och ligger signalen > windowDb över ankaret (helt utanför fönstret) snäpper ankaret med tau/10.
      const tauMs = Math.max(1000, (cal.autoAnchorSec ?? 60) * 1000);
      const tickFloorA = cal.tickEnergyFloor ?? 0;
      const silentA = tickFloorA > 0 && info.level < tickFloorA;
      if (!silentA) {
        const anchorUp = this._wdbSlow !== undefined && wdb > this._wdbSlow;
        const winDb = Math.max(1, cal.windowDb ?? 18);
        // SNABBT LÄGE (09-21): signalen helt utanför fönstret åt NÅGOT håll, eller första 20 s efter play-start/anslutning.
        const farAbove = this._wdbSlow !== undefined && wdb - this._wdbSlow > winDb;
        const farBelow = this._wdbSlow !== undefined && this._wdbSlow - wdb > winDb;
        // Klippt (>= 98 %) eller släckt (<= 2 %) i > 10 s i sträck = volymen har bytts: följ snabbt tills vi är i fönstret igen.
        const prevShape = this._lastShape ?? 0.5;
        if (prevShape >= 0.98 || prevShape <= 0.02) { this._clipRunMs += P; if (this._clipRunMs > 10_000) this.ankareSnabbtTill = Date.now() + 5_000; }
        else this._clipRunMs = 0;
        const fast = farAbove || farBelow || Date.now() < this.ankareSnabbtTill;
        // NYSÅTT ANKARE (12-15): första ramen är en enda mätpunkt, ofta en topp, och ljuset stod då på golvet i 10-20 s efter bytet
        // till TV. Under den första snabba tiden (tau/10) med signal är ankaret medlet av allt det hört sedan sådden; sedan som förr.
        if (this._wdbSlow === undefined) this._ankareMs = 0; else this._ankareMs += P;
        const nysatt = this._ankareMs < tauMs / 10;
        const anchorAlpha = 1 - Math.exp(-P / (nysatt ? Math.max(P, this._ankareMs) : fast ? tauMs / 10 : anchorUp ? tauMs * 3 : tauMs));
        this._wdbSlow = this._wdbSlow === undefined ? wdb : this._wdbSlow + anchorAlpha * (wdb - this._wdbSlow);
      }
      anchorDb = (this._wdbSlow ?? wdb) + (cal.anchorOffsetDb ?? 4);
      this.diag.wdbSlow = this._wdbSlow;
      this.diag.anchorDb = anchorDb;
    }
    // FAST dB-fönster; auto-ankaret följer långsamt så sektionsdynamiken bevaras.
    const windowDb = Math.max(1, cal.windowDb ?? 18);
    shape = (wdb - (anchorDb - windowDb)) / windowDb;
    shape = shape < 0 ? 0 : shape > 1 ? 1 : shape;
    this._lastShape = shape;
    this.diag.wlevel = wlevel; this.diag.wdb = wdb;
    return shape;
  }

  /** UTJÄMNING OCH ATTACK/SLÄPP på nivån. Ut: formen 0..1. */
  private mjuka(shape: number, info: LotusInfo): number {
    const cal = info.cal as TvCalibration, P = this.periodMs;
    // ── 3. UTJÄMNING (formen uppdateras ~15 Hz medan motorn renderar ~57-75 Hz: stora hopp fördelas över flera ticks) ──
    const shapeUpMs = cal.shapeSmoothUpMs ?? 300;
    const shapeDownMs = cal.shapeSmoothDownMs ?? 120;
    if (shapeUpMs > 0 || shapeDownMs > 0) {
      if (this.shapeSm === undefined) this.shapeSm = shape;
      else {
        const shapeMs = shape > this.shapeSm ? shapeUpMs : shapeDownMs;
        const shapeAlpha = shapeMs > 0 ? 1 - Math.exp(-P / shapeMs) : 1;
        this.shapeSm += shapeAlpha * (shape - this.shapeSm);
      }
      shape = this.shapeSm;
    }

    // ── 4. ATTACK/SLÄPP: snabb attack, mjuk logaritmisk release; tidsbaserad alfa (info.dtMs) så fade-takten är densamma när ticks hoppar ──
    const _eRatio = info.dtMs / 125;
    if (shape < this.smoothed) {
      const alpha = 1 - Math.pow(1 - cal.releaseAlpha, _eRatio);
      const _lo = 1e-4;
      const _c = this.smoothed < _lo ? _lo : this.smoothed;
      const _t = shape < _lo ? _lo : shape;
      this.smoothed = _c * Math.pow(_t / _c, alpha);
    } else {
      const alpha = 1 - Math.pow(1 - cal.attackAlpha, _eRatio);
      // MJUK attack vid låg energi (brus snäpper inte → inget flimmer), full SNAP vid hög energi.
      const _softFloor = cal.lowSoftFloor;
      const _softK = _softFloor + (1 - _softFloor) * Math.min(1, shape / 0.5);
      this.smoothed += alpha * _softK * (shape - this.smoothed);
    }
    let shapeSm = this.smoothed;
    if (shapeSm < 0) shapeSm = 0;
    if (shapeSm > 1) shapeSm = 1;
    return shapeSm;
  }

  /** TV-ljuset denna tick (0..1): nivån, tystnaden (-> 0), utjämningen och toningen. */
  steg(info: LotusInfo, tyst: boolean): number {
    const cal = info.cal;
    const n = this.niva(info);
    let f = this.mjuka(tyst ? 0 : n, info);
    // TONINGEN: egen upp/ner-tidskonstant på ljuset ut (cal.tvFadeInMs/OutMs).
    if ((cal.tvFadeInMs ?? 0) > 0 || (cal.tvFadeOutMs ?? 0) > 0) {
      if (this.tvSm < 0) this.tvSm = f;
      else {
        const ms = (f > this.tvSm ? cal.tvFadeInMs : cal.tvFadeOutMs) ?? 0;
        this.tvSm += (ms > 0 ? 1 - Math.exp(-(info.tickMs || 18) / ms) : 1) * (f - this.tvSm);
      }
      f = this.tvSm;
    }
    return f;
  }
}
