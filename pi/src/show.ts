/**
 * SHOWEN OCH LÅTMINNET (lotus): låtbytet, låtklockan (Sonos-positionen), låtminnet (uppslag, inspelad show, landmärkeslåset),
 * showens synkmätning mot micen, landmärkesinspelningen och tempofacit/inlärningen (statistik per låt, styr inget ljus).
 * Utbrutet ur piEngine.ts 2026-11-30 utan att ändra något.
 *
 * OUTPUT anropar showens krokar (steg/tvatt) efter golvet; utan lagrad show (useRecording av live) lämnar de ljuset orört.
 * Låtminnets ljus (sektionerna, energikurvan, drops och förväntan) ligger i EFFEKT-blocket (kedjan/effekt.ts, nyLat).
 */
import { writeFileSync, appendFileSync } from 'node:fs';
import { SongClock } from './songClock.js';
import { SongLock } from './songLock.js';
import { renderShow, lastRenderedColors, DEFAULT_SHOW, SHOW_STEP_MS } from './showRenderer.js';
import { getLatestFrame, hintAnalyserTrackChange, getLightRawRms, audioClockMs, onLandmarks as micOnLandmarks, resetLandmarks, startFineEnergy, stopFineEnergy, getRecentKicks } from './alsaMic.js';
import type { Landmark } from './fingerprint.js';
import { dlog, isDebugEnabled } from './debugLog.js';
import type { LotusHeartbeat } from './kedjan/heartbeat.js';
import type { LotusOutput } from './kedjan/output.js';
import type { Installningar } from './installningar.js';

/**
 * Matkedjans egen fordrojning, ms.
 *
 * Mic-RMS:et som jamfors ar en ~130 ms EMA, och till det kommer ALSA-buffert
 * och ljudets gang genom rummet. Signalen vi laser BESKRIVER darfor ljud som
 * lat en stund sedan. Utan den har kompensationen skulle motorn kalibrera bort
 * sin egen matfordrojning och lagga ljuset lika mycket FOR SENT.
 *
 * Konstanten gar inte att mata isar fran synkfelet med den har metoden -- den
 * ar en skattning, och den ar samma for alla latar.
 */
const MIC_PIPELINE_MS = 150;
/**
 * Hur mycket battre toppen maste vara an basta varde UTANFOR sin narhet.
 *
 * Musik upprepar sig. En lat i 136 BPM har en tvataktsfras var 3,5:e sekund, och
 * korskorrelationen kan da hitta en nastan lika bra topp en hel fras fel -- inom
 * sokfonstret pa +/-3 s. En sadan matning ser overtygande ut (hog r) men ar en
 * hel fras bredvid.
 *
 * Misstanken vacktes av att "Mary Lou" matte +570 ms nar alla andra latar lag
 * negativt. Alla inspelningar arver sitt fel fran samma mekanism och borde luta
 * at samma hall.
 *
 * Ar toppen inte tydligt bast kastas matningen hellre an skrivs till fil -- den
 * hamnar i latminnet och anvands vid varje framtida uppspelning.
 */
const SYNC_PEAK_MARGIN = 0.08;
/** Hur nara toppen som raknas som samma topp. */
const SYNC_PEAK_NEAR_MS = 400;
/** Under sa svag korrelation ar toppen brus och matningen kastas. */
const SYNC_MIN_R = 0.40;
/**
 * Sa manga par kravs innan en matning gors (10 Hz -> 40 s).
 *
 * Var 600 (60 s) forst, men da hann matningen sallan lo sut: uppmatt fick
 * latarna bara 373-486 par innan de tog slut, eftersom klockan behover nagra
 * sekunder pa sig och latbytet nollstaller. Den oberoende matningen gav r=0.73
 * pa 373 par, sa 400 racker gott.
 */
const SYNC_MIN_SAMPLES = 400;
/** Vanta pa sa manga par till innan nasta matning. */
const SYNC_RETRY_STEP = 400;
/**
 * Hur manga matningar per uppspelning.
 *
 * En matning pa 40 s ljud raknar fram ett trovardigt varde (r=0.78) men
 * spridningen mellan tva sadana matningar pa SAMMA lat blev ett par hundra ms:
 * "Vad gor du med mig" gav -670 ms en gang och -170 ms nasta. Mer ljud ger
 * stadigare svar, sa matningen gors om medan laten fortsatter och det svar med
 * STARKAST korrelation far galla.
 */
const SYNC_MAX_TRIES = 3;
/** Storsta korrigering vi tror pa. Mer an sa ar nagot annat fel. */
const SYNC_MAX_MS = 3000;

/**
 * Synkprovets logg (en rad per 100 ms: latposition <TAB> ra mic-RMS) ar AVSTANGD SOM STANDARD.
 *
 * Motorn kalibrerar sig sjalv ur minnesbufferten och behover inte filen; den
 * finns bara for att kunna kontrollera kalibreringen utifran med ett fristaende
 * skript.
 *
 * `appendFileSync` ar en BLOCKERANDE skrivning, och den lag i ljudslingan tio
 * ganger i sekunden. Diagnostik far aldrig sta i vagen for uppspelningen --
 * satt LOTUS_SYNC_PROBE=1 nar den behovs.
 */
const SYNC_PROBE_ON = process.env.LOTUS_SYNC_PROBE === '1';

/**
 * Var landmarkena for en pagaende inspelning laggs.
 *
 * Motorn ager bade micen och FFT:n, sa den kan producera landmarkena med EXAKT
 * samma kod som sedan matchar dem. Den symmetrin ar viktigare an den ser ut:
 * en offline-berakning ur WAV-filen hade anvant en annan FFT, andra bandgranser
 * och en annan forstarkning, och da matchar inte hasharna.
 *
 * Filen plockas upp av refinern, som lagger till samma inspelningsoffset som den
 * redan lagger pa slag, delar och drops — sa landmarkena hamnar i SAMMA
 * tidslinje som showen renderas i.
 */
// Motorns systemd-sandlada gor /home/pi SKRIVSKYDDAT: forsta forsoket gav
// "EROFS: read-only file system". Landmarkena laggs darfor i motorns egen
// datakatalog — samma som latminnet, dit den bevisligen far skriva, och dit
// refinern redan har vagen.
const LM_DIR = process.env.LOTUS_LM_DIR || '/var/lib/pi-control-center/apps/lotus-light';
const SYNC_PROBE_FILE = (process.env.PCC_LOG_DIR || '/tmp') + '/syncprobe.tsv';

export class Show {
  /** Synkprov: nar vi senast skrev en rad (throttlas till 10 Hz). */
  private _syncLogAt = 0;
  /** Parade matpunkter for synkkalibreringen: latposition + ra mic-RMS. */
  private _syncPos: number[] = [];
  private _syncRms: number[] = [];
  /** Uppmatt korrigering som laggs pa showuppslaget, ms. */
  private _showOffsetMs = 0;
  private _syncR = 0;
  private _syncDone = false;
  /** Antal par da nasta matningsforsok far goras. */
  private _syncNextAt = SYNC_MIN_SAMPLES;
  /** Antal gjorda matningar och basta korrelation hittills for den har uppspelningen. */
  private _syncTries = 0;
  private _syncBestR = 0;
  private _songArtist = '';
  private _songTitle = '';
  private _songSaveOffset: ((artist: string, title: string, ms: number) => void) | null = null;
  /** KATALOGTEMPO (09-18): publicerat BPM for aktuell lat (Deezer), 0 = inget. Se setMetaTempo + tempoFacit. */
  private _metaBpm = 0; private _metaSource = ''; private _metaRatio = 0; private _metaVerdict = ''; private _metaDrives = false;
  private _metaVerdictSaver: ((artist: string, title: string, verdict: string, analyserBpm: number, ratio: number) => void) | null = null;
  /** INLARNING (09-18): per lat samlas analysatorns bpm/konfidens (1 Hz) och kick-ringens intervall (var 5 s) och
   *  skrivs vid latbyte till katalogcachen bredvid facit-tempot. Sa lar vi analysatorn - vi ersatter den inte. */
  private _learnBpm: number[] = []; private _learnConf: number[] = []; private _learnRing = new Map<number, number>();
  private _learnLastAt = 0; private _learnLastRingAt = 0; private _learnLastKick = 0; private _learnStartAt = 0;
  private _learnSaver: ((artist: string, title: string, summary: Record<string, number>) => void) | null = null;
  /** Pagaende landmarkes-inspelning: bas i ljudklockan, slut, och det som samlats. */
  private _capBaseMs = -1;
  private _capUntilMs = -1;
  private _capLabel = '';
  /** Landmarkeslaset — exakt position i den lagrade tidslinjen. */
  private _lock = new SongLock();
  private _lockResolveAt = 0;
  /** Drev showen ljuset den senaste ticken? Utan detta gar det inte att se. */
  private _showDrove = false;
  private _capHash: number[] = [];
  private _capTime: number[] = [];
  /** Vidgat re-lås-fönster efter låtbyte (getBeatInfo().reacquiring). */
  reacqUntil = 0;

  /**
   * Slår upp en låt i minnet. Sätts av index.ts; utan den beter sig motorn
   * exakt som förr. Minnet är ett TILLÄGG, aldrig ett krav.
   */
  private _songLookup: ((artist: string, title: string) => any | null) | null = null;
  /**
   * DEN FARDIGRENDERADE SHOWEN. Ljusstyrka i procent per SHOW_STEP_MS.
   *
   * Nar den finns SLAR motorn bara upp positionen och laser ett tal. Ingen
   * berakning per ram, alltsa ingenting for micens grindar, PLL-drift eller
   * dubbelraknad uppbyggnad att forstora — de kodvagarna kors inte alls.
   *
   * Renderas vid latstart ur den LAGRADE analysen, inte vid inspelning: analysen
   * ar ravara och dyr, renderingen ar presentation och gratis. Sa kan showens
   * uttryck andras utan att en enda lat behover spelas in pa nytt.
   */
  private _show: Uint8Array | null = null;
  /** Palettindex per showsteg. Samma langd som `_show`. */
  private _showColor: Uint8Array | null = null;

  /** Latklockan: var i laten vi ar, pa millisekunden. Se songClock.ts. */
  private _clock = new SongClock();
  /** Hela minnesposten for laten som spelas — sektioner, drops, slag. */
  private _songEntry: any = null;
  /** Tempot vi VET att låten går i, eller 0 om låten är okänd. */
  private _songBpm = 0;

  /** eff/out: låtminnets ljus och färgindex nollställs vid låtbyte; inst: kalibreringen (useRecording, lead, golv) och TV-läget. */
  constructor(private readonly eff: LotusHeartbeat, private readonly out: LotusOutput, private readonly inst: Installningar) {}

  setSongLookup(fn: ((artist: string, title: string) => { bpm: number } | null) | null): void {
    this._songLookup = fn;
  }

  /**
   * En rainspelning har just borjat. Landmarkena samlas parallellt med ljudet
   * och skrivs till en sidofil nar fonstret stangs.
   */
  notifyCaptureStart(seconds: number, label: string): void {
    const now = audioClockMs();
    this._capBaseMs = now;
    this._capUntilMs = now + Math.max(1, seconds) * 1000;
    this._capLabel = label || '';
    this._capHash = [];
    this._capTime = [];
    startFineEnergy();          // energikurvan i showens egen takt
    dlog('beat', `Landmarken: samlar ${seconds} s for "${label}"`);
  }

  /**
   * Landmarken fran micen. Tva mottagare:
   *   under inspelning  -> samlas till sidofilen (tid RELATIVT inspelningsstart)
   *   alltid            -> matchas mot den spelande latens lagrade landmarken
   */
  private onLandmarks(lms: Landmark[]): void {
    const now = audioClockMs();
    if (this._lock.loaded) {
      for (const lm of lms) this._lock.feed(lm.hash, lm.t);
      // `feed` ar het (en binarsokning per landmarke), `resolve` ar det inte —
      // rakna ihop rosterna en gang i sekunden i stallet for tjugo.
      if (now - this._lockResolveAt >= 1000) { this._lockResolveAt = now; this._lock.resolve(now); }
    }
    if (this._capBaseMs >= 0) {
      if (now > this._capUntilMs) { this.flushCapture(); }
      else {
        for (const lm of lms) {
          if (!lm.store) continue;
          this._capHash.push(lm.hash);
          this._capTime.push(Math.round(lm.t - this._capBaseMs));
        }
      }
    }
  }

  /** Skriv det insamlade och sluta samla. */
  private flushCapture(): void {
    const n = this._capHash.length;
    const label = this._capLabel;
    this._capBaseMs = -1; this._capUntilMs = -1; this._capLabel = '';
    const hash = this._capHash, time = this._capTime;
    this._capHash = []; this._capTime = [];
    const fine = stopFineEnergy();
    if (n < 100 || !label) { dlog('beat', `Landmarken: for fa (${n}) — skippar`); return; }
    // Samma slug-regel som insamlarskriptet ger WAV-filen, sa refinern hittar paret.
    const slug = label.toLowerCase()
      .replace(/[åä]/g, 'a').replace(/ö/g, 'o')
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 58);
    try {
      // Energikurvan foljer med i samma fil: bada kommer ur SAMMA inspelning och
      // maste dela tidslinje, annars beskriver de olika ogonblick.
      writeFileSync(`${LM_DIR}/${slug}.lm.json`, JSON.stringify({
        label, hash, time,
        energy: fine ? fine.energy : undefined,
        energyStepMs: fine ? fine.stepMs : undefined,
      }));
      dlog('beat', `Landmarken: ${n} skrivna till ${slug}.lm.json`);
    } catch (e: any) { console.warn('[landmarks] kunde inte skriva:', e?.message ?? e); }
  }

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
  /** Dar en uppmatt synkkorrigering ska sparas. */
  setSongOffsetSaver(fn: ((artist: string, title: string, ms: number) => void) | null): void {
    this._songSaveOffset = fn;
  }

  /** Koppla in landmarkesvagen. Utan detta anrop kostar den ingenting alls. */
  enableLandmarks(on: boolean): void {
    micOnLandmarks(on ? (lms: Landmark[]) => this.onLandmarks(lms) : null);
  }

  /** Vad minnet gav för den låt som spelas nu — för status/UI. */
  get songBpm(): number { return this._songBpm; }

  /**
   * Sonos rapporterade position. Matas sa ofta det gar — klockan anvander bara
   * FORANDRINGAR (flankarna), for vardet sjalvt ar kvantiserat till hela
   * sekunder och darmed ±500 ms. Flanken daremot ar skarp.
   */
  onSonosPosition(posMs: number | null): void {
    this._clock.onPosition(posMs, Date.now());
  }

  /**
   * MAT DET EGNA SYNKFELET och rakna ut korrigeringen.
   *
   * `clockErrorMs` duger inte till detta: den mater forutsagd mot rapporterad
   * position vid varje flank, alltsa klockans KONSEKVENS med sig sjalv. Ligger
   * bade forutsagelsen och referensen en sekund fel blir det mattet noll.
   *
   * Har jamfors i stallet den LAGRADE energikurvan mot vad micen FAKTISKT hor.
   * Toppen i korskorrelationen ar den verkliga forskjutningen. Grov svepning
   * forst, sedan fin kring toppen -- 72 utvarderingar i stallet for 301.
   */
  private _calibrateSync(): void {
    // Matningen gors om nar mer ljud hunnit passera — bade for att ett tyst
    // parti i borjan inte ska doma ut hela laten, och for att mer ljud ger ett
    // stadigare svar. Se SYNC_MAX_TRIES.
    this._syncNextAt = this._syncPos.length + SYNC_RETRY_STEP;
    if (++this._syncTries >= SYNC_MAX_TRIES) this._syncDone = true;
    const ent: any = this._songEntry;
    const e: number[] | undefined = ent?.energy;
    if (!e || e.length < 50) return;
    const rec: number = ent.recordedFromMs || 0;
    const pos = this._syncPos, rms = this._syncRms;

    let mn = Infinity, mx = -Infinity;
    for (const v of rms) { if (v < mn) mn = v; if (v > mx) mx = v; }
    if (!(mx - mn > 1e-9)) return;
    const span = mx - mn;

    const corrAt = (lag: number): number => {
      let n = 0, sx = 0, sy = 0, sxx = 0, syy = 0, sxy = 0;
      for (let i = 0; i < pos.length; i++) {
        const k = Math.floor((pos[i] + lag - rec) / 100);
        if (k < 0 || k >= e.length) continue;
        const x = e[k] / 255, y = (rms[i] - mn) / span;
        n++; sx += x; sy += y; sxx += x * x; syy += y * y; sxy += x * y;
      }
      if (n < 200) return -2;
      const cx = sxx - sx * sx / n, cy = syy - sy * sy / n;
      if (cx <= 0 || cy <= 0) return -2;
      return (sxy - sx * sy / n) / Math.sqrt(cx * cy);
    };

    // Grov svepning, sedan fin kring toppen — 72 utvarderingar i stallet for 301.
    const coarse: Array<[number, number]> = [];
    let bestLag = 0, bestR = -2;
    for (let lag = -SYNC_MAX_MS; lag <= SYNC_MAX_MS; lag += 100) {
      const r = corrAt(lag);
      coarse.push([lag, r]);
      if (r > bestR) { bestR = r; bestLag = lag; }
    }
    for (let lag = bestLag - 100; lag <= bestLag + 100; lag += 20) {
      const r = corrAt(lag); if (r > bestR) { bestR = r; bestLag = lag; }
    }
    this._syncR = bestR;
    // Bara ett BATTRE svar an det vi redan har far ersatta det.
    if (bestR <= this._syncBestR) {
      dlog('beat', `Synkmatning kastad: r=${bestR.toFixed(2)} inte battre an ${this._syncBestR.toFixed(2)}`);
      return;
    }
    if (bestR < SYNC_MIN_R) {
      dlog('beat', `Synkmatning kastad: r=${bestR.toFixed(2)} for svag — forsoker igen`);
      return;
    }
    // Ar toppen entydig? Se SYNC_PEAK_MARGIN.
    let rival = -2;
    for (const [lag, r] of coarse) {
      if (Math.abs(lag - bestLag) <= SYNC_PEAK_NEAR_MS) continue;
      if (r > rival) rival = r;
    }
    if (bestR - rival < SYNC_PEAK_MARGIN) {
      dlog('beat', `Synkmatning kastad: toppen otydlig (${bestR.toFixed(2)} mot ${rival.toFixed(2)}) — forsoker igen`);
      return;
    }
    this._syncBestR = bestR;
    // Matpunkterna ar tagna mot RA klockposition, sa svaret ar den ABSOLUTA
    // korrigeringen -- oberoende av vad som redan lag pastalld.
    let want = bestLag + MIC_PIPELINE_MS;
    if (want > SYNC_MAX_MS) want = SYNC_MAX_MS;
    if (want < -SYNC_MAX_MS) want = -SYNC_MAX_MS;
    this._showOffsetMs = want;
    dlog('beat', `Synk kalibrerad: ${want > 0 ? '+' : ''}${want} ms (r=${bestR.toFixed(2)})`);
    try { this._songSaveOffset?.(this._songArtist, this._songTitle, want); } catch { /* minnet far aldrig falla motorn */ }
  }

  /** Latklockans tillstand — for status/UI och for sektionsuppslag. */
  songClockState() { return this._clock.state(Date.now()); }

  /** Var i laten vi ar just nu, ms. null = klockan vet inte an. */
  get songPositionMs(): number | null { return this._clock.state(Date.now()).positionMs; }

  /** Vilken sektion vi ar i just nu, eller '' om okand. For status/UI. */
  get songSection(): string {
    const parts = this._songEntry?.parts;
    if (!parts || !parts.length) return '';
    const pos = this._clock.state(Date.now()).positionMs;
    if (pos == null) return '';
    for (let i = parts.length - 1; i >= 0; i--) if (pos >= parts[i].t) return parts[i].label;
    return '';
  }

  /** Diagnostik for UI: hela minnes-/klocktillstandet i ett svep. */
  get memoryStatus() {
    const c = this._clock.state(Date.now());
    const _lkSt = this._lock.state(audioClockMs());
    return {
      bpm: this._songBpm,
      positionMs: c.positionMs == null ? null : Math.round(c.positionMs),
      /** Uppmatt synkkorrigering och hur stark matningen var. */
      syncOffsetMs: Math.round(this._showOffsetMs),
      syncR: Math.round(this._syncR * 100) / 100,
      /** Landmarkeslaset: roster, hur tydlig toppen ar, och om det haller. */
      /** Finns en renderad show, och drev den ljuset? Utan detta gick det inte
       *  att skilja "kor pa minne" (bara tempot) fran "kor showen". */
      showSteps: this._show ? this._show.length : 0,
      showDrove: this._showDrove,
      /** Senaste 64 slagens rå kickAtMs, kronologiskt. */
      kicks: getRecentKicks(),
      lockVotes: _lkSt.votes,
      lockMargin: _lkSt.margin,
      locked: _lkSt.showMs != null,
      clockEdges: c.edges,
      clockDriftPpm: c.driftPpm,
      clockErrorMs: c.lastErrorMs,
      section: this.songSection,
      sectionScale: Math.round(this.eff.secScale * 100) / 100,
      dropsTotal: this._songEntry?.drops?.length ?? 0,
      dropsFired: this.eff.dropIdx,
      dropBoost: Math.round(this.eff.dropBoost * 100) / 100,
    };
  }

  /**
   * LÅTBYTE (Sonos trackName ändrades, debouncat i index.ts).
   * En HINT, inte en reset: gatewayen kan rapportera 1-2 s sent och ett byte
   * betyder inte alltid nytt tempo. Analysatorns tempo-sökning vidgas i ~5 s.
   */
  notifyTrackChange(artist?: string | null, title?: string | null): void {
    // Synkprovet galler EN lat. Nollstall, annars korskorreleras nasta lat mot
    // slutet av den forra och svaret blir brus.
    if (SYNC_PROBE_ON) {
      try {
      writeFileSync(SYNC_PROBE_FILE, '# ' + (artist || '?') + ' - ' + (title || '?') + '\n');
      } catch { /* diagnostik far aldrig stora uppspelningen */ }
    }
    // KÄNT TEMPO SLÅR GISSAT. Realtidsanalysen är kausal och måste prediktera
    // nästa slag; en analys i efterhand har sett hela låten. UPPMÄTT mot
    // Spotify-oberoende facit: LINEDANCE 145 (motorn 96, minnet 146),
    // I'm In a Hurry 129 (motorn 86, minnet 129).
    // OCH minnet har ingen vikning: "Snart tystnar musiken" går i 76 BPM, vilket
    // motorn MÅSTE rapportera som 152 eftersom fönstret är [80,160). Lampan kan
    // därmed äntligen pulsa i låtens eget tempo i stället för dubbelt.
    // INLARNING: forra latens facit-rad skrivs innan allt nollas (minst 10 s data).
    if (this._songTitle && this._learnBpm.length >= 10) {
      try { this._learnSaver?.(this._songArtist, this._songTitle, this.learnSummary()); } catch { /* cachen far aldrig falla motorn */ }
    }
    this.learnReset();
    this._songBpm = 0;
    this._songEntry = null;
    this._metaBpm = 0; this._metaSource = ''; this._metaRatio = 0; this._metaVerdict = ''; this._metaDrives = false;
    // Klockan nollas: ingenting fran forra laten galler. Driften behalls dock —
    // klockfelet tillhor hardvaran, inte laten.
    this._clock.reset();
    this.eff.nyLat(null);
    this._show = null; this._showColor = null; this.out.lastColorIdx = -1;
    this._syncPos = []; this._syncRms = []; this._syncDone = false; this._syncR = 0;
    this._syncNextAt = SYNC_MIN_SAMPLES; this._syncTries = 0; this._syncBestR = 0;
    this._lock.clear(); this._lockResolveAt = 0;
    resetLandmarks();                       // inga par over latgransen
    this._showOffsetMs = 0;
    this._songArtist = artist || ''; this._songTitle = title || '';
    const cal = this.inst.cal;
    // Latminnet bara med useRecording (av med avsikt): ett latbyte ar bara 'namnet andrades', vilken lat spelar ingen roll (2026-10-04).
    if (this._songLookup && artist && title && cal.useRecording !== false) {
      try {
        const hit = this._songLookup(artist, title);
        if (hit && hit.bpm > 0) {
          this._songBpm = hit.bpm;
          this._songEntry = hit;
          // Redan uppmatt for den har laten? Da ar den ratt fran forsta sekunden.
          if (typeof hit.syncOffsetMs === 'number') this._showOffsetMs = hit.syncOffsetMs;
          // Landmarken, om laten har nagra. De ar bade skarpare an energikurvan och
          // oberoende av Sonos-positionen — se songLock.ts.
          this._lock.load(hit.lmHash, hit.lmTime,
                          (hit.recordedFromMs || 0) + (hit.analysedSeconds || 0) * 1000);
          // Låtminnets ljus (sektionerna normerade mot låtens egen topp, energikurvans 95-percentil) -> effekten.
          this.eff.nyLat(hit);
          // Rendera hela showen en gang. Kraver slag ELLER energikurva — utan
          // nagot av dem finns inget att gestalta och realtidsvagen far ta over.
          this._show = null; this._showColor = null;
          try {
            if ((hit.beats && hit.beats.length > 4) || (hit.energy && hit.energy.length > 20)) {
              this._show = renderShow({
                bpm: hit.bpm, beats: hit.beats, beatPositions: hit.beatPositions,
                downbeats: hit.downbeats, parts: hit.parts, drops: hit.drops,
                energy: hit.energy, analysedSeconds: hit.analysedSeconds,
                recordedFromMs: hit.recordedFromMs,
              }, { ...DEFAULT_SHOW, floorPct: cal.brightnessFloor ?? 18,
                    beatDepth: cal.beatDepth ?? 0.62 });
              this._showColor = lastRenderedColors();
              dlog('beat', `Show renderad: ${this._show.length} steg (${Math.round(this._show.length * SHOW_STEP_MS / 1000)} s)`);
            }
          } catch { this._show = null; }
          dlog('beat', `Låtminne: ${artist} – ${title} = ${hit.bpm} BPM (känt)`);
        }
      } catch { /* minnet får aldrig fälla motorn */ }
    }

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

  /** SHOWEN (krok i OUTPUT efter golvet): en färdigrenderad show ersätter pct när den finns och klockan vet var vi är.
   *  Allt i realtidsvägen har då räknats och kastas med flit - realtidsvägen är reserv när låten är okänd eller klockan tappar. */
  steg(pct: number): number {
    const cal = this.inst.cal;
    if (this._show && cal.useRecording !== false) {
      // VAR I SHOWEN ÄR VI? Låset (landmarken mot det micen hör) går före; klockan (Sonos-position + uppmätt korrigering) är reserv.
      const _lk = this._lock.state(audioClockMs());
      let _sp: number | null = _lk.showMs;
      if (_sp == null) {
        const _cp0 = this._clock.state(Date.now()).positionMs;
        _sp = _cp0 == null ? null : _cp0 + this._showOffsetMs;
      }
      if (_sp != null && _sp >= 0) {
        // TRE termer: _sp (var klockan tror vi är), _showOffsetMs (uppmätt fel i tidslinjen), beatLeadMs (hur sent ljuset kommer:
        // remsans stigtid + utsignalslatens - lampan lyser lika sent oavsett om värdet räknades nyss eller för en timme sedan).
        const _lead = cal.beatLeadMs ?? 0;
        const _k = Math.round((_sp + _lead) / SHOW_STEP_MS);
        if (_k >= 0 && _k < this._show.length) { pct = this._show[_k]; this._showDrove = true; }
        else this._showDrove = false;
        // SYNKPROV (10 Hz): klockans position parad med vad micen hör, så korskorrelationen mäter showens tidsförskjutning.
        const _now = Date.now();
        if (_now - this._syncLogAt >= 100) {
          this._syncLogAt = _now;
          // Mätpunkterna mot RÅ klockposition, utan korrigeringen; sluta samla när mätningarna är gjorda.
          if (!this._syncDone) {
            this._syncPos.push(_sp);
            this._syncRms.push(getLightRawRms());
            if (this._syncPos.length >= this._syncNextAt) this._calibrateSync();
          }
          if (SYNC_PROBE_ON) {
            try {
            appendFileSync(SYNC_PROBE_FILE, Math.round(_sp) + '\t' + getLightRawRms().toFixed(6) + '\n');
            } catch { /* diagnostik far aldrig stora uppspelningen */ }
          }
        }
      }
    }
    return pct;
  }

  /** SHOWENS FÄRG (krok i OUTPUT): hur mycket färgen dras MOT VITT (0..1), -1 = ingen show. Samma tre termer som ljuset. */
  tvatt(): number {
    let _wash = -1;
    if (this._showColor) {
      const _lc = this._lock.state(audioClockMs());
      let _cp: number | null = _lc.showMs;
      if (_cp == null) {
        const _p0 = this._clock.state(Date.now()).positionMs;
        _cp = _p0 == null ? null : _p0 + this._showOffsetMs;
      }
      if (_cp != null && _cp >= 0) {
        const _ck = Math.round((_cp + (this.inst.cal.beatLeadMs ?? 0)) / SHOW_STEP_MS);
        if (_ck >= 0 && _ck < this._showColor.length) _wash = this._showColor[_ck] / 255;
      }
    }
    return _wash;
  }
}
