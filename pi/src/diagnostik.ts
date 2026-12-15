/**
 * DIAGNOSTIK (lotus): diagnostikbilden (/api/live, /api/status), taktinfon (getBeatInfo), ram-inspelaren (recordFrames ->
 * frames.csv). Styr inget ljus. Utbrutet ur piEngine.ts 2026-11-30.
 */
import { writeFile } from 'node:fs';
import { join } from 'node:path';
import { getLatestFrame, getAnalyserBeatErr } from './alsaMic.js';
import { MIN_BEAT_CONFIDENCE } from './audio-analyser/beatClock.js';
import { DATA_DIR } from './storage.js';
import type { LotusEffektNamn } from './kedjan/effekt.js';
import { KLOCKFAS_MS, type LotusHeartbeat } from './kedjan/heartbeat.js';
import type { LotusOutput } from './kedjan/output.js';
import type { LotusInfo } from './kedjan/input.js';
import type { DirigentVal } from './kedjan/dirigent.js';
import type { LightCalibration } from './installningar.js';

// ── Diagnostics snapshot — mutated in-place every tick, zero-alloc ──
export interface DiagSnapshot {
  rawRms: number;
  bassRms: number;
  midHiRms: number;
  /** ABSOLUT amplitud från INPUT (rå RMS × tvåpunktsGain) */
  level: number;
  /** SEKTIONSENERGI från analysatorn, efter heartbeat-smoothing (0..1) */
  shape: number;
  /** Slutlig form från intensity + onset-punch (0..1) */
  energyForm: number;
  energyNorm: number;
  brightnessPct: number;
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
  level: 0, shape: 0, energyForm: 0,
  energyNorm: 0,
  brightnessPct: 0,
  finalR: 0, finalG: 0, finalB: 0,
  tickCount: 0, lastTickUs: 0,
  inSilence: false, tickSilenceCount: 0,
};

/** Efter varje tick: ram-inspelaren och diagnostikbilden. */
export class Diagnostik {
  // FRAME_RECORDER — mätverktyget: en rad per faktiskt skickad BLE-ram.
  private _recBuf: string[] = [];
  private _recTarget = 0;
  private _recT0 = 0;

  /** niva = det som formar nivån just nu: heartbeat-blocket (musik) eller effekten TV. */
  efterTick(inf: LotusInfo, ef: LotusHeartbeat, niva: NivaDiag, out: LotusOutput): void {
    const bands = inf.bands, level = inf.level, pct = out.pct, tyst = ef.tyst;

    // ── FRAME_RECORDER — sann utsignal, en rad per faktiskt skickad ram (~53 Hz).
    // HTTP-pollning duger inte: för glest samplat för pulsformen, OCH 33 Hz-polling
    // belastar Zero 2W:n så mycket att den försämrar det den mäter.
    if (out.skickat === 'sent') {
      const _rf = inf.cal.recordFrames ?? 0;
      if (_rf > 0) {
        if (this._recTarget !== _rf) { this._recTarget = _rf; this._recBuf = []; this._recT0 = performance.now(); }
        if (this._recBuf.length < _rf) {
          const _ph = ef.tider.fas(inf, Date.now());
          this._recBuf.push([Math.round(performance.now() - this._recT0), pct, _ph,
                             inf.bpm, getLatestFrame()?.beatTrust ?? 0, niva.shapeSm ?? 0].join(','));
          if (this._recBuf.length === _rf) {
            const _csv = 'tms,pct,phase,bpm,trust,shape\n' + this._recBuf.join('\n') + '\n';
            writeFile(join(DATA_DIR, 'frames.csv'), _csv, () => {});
          }
        }
      }
    }

    // ── Diagnostics ──
    const fc = out.finalColor;
    { const _fb = inf.frame as any; diag.anBass = _fb?.bassEnergy ?? 0; diag.anBassShort = _fb?.bassEnergyShort ?? 0; diag.anBassPart = _fb?.bassLevel ?? 0; }
    diag.energyNorm = out.outN;
    diag.rawRms = bands.totalRms;
    diag.bassRms = bands.bassRms;
    diag.midHiRms = bands.midHiRms;
    diag.level = level;
    diag.shape = niva.shapeUt;
    diag.energyForm = ef.form;

    diag.brightnessPct = pct;
    diag.finalR = fc[0];
    diag.finalG = fc[1];
    diag.finalB = fc[2];
    diag.tickCount++;
    diag.lastTickUs = ((performance.now() - inf.tickStart) * 1000 + 0.5) | 0;
    diag.inSilence = tyst;
    if (tyst) diag.tickSilenceCount++;
  }
}

export interface BeatInfo {
  locked: boolean; bpm: number; confidence: number; phase: number;
  nextBeatMs: number; beatErr: number; slagstarter: number; leadMs: number; chainMs: number;
  energySm: number; trust: number; shapeSm?: number;
  coasting: boolean; reacquiring: boolean; effekt: LotusEffektNamn; effektW: number; nycklar: Record<string, boolean>;
}

/** Taktklockans tillstånd — för /api/status och UI. Takten är analysatorns klocka. */
/** Nivåns diagnostik (heartbeat-blocket i musik, effekten TV i TV-läget). */
export interface NivaDiag { shapeSm?: number; smoothed: number; shapeUt: number }
export function beatInfo(eff: LotusHeartbeat, niva: NivaDiag, dirVal: DirigentVal, cal: LightCalibration, reacqUntil: number): BeatInfo {
  const now = Date.now();
  const pu = eff.tider, lead = pu.leadMs;
  // Analysatorns klocka (samma läsning som INPUT): låst = tempo > 40, ankare och konfidens >= MIN_BEAT_CONFIDENCE.
  const f = getLatestFrame(), bpm = f && f.bpm > 40 ? f.bpm : 0;
  const locked = bpm > 0 && f!.beatPhaseMs > 0 && f!.bpmConfidence >= MIN_BEAT_CONFIDENCE;
  const per = bpm > 0 ? 60000 / bpm : 500;
  const since = locked ? now - (f!.beatPhaseMs - KLOCKFAS_MS) + lead : 0;
  const phase = locked ? (((since % per) + per) % per) / per : 0;
  return {
    locked,
    bpm,
    confidence: f?.bpmConfidence ?? 0,
    phase,
    nextBeatMs: locked ? (1 - phase) * per : 0,
    beatErr: getAnalyserBeatErr(),
    slagstarter: pu.antal,
    trust: getLatestFrame()?.beatTrust ?? 0,   // analysatorns tillit (frame.beatTrust), samma tal som DMX-dirigenten laser
    effekt: dirVal.effekt as LotusEffektNamn, effektW: eff.effW, nycklar: dirVal.nycklar,
    energySm: niva.smoothed,
    shapeSm: niva.shapeSm,
    leadMs: lead,
    chainMs: cal.chainLatencyMs ?? 30,
    coasting: false,   // klockan rullar sjalv (analysatorn); motorn har ingen egen utrullning langre
    reacquiring: now < reacqUntil,
  };
}
