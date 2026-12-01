/**
 * DIAGNOSTIK (lotus): diagnostikbilden (/api/live, /api/status), taktinfon (getBeatInfo), ram-inspelaren (recordFrames ->
 * frames.csv) och klapp-läget (mätning ljud->ljus). Styr inget ljus utom klapp-läget, som är ett mätläge. Utbrutet ur piEngine.ts
 * 2026-11-30 utan att ändra något.
 */
import { writeFile } from 'node:fs';
import { join } from 'node:path';
import { getLatestFrame, getAnalyserBeatErr } from './alsaMic.js';
import { MIN_BEAT_CONFIDENCE } from './audio-analyser/beatClock.js';
import { DATA_DIR } from './storage.js';
import type { LotusEffektNamn } from './kedjan/effekt.js';
import { ANDNING, type LotusHeartbeat } from './kedjan/heartbeat.js';
import type { LotusOutput } from './kedjan/output.js';
import type { LotusInfo } from './kedjan/input.js';
import type { DirigentVal } from './kedjan/dirigent.js';
import type { LightCalibration } from './installningar.js';

// EN ÄRLIG GAIN (2026-08-23): ljusstyrka är en LINJÄR funktion av den gain:ade rå-inputen; enda känslighets-kontrollen är
// tvåpunkts-gain-kurvan mot Sonos-volym. OBS: tickEnergyFloor/onsetEnergyFloor jämförs mot RÅ bands-RMS.
export function normalizeFixed(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

// ── Diagnostics snapshot — mutated in-place every tick, zero-alloc ──
export interface DiagSnapshot {
  rawRms: number;
  bassRms: number;
  midHiRms: number;
  bassNorm: number;
  midHiNorm: number;
  /** ABSOLUT amplitud från INPUT (rå RMS × tvåpunktsGain) */
  level: number;
  /** Långsam envelope av level — rå loudness-källa */
  ampEnv: number;
  /** SEKTIONSENERGI från analysatorn, efter heartbeat-smoothing (0..1) */
  shape: number;
  /** Loudness-viktat max för energyForm (floorN..1) */
  ceiling: number;
  /** Loudness-skala från rå amplitud-envelope (0..1) */
  loudness: number;
  /** Slutlig form från intensity + onset-punch (0..1) */
  energyForm: number;
  energyNorm: number;
  onsetBoost: number;
  brightnessPct: number;
  bleScaleRaw: number;
  finalR: number; finalG: number; finalB: number;
  tickCount: number;
  lastTickUs: number;
  inSilence: boolean;
  tickSilenceCount: number;
  /** Frekvensviktad nivå (dB-vägen) */
  wlevel?: number;
  /** 20·log10(wlevel) — mät detta live för att sätta anchorDb */
  wdb?: number;
  /** Långsam EMA av wdb — ankarets underlag (mät wdb/wdbSlow/anchorDb i 2 Hz) */
  wdbSlow?: number;
  /** Analysatorns basenergi (frame.bassEnergy / bassEnergyShort / bassLevel) - bara matning, for jamforelse mot shape (11-12). */
  anBass?: number; anBassShort?: number; anBassPart?: number;
  /** wdbSlow + anchorOffsetDb — fönstrets ÖVERKANT */
  anchorDb?: number;
}

/** Diagnostikbilden (en för hela processen). Effekten skriver dB-fälten (wlevel, wdb, wdbSlow, anchorDb) direkt. */
export const diag: DiagSnapshot = {
  rawRms: 0, bassRms: 0, midHiRms: 0,
  bassNorm: 0, midHiNorm: 0,
  level: 0, ampEnv: 0, shape: 0, ceiling: 0, loudness: 0, energyForm: 0,
  energyNorm: 0, onsetBoost: 0,
  brightnessPct: 0, bleScaleRaw: 0,
  finalR: 0, finalG: 0, finalB: 0,
  tickCount: 0, lastTickUs: 0,
  inSilence: false, tickSilenceCount: 0,
};

/** Efter varje tick: loudness-envelopen (bara diagnostik), ram-inspelaren och diagnostikbilden. */
export class Diagnostik {
  // LOUDNESS (bara diagnostik: diag.loudness/ceiling/ampEnv, ingen ljusväg): långsam envelope av ingångsnivån, attack ~300 ms, release ~2,5 s.
  private ampEnv = 0;
  // FRAME_RECORDER — mätverktyget: en rad per faktiskt skickad BLE-ram.
  private _recBuf: string[] = [];
  private _recTarget = 0;
  private _recT0 = 0;

  efterTick(inf: LotusInfo, ef: LotusHeartbeat, out: LotusOutput): void {
    const bands = inf.bands, level = inf.level, pct = out.pct, tyst = ef.tyst;

    // LOUDNESS (diagnostik): långsam envelope av ingångsnivån, upp ~300 ms, ner ~2,5 s.
    const envUp = 1 - Math.exp(-inf.dtMs / 300);
    const envDown = 1 - Math.exp(-inf.dtMs / 2500);
    const envA = level > this.ampEnv ? envUp : envDown;
    this.ampEnv += envA * (level - this.ampEnv);
    const ampEnv = this.ampEnv;
    const floorN = out.golvPct / 100;
    diag.loudness = ampEnv;
    diag.ceiling = floorN + (1 - floorN) * ampEnv;

    // ── FRAME_RECORDER — sann utsignal, en rad per faktiskt skickad ram (~53 Hz).
    // HTTP-pollning duger inte: för glest samplat för pulsformen, OCH 33 Hz-polling
    // belastar Zero 2W:n så mycket att den försämrar det den mäter.
    if (out.skickat === 'sent') {
      const _rf = inf.cal.recordFrames ?? 0;
      if (_rf > 0) {
        if (this._recTarget !== _rf) { this._recTarget = _rf; this._recBuf = []; this._recT0 = performance.now(); }
        if (this._recBuf.length < _rf) {
          const _ph = ef.puls.fas(inf, Date.now());
          this._recBuf.push([Math.round(performance.now() - this._recT0), pct, _ph,
                             inf.bpm, getLatestFrame()?.beatTrust ?? 0, ef.shapeSm ?? 0,
                             ef.puls.varde].join(','));
          if (this._recBuf.length === _rf) {
            const _csv = 'tms,pct,phase,bpm,trust,shape,boost\n' + this._recBuf.join('\n') + '\n';
            writeFile(join(DATA_DIR, 'frames.csv'), _csv, () => {});
          }
        }
      }
    }

    // ── Diagnostics ──
    const fc = out.finalColor, isPunch = out.isPunch;
    diag.bassNorm = normalizeFixed(bands.bassRms);
    { const _fb = inf.frame as any; diag.anBass = _fb?.bassEnergy ?? 0; diag.anBassShort = _fb?.bassEnergyShort ?? 0; diag.anBassPart = _fb?.bassLevel ?? 0; }
    diag.midHiNorm = normalizeFixed(bands.midHiRms);
    diag.energyNorm = out.outN;
    diag.rawRms = bands.totalRms;
    diag.bassRms = bands.bassRms;
    diag.midHiRms = bands.midHiRms;
    diag.level = level;
    diag.ampEnv = ampEnv;
    diag.shape = ef.shapeUt;
    diag.energyForm = ef.form;

    diag.onsetBoost = ef.puls.varde;
    diag.brightnessPct = pct;
    diag.bleScaleRaw = pct / 100;
    diag.finalR = isPunch ? 255 : fc[0];
    diag.finalG = isPunch ? 255 : fc[1];
    diag.finalB = isPunch ? 255 : fc[2];
    diag.tickCount++;
    diag.lastTickUs = ((performance.now() - inf.tickStart) * 1000 + 0.5) | 0;
    diag.inSilence = tyst;
    if (tyst) diag.tickSilenceCount++;
  }

  /** Guard against NaN/Infinity corrupting smoothing state */
  sanera(): void {
    if (!Number.isFinite(this.ampEnv)) this.ampEnv = 0;
  }
}

export interface BeatInfo {
  locked: boolean; bpm: number; confidence: number; phase: number;
  nextBeatMs: number; beatErr: number; gridPulses: number; leadMs: number; chainMs: number;
  subdivLevel: number; energySm: number; trust: number; shapeSm?: number;
  coasting: boolean; reacquiring: boolean; effekt: LotusEffektNamn; effektW: number; nycklar: Record<string, boolean>;
}

/** Taktklockans tillstånd — för /api/status och UI. Takten är analysatorns klocka; pulsen räknas i effekten andning. */
export function beatInfo(eff: LotusHeartbeat, dirVal: DirigentVal, cal: LightCalibration, reacqUntil: number): BeatInfo {
  const now = Date.now();
  const pu = eff.puls, lead = pu.leadMs;
  // Analysatorns klocka (samma läsning som INPUT): låst = tempo > 40, ankare och konfidens >= MIN_BEAT_CONFIDENCE.
  const f = getLatestFrame(), bpm = f && f.bpm > 40 ? f.bpm : 0;
  const locked = bpm > 0 && f!.beatPhaseMs > 0 && f!.bpmConfidence >= MIN_BEAT_CONFIDENCE;
  const per = bpm > 0 ? 60000 / bpm : 500;
  const since = locked ? now - (f!.beatPhaseMs - ANDNING.fasMs) + lead : 0;
  const phase = locked ? (((since % per) + per) % per) / per : 0;
  return {
    locked,
    bpm,
    confidence: f?.bpmConfidence ?? 0,
    phase,
    nextBeatMs: locked ? (1 - phase) * per : 0,
    beatErr: getAnalyserBeatErr(),
    gridPulses: pu.antal,
    subdivLevel: pu.perSlag - 1,
    trust: getLatestFrame()?.beatTrust ?? 0,   // analysatorns tillit (frame.beatTrust), samma tal som DMX-dirigenten laser
    effekt: dirVal.effekt as LotusEffektNamn, effektW: eff.effW, nycklar: dirVal.nycklar,
    energySm: eff.smoothed,
    shapeSm: eff.shapeSm,
    leadMs: lead,
    chainMs: cal.chainLatencyMs ?? 30,
    coasting: false,   // klockan rullar sjalv (analysatorn); motorn har ingen egen utrullning langre
    reacquiring: now < reacqUntil,
  };
}

/** KLAPP-LAGE (2026-09-21, matning ljud->ljus): bredbands-onset (flux) -> vit 100 % i 150 ms, annars 5 %. Inga grindar,
 *  ingen takt, ingen nivakanal. Slow-mo-video av en klapp ger da: hander mots (bild) vs ljudspik (A/V-offset) vs lampans blixt.
 *  Musiken far vara stoppad: klapp-laget haller motorn i aktivt lage (setPlaying(false) ignoreras sa lange laget ar pa). */
export class Klapp {
  pa = false;
  private _lastMs = 0;
  private _avg = 0;
  satt(on: boolean): void { this.pa = on; this._lastMs = 0; this._avg = 0; }
  /** Band-ramen: onset på flux (max 4/s). */
  detect(flux: number): void {
    const now = Date.now();
    if (flux > Math.max(0.01, 4 * this._avg) && now - this._lastMs > 250) { this._lastMs = now; console.log(`[klapp] onset flux ${flux.toFixed(3)} (medel ${this._avg.toFixed(3)})`); }
    this._avg += (flux - this._avg) * 0.02;
  }
  /** Blixten är på (onset inom 150 ms). */
  blixt(tickStart: number): boolean {
    return this.pa && this._lastMs > 0 && (tickStart >= 0 ? Date.now() - this._lastMs : 1e9) < 150;
  }
}
