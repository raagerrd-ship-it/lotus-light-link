/**
 * INPUT (lotus): mikrofonen genom analysatorn (alsaMic kör den delade analysatorn per band-ram). Blocket läser analysatorns
 * senaste information och lämnar den OFÖRÄNDRAD till motorn - nivån klampas bara till 0..1 (tvåpunktsgainens skala).
 *
 * LotusInfo är det motorn skickar genom kedjan: analysatorns frame + band (Grund/Snabb/Långsam) och det lotus-ramen (piEngine)
 * fyller i före varje tick: kalibreringen, lägena (TV/klapp), när paketet visas (radions nästa händelse), låtklockan och showens
 * krokar. Takten (takt/bpm) läses ur analysatorns klocka (frame.bpm, bpmConfidence, beatPhaseMs) - motorn har ingen egen klocka.
 */
import { getLatestBands, getLatestFrame, type BandResult } from '../alsaMic.js';
import { MIN_BEAT_CONFIDENCE } from '../audio-analyser/beatClock.js';
import type { Frame } from '../audio-analyser/index.js';
import { bleStats } from '../ble-driver/state.js';
import type { LightCalibration, TickConstants } from '../piEngine.js';
import type { InputBlock } from './motor.js';

export interface LotusInfo {
  // ── ur mikrofonen/analysatorn (INPUT) ──
  frame: Frame | null;
  bands: BandResult;
  /** Ingångsnivån (frame.inputRms × tvåpunktsgainen), klampad 0..1. */
  level: number;
  /** ms sedan förra ticken med information (högst 250; första ticken = tickMs). */
  dtMs: number;
  // ── ur lotus-ramen (piEngine), ifyllt före ticken ──
  tickStart: number;
  tickMs: number;
  cal: LightCalibration;
  tc: TickConstants;
  tv: boolean;
  klapp: boolean;
  /** Analysatorns klocka har ett pålitligt tempo (bpm > 40, ankare, konfidens >= MIN_BEAT_CONFIDENCE = det hasBeat kallar låst)
   *  och dess BPM (0 utan klocka). */
  takt: boolean;
  bpm: number;
  /** Väggtid (Date.now-ms) då paketet som räknas nu visas: radions nästa händelse (tick-synken). Pulsen räknas för den. */
  visasMs: number;
  /** Låtklockans position (ms) eller null. */
  pos: () => number | null;
  /** Inspelad show: ersätter pct om en show finns och drev ljuset (annars orört). */
  show: (pct: number) => number;
  /** Showens färgtvätt mot vitt (0..1), -1 = ingen. */
  showTvatt: () => number;
  /** Drop-blixten (processDrop) är aktiv denna tick. */
  dropBlixt: boolean;
  /** Klapp-läget: blixt på (onset inom 150 ms). */
  klappPa: boolean;
}

export class LotusInput implements InputBlock<LotusInfo> {
  /** Samma objekt varje tick (inget skräp per tick). */
  readonly info: LotusInfo;
  private _lastAt = 0;
  constructor(info: LotusInfo) { this.info = info; }
  /** Ny session (play/anslutning): första ticken räknar dt = tickMs. */
  nollstall(): void { this._lastAt = 0; }
  las(): LotusInfo | null {
    const bands = getLatestBands();
    if (!bands || !Number.isFinite(bands.totalRms)) { bleStats.tickAbortNoMicCount++; return null; }
    const i = this.info;
    i.bands = bands;
    i.frame = getLatestFrame();
    i.level = Math.max(0, Math.min(1, bands.totalRms));
    const f = i.frame;
    i.bpm = f && f.bpm > 40 ? f.bpm : 0;
    i.takt = i.bpm > 0 && f!.beatPhaseMs > 0 && f!.bpmConfidence >= MIN_BEAT_CONFIDENCE;
    const t = i.tickStart;
    i.dtMs = this._lastAt > 0 ? Math.min(250, t - this._lastAt) : i.tickMs;
    this._lastAt = t;
    return i;
  }
}
