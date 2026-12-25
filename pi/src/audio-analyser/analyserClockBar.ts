/** KLOCKAN, DEL 3: ETTAN. Vilket av fyra slag takten börjar på: basens stigning, kickens återkomst och virveln på 2 och 4,
 *  bokfört per slag.
 *  Varför talen är som de är: docs/analysator/analyserClockBar.md */
import type { Frame } from "./analyser.js";
import type { Beat } from "./analyserClock.js";
import { stabilise } from "./analyserFack.js";

const BAR_DECAY = 0.99, BAR_MIN = 16, BAR_MARGIN = 0.06;   // glömska per slag, slag före första beskedet, ledning för att byta etta
const BAR_WIN0 = -0.2, BAR_WIN1 = 0.3, BAR_RISE_HOPS = 6;   // fönstret kring slaget (delar av slaget), stigningens hopp
const BAR_W_BASS = 0.5, BAR_W_BEAT = 0.25, BAR_R_MAX = 2;   // vikter: basgången och virveln mot kicken, tak för kickens återkomst
const BAR_Q = 8, BAR_BEAT_Q = 2;   // delar av slaget för virveln, varav slagets början

export class BarCount {
  constructor() { stabilise(this); }
  offset = 0;   // slag från ankaret till ettan
  shifts = 0;   // räknare för bänken

  // POÄNGEN per plats i takten
  private readonly kickScore = new Float64Array(4);   // kickens stigning
  private readonly bassScore = new Float64Array(4);   // basgången
  private readonly returnScore = new Float64Array(4);   // kickens återkomst
  private readonly snareScore = new Float64Array(4);   // virveln

  // RÄKNINGEN
  private beats = 0;   // slag räknade
  private beatIndex = NaN;   // slaget som mäts
  private downbeatSlot = 0;   // platsen som är ettan

  // SLAG SOM RUTNÄTET HOPPAT: platsen följer musiken
  private skipped = 0;   // 0 till 4, med decimaler
  private skippedBeats = 0;   // avrundat
  private lastBeatAt = 0;   // förra slagets tid
  private lastBeatIndex = NaN;   // och nummer

  // SLAGET SOM MÄTS
  private beatKick = 0;   // största stigningen i kicken
  private beatBass = 0;   // och i basen
  private beatLevel = 0;   // kickens topp
  private levelBefore1 = 0;   // förra slagets topp
  private levelBefore2 = 0;   // slaget före det
  private levelMean = 0;   // medel

  // VIRVELN: diskanten i slagets delar
  private readonly partSum = new Float64Array(BAR_Q);
  private readonly partCount = new Float64Array(BAR_Q);
  private partBeat = NaN;   // slaget som delas
  private trebleMean = 0;

  // STIGNINGEN över BAR_RISE_HOPS hopp
  private readonly kickHistory = new Float64Array(BAR_RISE_HOPS);
  private readonly bassHistory = new Float64Array(BAR_RISE_HOPS);
  private historyPos = 0;

  /** Har ettan tillräckligt underlag? */
  known(): boolean { return this.beats >= BAR_MIN; }

  /** Börja om. Ettan står kvar där den är tills nytt underlag finns. */
  reset(): void {
    this.kickScore.fill(0);
    this.bassScore.fill(0);
    this.returnScore.fill(0);
    this.snareScore.fill(0);
    this.partBeat = NaN;
    this.levelBefore1 = 0;
    this.levelBefore2 = 0;
    this.levelMean = 0;
    this.beats = 0;
    this.beatIndex = NaN;
    this.downbeatSlot = this.offset & 3;
    this.skipped = 0;
    this.skippedBeats = 0;
    this.lastBeatIndex = NaN;
  }

  /** Hoppet: slagets toppar samlas, och ett färdigt slag bokförs. */
  step(frame: Frame, beat: Beat, now: number): void {
    const spec = frame.specAbs;
    const at = this.historyPos;
    const kick = (spec?.sub ?? 0) + (spec?.kick ?? 0);
    const bass = spec?.bass ?? 0;
    const kickRise = kick - this.kickHistory[at];
    const bassRise = bass - this.bassHistory[at];
    this.kickHistory[at] = kick;
    this.bassHistory[at] = bass;
    this.historyPos = (at + 1) % BAR_RISE_HOPS;
    if (!(beat.bpm > 40)) return;
    const beatMs = 60000 / beat.bpm;
    const beatPos = (now - beat.anchorMs) / beatMs;
    const index = Math.floor(beatPos - BAR_WIN0);
    if (index !== this.beatIndex) {
      if (index === this.beatIndex + 1) this.commitBeat(beat.anchorMs + this.beatIndex * beatMs, beatMs);
      this.beatIndex = index;
      this.beatKick = 0;
      this.beatBass = 0;
      this.beatLevel = 0;
    }
    if (beatPos - index <= BAR_WIN1) {
      if (kickRise > this.beatKick) this.beatKick = kickRise;
      if (kick > this.beatLevel) this.beatLevel = kick;
      if (bassRise > this.beatBass) this.beatBass = bassRise;
    }
    {
      const wholeBeat = Math.floor(beatPos);
      if (wholeBeat !== this.partBeat) {
        if (wholeBeat === this.partBeat + 1) this.snareStep();
        this.partBeat = wholeBeat;
        this.partSum.fill(0);
        this.partCount.fill(0);
      }
      const part = Math.min(BAR_Q - 1, Math.floor((beatPos - wholeBeat) * BAR_Q));
      this.partSum[part] += spec?.treble ?? 0;
      this.partCount[part]++;
    }
    {
      const turn = ((((this.downbeatSlot + this.skippedBeats - this.offset) % 4) + 4) % 4);
      if (turn) this.offset += turn;
    }
  }

  /** Virveln: diskantens anslag i slagets början mot resten, på slagets plats. */
  private snareStep(): void {
    const sum = this.partSum;
    const count = this.partCount;
    const mean = this.trebleMean;
    let level = 0;
    let onBeat = 0;
    let rest = 0;
    for (let part = 0; part < BAR_Q; part++) {
      if (!(count[part] > 0)) return;
      level += sum[part] / count[part];
    }
    level /= BAR_Q;
    if (mean > 0) {
      for (let part = 0; part < BAR_Q; part++) {
        const value = sum[part] / count[part];
        const logLevel = Math.log((value > 0.3 * mean ? value : 0.3 * mean) / mean);
        if (part < BAR_BEAT_Q) {
          onBeat += logLevel;
        } else {
          rest += logLevel;
        }
      }
      this.snareScore[(((this.partBeat - this.skippedBeats) % 4) + 4) % 4] += onBeat / BAR_BEAT_Q - rest / (BAR_Q - BAR_BEAT_Q);
    }
    this.trebleMean = mean > 0 ? mean + 0.05 * (level - mean) : level;
  }

  /** Slaget beatIndex är färdigmätt: bokför det och välj ettan. */
  private commitBeat(beatAt: number, beatMs: number): void {
    if (this.lastBeatIndex === this.lastBeatIndex) {
      const skipped = this.skipped + (this.beatIndex - this.lastBeatIndex) - (beatAt - this.lastBeatAt) / beatMs;
      this.skipped = skipped - 4 * Math.floor(skipped / 4);
    }
    this.lastBeatAt = beatAt;
    this.lastBeatIndex = this.beatIndex;
    const skippedBeats = this.skippedBeats = Math.floor(this.skipped + 0.5);
    const kick = this.kickScore;
    const bass = this.bassScore;
    const returns = this.returnScore;
    const slot = (((this.beatIndex - skippedBeats) % 4) + 4) % 4;
    for (let i = 0; i < 4; i++) {
      kick[i] *= BAR_DECAY;
      bass[i] *= BAR_DECAY;
      returns[i] *= BAR_DECAY;
      this.snareScore[i] *= BAR_DECAY;
    }
    kick[slot] += this.beatKick;
    bass[slot] += this.beatBass;
    {
      const level = this.beatLevel;
      const before = this.levelBefore1 > this.levelBefore2 ? this.levelBefore1 : this.levelBefore2;
      if (this.levelMean > 0 && level > before) returns[slot] += Math.min(BAR_R_MAX, (level - before) / this.levelMean);
      this.levelBefore2 = this.levelBefore1;
      this.levelBefore1 = level;
      this.levelMean += (level - this.levelMean) / 16;
    }
    if (this.beats < 1000) this.beats++;
    if (this.beats < BAR_MIN) return;
    const kickSum = kick[0] + kick[1] + kick[2] + kick[3];
    const bassSum = bass[0] + bass[1] + bass[2] + bass[3];
    const returnSum = returns[0] + returns[1] + returns[2] + returns[3];
    const snare = this.snareScore;
    const snareSum = Math.abs(snare[0]) + Math.abs(snare[1]) + Math.abs(snare[2]) + Math.abs(snare[3]);
    if (!(kickSum > 0)) return;
    let bestSlot = 0;
    let best = -1e9;
    let second = -1e9;
    for (let i = 0; i < 4; i++) {
      const score = kick[i] / kickSum + (returnSum > 0 ? returns[i] / returnSum : 0) + (bassSum > 0 ? BAR_W_BASS * bass[i] / bassSum : 0)
        + (snareSum > 0 ? BAR_W_BEAT * (snare[(i + 1) & 3] + snare[(i + 3) & 3] - snare[i] - snare[(i + 2) & 3]) / snareSum : 0);
      if (score > best) {
        second = best;
        best = score;
        bestSlot = i;
      } else if (score > second) {
        second = score;
      }
    }
    if (bestSlot !== this.downbeatSlot && best - second >= BAR_MARGIN) {
      this.downbeatSlot = bestSlot;
      this.shifts++;
    }
  }
}
