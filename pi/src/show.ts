/**
 * LÅTBYTET OCH LÅTKLOCKAN (lotus): låtbytet (hinten till analysatorn), låtklockan (Sonos-positionen, läses av inspelaren) och
 * tempofacit/inlärningen (statistik per låt, styr inget ljus). Utbrutet ur piEngine.ts 2026-11-30.
 * Den inspelade showen och låtminnets ljus (useRecording) togs bort 2026-12-15: ljuset har en väg, kedjan.
 */
import { SongClock } from './songClock.js';
import { getLatestFrame, hintAnalyserTrackChange, getRecentKicks } from './alsaMic.js';
import { dlog, isDebugEnabled } from './debugLog.js';
import type { LotusOutput } from './kedjan/output.js';
import type { Installningar } from './installningar.js';

export class Show {
  private _songArtist = '';
  private _songTitle = '';
  /** KATALOGTEMPO (09-18): publicerat BPM for aktuell lat (Deezer), 0 = inget. Se setMetaTempo + tempoFacit. */
  private _metaBpm = 0; private _metaSource = ''; private _metaRatio = 0; private _metaVerdict = ''; private _metaDrives = false;
  private _metaVerdictSaver: ((artist: string, title: string, verdict: string, analyserBpm: number, ratio: number) => void) | null = null;
  /** INLARNING (09-18): per lat samlas analysatorns bpm/konfidens (1 Hz) och kick-ringens intervall (var 5 s) och
   *  skrivs vid latbyte till katalogcachen bredvid facit-tempot. Sa lar vi analysatorn - vi ersatter den inte. */
  private _learnBpm: number[] = []; private _learnConf: number[] = []; private _learnRing = new Map<number, number>();
  private _learnLastAt = 0; private _learnLastRingAt = 0; private _learnLastKick = 0; private _learnStartAt = 0;
  private _learnSaver: ((artist: string, title: string, summary: Record<string, number>) => void) | null = null;
  /** Vidgat re-lås-fönster efter låtbyte (getBeatInfo().reacquiring). */
  reacqUntil = 0;

  /** Latklockan: var i laten vi ar, pa millisekunden. Se songClock.ts. */
  private _clock = new SongClock();

  /** out: färgindex nollställs vid låtbyte; inst: TV-läget. */
  constructor(private readonly out: LotusOutput, private readonly inst: Installningar) {}

  setMetaVerdictSaver(fn: ((artist: string, title: string, verdict: string, analyserBpm: number, ratio: number) => void) | null): void {
    this._metaVerdictSaver = fn;
  }
  setLearnSaver(fn: ((artist: string, title: string, summary: Record<string, number>) => void) | null): void {
    this._learnSaver = fn;
  }
  /** 1 Hz: analysatorns bpm/konfidens. Var 5 s: nya kick-intervall ur ringen till ett 5 ms-histogram. */
  private learnSample(frame: { bpm?: number; bpmConfidence?: number } | null): void {
    const now = Date.now();
    if (now - this._learnLastAt < 1000) return;
    this._learnLastAt = now;
    if (!this._learnStartAt) this._learnStartAt = now;
    const b = frame?.bpm ?? 0, c = frame?.bpmConfidence ?? 0;
    if (!this.inst.tvMode && b > 0 && this._learnBpm.length < 900) { this._learnBpm.push(b); this._learnConf.push(c); }   // TV-lage lar inte (09-20)
    if (now - this._learnLastRingAt >= 5000) {
      this._learnLastRingAt = now;
      const ks = getRecentKicks();
      for (let i = 1; i < ks.length; i++) {
        if (ks[i] <= this._learnLastKick) continue;               // redan raknat
        const dt = ks[i] - ks[i - 1];
        if (dt > 0 && dt < 2000) { const bin = Math.round(dt / 5) * 5; this._learnRing.set(bin, (this._learnRing.get(bin) ?? 0) + 1); }
      }
      if (ks.length) this._learnLastKick = ks[ks.length - 1];
    }
  }
  /** Facit-raden: vad analysatorn sa under laten och hur kick-strommen sag ut. ringPerBeat = 4 betyder
   *  fyra regelbundna transienter per analysatorslag ("Ego": analysatorn 86, ringen 172 ms => 4 => 172 BPM). */
  private learnSummary(): Record<string, number> {
    const med = (a: number[]) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
    const bpmMed = med(this._learnBpm);
    let mode = 0, modeN = 0, total = 0;
    for (const [bin, n] of this._learnRing) { total += n; if (n > modeN) { modeN = n; mode = bin; } }
    let wsum = 0, wn = 0;
    for (const [bin, n] of this._learnRing) if (mode > 0 && Math.abs(bin / mode - 1) <= 0.1) { wsum += bin * n; wn += n; }
    const ringMs = wn ? wsum / wn : 0;
    const r2 = (x: number) => Math.round(x * 100) / 100;
    return {
      samples: this._learnBpm.length, durationS: Math.round((Date.now() - this._learnStartAt) / 1000),
      bpmMedian: bpmMed, bpmMin: this._learnBpm.length ? Math.min(...this._learnBpm) : 0, bpmMax: this._learnBpm.length ? Math.max(...this._learnBpm) : 0,
      confMedian: r2(med(this._learnConf)),
      ringIntervalMs: Math.round(ringMs * 10) / 10, ringRegular: total ? r2(wn / total) : 0, ringN: total,
      ringPerBeat: ringMs > 0 && bpmMed > 0 ? r2((60000 / bpmMed) / ringMs) : 0,
    };
  }
  private learnReset(): void {
    this._learnBpm = []; this._learnConf = []; this._learnRing = new Map();
    this._learnLastAt = 0; this._learnLastRingAt = 0; this._learnLastKick = 0; this._learnStartAt = 0;
  }
  /** TV-LAGE LAR INTE (2026-09-20, anvandaren): TV har inget latnamn, sa notifyTrackChange kors aldrig och forra latens
   *  larackumulatorer skulle annars fyllas med TV-ljud tills nasta riktiga lat (och dess dom/facit-rad forgiftas).
   *  Vid TV-start skrivs forra latens rad (om >= 10 s data) och allt nollas; under TV ackumuleras inget (se learnSample).
   *  Fangster/facit/katalog ar redan gatade: TV = tomt namn = inget latbyte (index.ts noteTrackName). */
  tvBorjar(): void {
    if (this._songTitle && this._learnBpm.length >= 10) {
      try { this._learnSaver?.(this._songArtist, this._songTitle, this.learnSummary()); } catch { /* cachen far aldrig falla motorn */ }
    }
    this.learnReset();
  }
  /** Katalogtempo for aktuell lat (async uppslag: ignoreras om laten redan bytt). Domen faller i
   *  tempoFacit nar analysatorn har ett sakert varde; tills dess galler katalogen provisoriskt. */
  setMetaTempo(bpm: number, source: string, artist: string, title: string): void {
    if ((artist || '') !== this._songArtist || (title || '') !== this._songTitle) {
      console.log(`[tempo] katalogsvar for annan lat ignoreras (${artist} - ${title})`); return;
    }
    this._metaBpm = bpm > 0 ? bpm : 0; this._metaSource = source; this._metaRatio = 0; this._metaVerdict = bpm > 0 ? 'vantar' : '';
    if (bpm > 0) console.log(`[tempo] katalog ${source}: ${bpm.toFixed(1)} BPM for "${title}" (analysatorn just nu ${getLatestFrame()?.bpm ?? 0})`);
  }
  /** For /api/status: vad katalogen sa, hur det stamde med analysatorn, och om det driver gridet. */
  get metaTempo(): { bpm: number; source: string; ratio: number; verdict: string; drives: boolean } {
    return { bpm: this._metaBpm, source: this._metaSource, ratio: this._metaRatio, verdict: this._metaVerdict, drives: this._metaDrives };
  }

  /**
   * Sonos rapporterade position. Matas sa ofta det gar — klockan anvander bara
   * FORANDRINGAR (flankarna), for vardet sjalvt ar kvantiserat till hela
   * sekunder och darmed ±500 ms. Flanken daremot ar skarp.
   */
  onSonosPosition(posMs: number | null): void {
    this._clock.onPosition(posMs, Date.now());
  }

  /** Latklockans tillstand — for status/UI och for sektionsuppslag. */
  songClockState() { return this._clock.state(Date.now()); }

  /** Var i laten vi ar just nu, ms. null = klockan vet inte an. */
  get songPositionMs(): number | null { return this._clock.state(Date.now()).positionMs; }

  /** Diagnostik för status: låtklockan och de senaste kickarna. */
  get memoryStatus() {
    const c = this._clock.state(Date.now());
    return {
      positionMs: c.positionMs == null ? null : Math.round(c.positionMs),
      /** Senaste 64 slagens rå kickAtMs, kronologiskt. */
      kicks: getRecentKicks(),
      clockEdges: c.edges,
      clockDriftPpm: c.driftPpm,
      clockErrorMs: c.lastErrorMs,
    };
  }

  /**
   * LÅTBYTE (Sonos trackName ändrades, debouncat i index.ts).
   * En HINT, inte en reset: gatewayen kan rapportera 1-2 s sent och ett byte
   * betyder inte alltid nytt tempo. Analysatorns tempo-sökning vidgas i ~5 s.
   */
  notifyTrackChange(artist?: string | null, title?: string | null): void {
    // INLARNING: forra latens facit-rad skrivs innan allt nollas (minst 10 s data).
    if (this._songTitle && this._learnBpm.length >= 10) {
      try { this._learnSaver?.(this._songArtist, this._songTitle, this.learnSummary()); } catch { /* cachen far aldrig falla motorn */ }
    }
    this.learnReset();
    this._metaBpm = 0; this._metaSource = ''; this._metaRatio = 0; this._metaVerdict = ''; this._metaDrives = false;
    // Klockan nollas: ingenting fran forra laten galler. Driften behalls dock —
    // klockfelet tillhor hardvaran, inte laten.
    this._clock.reset();
    this.out.lastColorIdx = -1;
    this._songArtist = artist || ''; this._songTitle = title || '';

    const now = Date.now();
    this.reacqUntil = now + 5000;
    hintAnalyserTrackChange(5000);
    dlog('beat', `Track change → re-acquisition window 5s (guess ${Math.round(getLatestFrame()?.bpm ?? 0)} BPM)`);
  }

  /** KATALOGTEMPO SOM FACIT (09-18) och inlärningen (bara med felsökning, 2026-10-04): statistik per låt, styr inget ljus.
   *  Anropas i band-ramen. Takten är analysatorns klocka (frame.bpm, bpmConfidence, beatPhaseMs), som INPUT läser. */
  tempoFacit(): void {
    const frame = getLatestFrame();
    // Domen falls alltid (lardata i katalogcachen), katalogen driver aldrig rutnatet.
    if (this._metaBpm > 0 && this._metaVerdict === 'vantar') {
      const an = frame?.bpm ?? 0, ac = frame?.bpmConfidence ?? 0;
      if (an > 40 && ac >= 0.6) {
        const r = this._metaBpm / an;
        const cls = [0.5, 1, 2, 2 / 3, 1.5, 4 / 3, 0.75].find((x) => Math.abs(r / x - 1) < 0.05);   // 4/3, 3/4 tillagda 09-19 (rapporten: 2 av 10 latar)
        this._metaRatio = r;
        this._metaVerdict = cls === undefined ? 'avvisat' : ((cls === 0.5 || cls === 1 || cls === 2) ? 'ok' : 'ok-fantom');
        console.log(`[tempo] facit ${this._metaBpm.toFixed(1)} vs analysatorn ${an}: ${this._metaVerdict} (kvot ${r.toFixed(2)})`);
        try { this._metaVerdictSaver?.(this._songArtist, this._songTitle, this._metaVerdict, an, r); } catch { /* cachen far aldrig falla motorn */ }
      }
    }
    if (isDebugEnabled()) this.learnSample(frame);
  }
}
