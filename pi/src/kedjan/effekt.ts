/**
 * EFFEKT (lotus, 2026-12-01; ägaren: "skulle vi ju egentligen aktivera den i lotus och effekten mest bara sätta färg?" - "Kör").
 * Effekten formar ljuset: HJARTSLAG lämnar slagets puls (kedjan/effektHjartslag.ts, flyttad hit ur heartbeat 12-19), TV sitt eget
 * ljus. Låtens energi (taket) läggs på efter effekten, i heartbeat-blocket (kedjan/heartbeat.ts = energilagret). Effekten äger också
 * (flyttat ordagrant ur output 12-15):
 *   FÄRGEN     palettens mål, övertoningen (colorFadeMs, 3 s) och färgtilten på spektralbalansen (vilar i tystnad).
 *   TYSTNADEN  effektens tystnadsgrind (förr i heartbeat-blocket; färgtilten behöver den i samma tick).
 */
import type { EffektBlock, EffektUt } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal, EffektVal, Nyckel } from './dirigent.js';
import { TvEffekt, type EffektDiag } from './effektTv.js';
import { HjartslagEffekt } from './effektHjartslag.js';

/** Ljuset genom lotus-kedjan: form = ljuset 0..1 (effektens ljus), puls = hjärtslagets puls 0..1 som HEARTBEAT lägger låtens energi
 *  på (räknas alltid, även när TV lyser), H = slagets stigtid (ms), tyst = effektens tystnad, r/g/b = färgen före lampans
 *  kalibrering (0..255, flyttal). */
export interface LotusLjus { form: number; puls: number; H: number; tyst: boolean; r: number; g: number; b: number }

/** Nivån ska ha legat under cal.tickEnergyFloor så här länge innan det räknas som tystnad (12-14). */
export const TYST_EFTER_MS = 1000;

/** Takten räknas som säker efter ms i följd låst med tempot inom andel (12-14, ägaren: fladder "mellan att den inte visste takten
 *  till att den visste den"; mätt efter ett låtbyte: låst/olåst 12 gånger och tempot 86-150 BPM på 30 s). */
export const TAKT_SAKER = { ms: 2000, andel: 0.05 };
/** Färgtiltens utjämning av basandelen (ms, 12-14, ägaren: rött hoppade 5-10 steg per paket med basandelen). */
const TILT_MS = 1000;

/** NYCKELN TAKT: analysatorns klocka låst (info.takt) i TAKT_SAKER.ms i följd med tempot inom TAKT_SAKER.andel. Släpper direkt. */
function taktNyckel(): Nyckel<LotusInfo> {
  let sedan = NaN, bpm = 0;
  return { namn: 'takt', villkor(info: LotusInfo): boolean {
    if (!info.takt) { sedan = NaN; return false; }
    if (!(sedan === sedan) || Math.abs(info.bpm - bpm) > TAKT_SAKER.andel * bpm) { sedan = info.visasMs; bpm = info.bpm; }
    return info.visasMs - sedan >= TAKT_SAKER.ms;
  } };
}

/**
 * LOTUS EFFEKTER - listan dirigenten väljer ur, första knippan som håller vinner:
 *   TV         när Sonos spelar TV (nyckeln tv = info.tv, ingen hålltid: bytet är direkt). Formar sitt ljus själv (kedjan/effektTv.ts)
 *              och säger nej till heartbeat.
 *   HJARTSLAG  musiken (reserven, tom knippa). Klarar själv både takt (klockans slag, nyckeln takt) och ingen takt (bara ljudet).
 */
export type LotusEffektNamn = 'tv' | 'hjartslag';
export const LOTUS_EFFEKTER: ReadonlyArray<EffektVal<LotusInfo> & { namn: LotusEffektNamn }> = [
  { namn: 'tv', knippa: [{ namn: 'tv', villkor: (info: LotusInfo): boolean => info.tv }] },
  { namn: 'hjartslag', knippa: [taktNyckel()] },   // med klockans slag (nyckeln takt)
  { namn: 'hjartslag', knippa: [] },                // reserven: bara ljudet
];

export class LotusEffekt implements EffektBlock<LotusInfo, DirigentVal, LotusLjus> {
  private readonly ut: EffektUt<LotusLjus> = { ljus: { form: 1, puls: 0, H: 0, tyst: false, r: 0, g: 0, b: 0 }, heartbeat: 1 };
  private _basSm = NaN;
  private _underSedan = NaN;   // när nivån gick under tystnadsgrinden (NaN = över)
  // ── färgen ──
  color: [number, number, number] = [255, 80, 0];
  /** Fade-mål: setColor/setPalette sätter detta; ticken tvinar `color` hit över colorFadeMs. */
  colorTarget: [number, number, number] = [255, 80, 0];
  colorFadeMs = 3000;
  palette: [number, number, number][] = [];
  paletteVersion = 0;
  private _lastSeenPaletteVersion = -1;
  private _lastTickAtForFade = 0;
  /** Effekten TV (eget ljus, nej till heartbeat). */
  readonly tv: TvEffekt;
  /** Effekten HJÄRTSLAG (slagets puls; heartbeat lägger taket på). */
  readonly hjartslag = new HjartslagEffekt();
  constructor(periodMs: number, diag: EffektDiag) { this.tv = new TvEffekt(periodMs, diag); }

  /** Ny session (play/anslutning). */
  nollstallSession(): void { this._underSedan = NaN; this._lastTickAtForFade = 0; this.tv.nollstallSession(); this.hjartslag.nollstallSession(); }

  /** Effektens tystnad: ingångsnivån under cal.tickEnergyFloor är rumsbrus, inte musik.
   *  Kvar som nivågrind (inte frame.silent): analysatorns tystnad mäts på den AGC-utjämnade nivån mot en annan gräns, så
   *  ljuset skulle ändras - se LAGET.md 11-29. */
  private tystnad(info: LotusInfo): boolean {
    const tickFloor = info.cal.tickEnergyFloor;
    const under = tickFloor > 0 && info.level < tickFloor;
    // TYST FÖRST EFTER EN STUND (12-14, ägaren: fladder vid låg volym; mätt vol 8: grinden slog till 14 ggr/170 s mitt i lugna
    // partier, 0,2-0,5 s åt gången, ljuset -10..-25 pp). Nivån skiljer inte musik från maskinerna vid låg volym (pausat: bakgrund
    // p50 -50 dBFS, lugna partier -62..-55), varaktigheten gör det: låtbyten är tysta i sekunder, dippar i musiken kortare.
    if (!under) { this._underSedan = NaN; return false; }
    if (!(this._underSedan === this._underSedan)) this._underSedan = info.tickStart;
    return info.tickStart - this._underSedan >= TYST_EFTER_MS;
  }

  /** Tystnaden, ljuset (hjärtslag: pulsen och heartbeat på; tv: eget ljus och nej till heartbeat) och färgen. */
  steg(info: LotusInfo, val: DirigentVal): EffektUt<LotusLjus> {
    const ut = this.ut, ljus = ut.ljus;
    const tyst = this.tystnad(info);
    ljus.tyst = tyst;
    this.hjartslag.steg(info, val, tyst);
    ljus.puls = this.hjartslag.puls; ljus.H = this.hjartslag.H;
    if (val.effekt === 'tv') { ljus.form = this.tv.steg(info, tyst); ut.heartbeat = 0; }
    else { ljus.form = ljus.puls; ut.heartbeat = 1; }
    // FÄRG-TILT på spektralbalansen (aldrig ljusstyrka): bas-tung mix → varmare, diskant-tung → svalare. Basandelen utjämnad.
    const bs = info.bands.bassShare ?? 0.5;
    this._basSm = this._basSm === this._basSm ? this._basSm + (bs - this._basSm) * Math.min(1, info.tickMs / TILT_MS) : bs;
    const tilt = info.cal.colorSpectralTilt;
    const varm = tilt > 0 ? (this._basSm * 2 - 1) * tilt : 0;

    // ── FÄRGEN: palettens mål, tidsbaserad tvining ──
    if (this.paletteVersion !== this._lastSeenPaletteVersion && this.palette.length > 0) {
      const p0 = this.palette[0];
      this.colorTarget[0] = p0[0];
      this.colorTarget[1] = p0[1];
      this.colorTarget[2] = p0[2];
      this._lastSeenPaletteVersion = this.paletteVersion;
    }
    const _tickStart = info.tickStart;
    const _prevFadeAt = this._lastTickAtForFade || _tickStart;
    const k = this.colorFadeMs > 0
      ? Math.min(1, (_tickStart - _prevFadeAt) / this.colorFadeMs)
      : 1;
    this._lastTickAtForFade = _tickStart;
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
    // Färgtilten: rött × (1 + varm), blått × (1 − varm); vilar i tystnad.
    let cr = this.color[0], cb = this.color[2];
    if (varm !== 0 && !tyst) {
      cr = Math.min(255, cr * (1 + varm));
      cb = Math.min(255, cb * (1 - varm));
    }
    ljus.r = cr; ljus.g = this.color[1]; ljus.b = cb;
    return ut;
  }
}
