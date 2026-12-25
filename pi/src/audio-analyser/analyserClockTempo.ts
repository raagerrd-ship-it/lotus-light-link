/** KLOCKAN, DEL 1: TEMPOT. Tempogrammet över 80-160 bpm, vittnena som väljer mellan syskontempon, och anslagen som alla delar läser.
 *  Varför talen är som de är: docs/analysator/analyserClockTempo.md */
import type { Frame } from "./analyser.js";
import { stabilise } from "./analyserFack.js";

export const ONSET_BINS = 48, ONSET_RING = 1024;   // fack per slag i en vikning, platser i ringen (två hopp per plats)
export const PH_B = 6, RISE_HOPS = 6;   // band i ringen, och hur många hopp en stigning mäts över

// TEMPOGRAMMET
const TG_K = 139, TG_STEP = Math.pow(2, 1 / TG_K);   // en oktav i 139 steg från 80 bpm
const TG_PER_HOP = 1;   // steg som räknas per hopp
const TG_WIN_MS = 5000, TG_FULL_N = 900, TG_A = 0.21;   // långsamma minnet: fönster, fullt fönster (värden), insteg per varv
const TG_FWIN_MS = 3500, TG_FFULL_N = 630, TG_FA = 0.4;   // snabba minnet
const TG_LA = 0.04, TG_SONG_A = 1 / 160;   // låtens minne: insteg per varv, och när låtgränsen är säker
const TG_MIN_N = 300, TG_HALF = ONSET_BINS >> 1;
const TG_HOLD = 1.35;   // så mycket starkare ska en utmanare vara
const TG_SW_STEPS = 6, TG_SW_N = 2;   // tempobyte: så många steg bort, så många varv i rad
const TG_SIB = [Math.round(Math.log2(4 / 3) * 139), Math.round(Math.log2(3 / 2) * 139)];   // syskonen 4:3 och 3:2 i rutnätets steg
const TG_SNAP = 0.03;   // andel som räknas som samma tempo
// HÅLLNINGEN efter säker låsning
const TG_NOISE = 0.6, TG_NB = 2, TG_SW_P = 1, TG_SW_G = 2, TG_HL_A = 0.5, TG_LOCK_N = 8, TG_KNOWN = 0.5;
const TG_Q_SIM = 0.5, TG_Q_LEAD = 1;   // vad en utmanare måste visa: upprepat mönster, eller ett helt golvs ledning
const TG_BRK_DB = 24, TG_BRK_MAX_MS = 30000;   // break: basen så långt under låten håller tempot, högst så länge
// OKTAVKANTEN vid 80/160 bpm
const TG_EDGE = 1.03, TG_OCT_UP = 0.85, TG_OCT_DN = 0.4, TG_OCT_A = 0.1, TG_OCT_LO = 79.6, TG_OCT_LO_N = 8;
// TOPPRÖSTEN: syskontempot med spetsigast vikning, i början av låten
const HV_R = [4 / 3, 3 / 4, 3 / 2, 2 / 3, 5 / 4, 4 / 5], HV_K = 1.25, HV_N = 5, HV_AGE = 30;
// SJÄLVLIKHETEN: upprepar sig mönstret 2 och 4 slag bort?
const PW_RING = 4096, PW_WIN_MS = 10000, PW_MIN = 0.5, PW_Q = [4 / 3, 3 / 4, 3 / 2, 2 / 3];

/** ANSLAGEN: basens och diskantens stigning och sex bands stigning, vartannat hopp, de senaste sekunderna.
 *  Tempot och fasen läser härifrån. */
export class OnsetRing {
  constructor() { stabilise(this); }
  // tid, bas (dB), diskant
  readonly time = new Float64Array(ONSET_RING);
  readonly bass = new Float32Array(ONSET_RING);   // basens stigning, dB
  readonly high = new Float32Array(ONSET_RING);   // diskantens anslag
  readonly bands = new Float32Array(ONSET_RING * PH_B);   // bandens stigning
  pos = 0;   // nästa plats
  count = 0;   // antal fyllda

  // hoppet före, platsen tar det starkaste av två
  private halfDone = false;
  private bassPrevious = 0;
  private highPrevious = 0;
  private readonly bandHistory = new Float64Array(RISE_HOPS * PH_B);
  private readonly bandPrevious = new Float64Array(PH_B);
  private readonly bassDbHistory = new Float64Array(RISE_HOPS);
  private historyPos = 0;

  /** Senast skrivna plats. */
  get last(): number { return this.pos === 0 ? ONSET_RING - 1 : this.pos - 1; }

  /** Ett hopp in. Sant när en ny plats är skriven (vartannat hopp, det starkaste av de två). */
  push(frame: Frame, now: number): boolean {
    const spec = frame.specAbs;
    const db = 20 * Math.log10((spec?.sub ?? 0) + (spec?.kick ?? 0) + 1e-7);
    const history = this.bandHistory;
    const previous = this.bandPrevious;
    const historyAt = this.historyPos * PH_B;
    const ringAt = this.pos * PH_B;
    const bands = this.bands;
    for (let k = 0; k < PH_B; k++) {
      const level = k === 0 ? spec?.sub ?? 0
        : k === 1 ? spec?.kick ?? 0
        : k === 2 ? spec?.bass ?? 0
        : k === 3 ? spec?.lowMid ?? 0
        : k === 4 ? spec?.mid ?? 0
        : (spec?.highMid ?? 0) + (spec?.treble ?? 0);
      const diff = level - history[historyAt + k];
      const rise = diff > 0 ? diff : 0;
      history[historyAt + k] = level;
      if (this.halfDone) bands[ringAt + k] = rise > previous[k] ? rise : previous[k];
      previous[k] = rise;
    }
    const dbBefore = this.bassDbHistory[this.historyPos];
    this.bassDbHistory[this.historyPos] = db;
    this.historyPos = (this.historyPos + 1) % RISE_HOPS;
    const bassRise = dbBefore !== 0 && db > dbBefore ? db - dbBefore : 0;
    const high = (frame.onset?.highMid ?? 0) + (frame.onset?.treble ?? 0);
    const slotDone = this.halfDone;
    if (slotDone) {
      this.time[this.pos] = now;
      this.bass[this.pos] = bassRise > this.bassPrevious ? bassRise : this.bassPrevious;
      this.high[this.pos] = high > this.highPrevious ? high : this.highPrevious;
      this.pos = (this.pos + 1) % ONSET_RING;
      if (this.count < ONSET_RING) this.count++;
    }
    this.bassPrevious = bassRise;
    this.highPrevious = high;
    this.halfDone = !this.halfDone;
    return slotDone;
  }
}

/** TEMPOT: tempoBpm är svaret, clarity hur tydligt det är. */
export class TempoSearch {
  constructor(private readonly ring: OnsetRing) { stabilise(this); }
  // SVARET
  tempoBpm = 0;   // 0 = inget än
  clarity = 1;   // 0..1: hur långt under vinnaren näst bästa tempot ligger

  // RÄKNARE och mått för bänken
  tempoSwitches = 0;
  voteSwitches = 0;
  simVetos = 0;
  simFixes = 0;
  octaveRatio = 0;   // halvslagets andel av toppen, utjämnad

  // LÄGET
  boundarySure = false;   // låtgränsen är säker (Sonos)
  firstPick = true;   // låten har ännu inte låst en gång

  // VIKNINGEN: arbetsytor och senaste utfall
  private readonly foldBass = new Float64Array(ONSET_BINS);   // summa per fack
  private readonly foldCount = new Float64Array(ONSET_BINS);   // antal per fack
  private readonly foldHigh = new Float64Array(ONSET_BINS);   // summa per fack
  private lapStep = 0;   // steget som räknas nu; ett varv = alla steg
  private foldSize = 0;   // värden i fönstret
  private foldHalfRatio = 0;   // halvslagets andel av toppen

  // MINNENA: poäng per steg, -1 = tomt
  private readonly memSlow = new Float64Array(TG_K).fill(-1);
  private readonly memFast = new Float64Array(TG_K).fill(-1);
  private readonly memSong = new Float64Array(TG_K).fill(-1);   // hela låten
  private songLaps = 0;   // varv i låtens minne
  private switchLaps = 0;   // varv i rad som snabba minnet vill byta

  // HÅLLNINGEN: det säkert låsta tempot
  private readonly lapScore = new Float64Array(TG_K);   // varvets poäng
  private readonly lapNearTop = new Float64Array(TG_K);   // högsta logpoängen bland grannarna
  private readonly lapLogScore = new Float64Array(TG_K);   // logpoängen, sorteras till varvets median
  private readonly holdEvidence = new Float64Array(TG_K);   // bevissumman per steg, 0 = ledaren
  private holdStep = -1;   // hållet steg, -1 = inget
  private holdLead = 0;   // hur långt över bruset det hållna brukar ligga
  private lockLaps = 0;   // varv i rad mot en låsning
  private lockStep = -1;   // steget som är på väg att låsas

  // BREAKET
  private breakAt = -1e12;   // när basen senast var borta
  private breakArmed = false;   // tempot får hållas genom nästa break
  private breakFrom = 0;   // hållet sedan, 0 = inte hållet

  // TOPPRÖSTEN
  private voteRun = 0;   // varv i rad för samma byte
  private voteAge = 0;   // varv sedan låten började
  private voteGiven = false;   // senaste rösten gick igenom
  private voteKept = 0;   // tempot rösten försvarar efteråt
  private voteEver = false;   // rösten har bytt tempo i låten
  private voteFrom = 0;   // bytet den räknar på: från
  private voteFor = 0;   // och till

  // OKTAVKANTEN
  private octaveLaps = 0;   // varv vid kanten
  private octaveHigh = false;   // kanten läses som det höga tempot
  private octaveLowLaps = 0;   // varv i rad strax under 80

  // SJÄLVLIKHETEN: en egen, längre ring
  private readonly simBass = new Float32Array(PW_RING);
  private readonly simHigh = new Float32Array(PW_RING);
  private readonly simTime = new Float64Array(PW_RING);
  private simPos = 0;   // nästa plats
  private simCount = 0;   // antal fyllda
  private simWindow = 0;   // värden som jämförs
  private simHopMs = 0;   // tid mellan två värden
  private simCandidate = 0;   // rättningen som räknas
  private simRun = 0;   // varv i rad för den
  private simMutedTo = 0;   // ingen dom före den här tiden

  /** Ringens nya plats in i självlikheten. */
  witness(now: number): void {
    const ring = this.ring;
    const last = ring.last;
    this.simTime[this.simPos] = now;
    this.simBass[this.simPos] = ring.bass[last];
    this.simHigh[this.simPos] = ring.high[last];
    this.simPos = (this.simPos + 1) & (PW_RING - 1);
    if (this.simCount < PW_RING) this.simCount++;
  }

  /** Läget före hoppets sökning: är låtgränsen säker, och ligger basen i ett break. */
  situation(sure: boolean, bodyUnderDb: number, now: number): void {
    this.boundarySure = sure;
    if (bodyUnderDb >= TG_BRK_DB) this.breakAt = now;
  }

  /** Breaket är slut: basen har varit tillbaka ett helt fönster. */
  breakOver(now: number): boolean { return now - this.breakAt >= TG_WIN_MS; }

  /** Anslagen vikta på ett tempo: hur spetsig toppen är, bas gånger diskant. */
  private foldScore(bpm: number, now: number, windowMs = TG_WIN_MS): number {
    const bassSum = this.foldBass;
    const binCount = this.foldCount;
    const highSum = this.foldHigh;
    const { time, bass, high, count, pos } = this.ring;
    bassSum.fill(0);
    binCount.fill(0);
    highSum.fill(0);
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (now - time[(pos - 1 - mid + 2 * ONSET_RING) % ONSET_RING] > windowMs) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    const n = lo;
    if (n < TG_MIN_N) {
      this.foldSize = n;
      return 0;
    }
    const start = (pos - n + 2 * ONSET_RING) % ONSET_RING;
    let slot = start;
    const hopMs = (time[(pos + ONSET_RING - 1) % ONSET_RING] - time[start]) / (n - 1);
    const binStep = (hopMs * bpm / 60000) * ONSET_BINS;
    let bassTotal = 0;
    let highTotal = 0;
    let binPos = 0;
    for (let i = 0; i < n; i++) {
      const bin = binPos | 0;
      const v = bass[slot];
      const h = high[slot];
      bassSum[bin] += v;
      highSum[bin] += h;
      binCount[bin]++;
      bassTotal += v;
      highTotal += h;
      binPos += binStep;
      if (binPos >= ONSET_BINS) binPos -= ONSET_BINS;
      slot = slot === ONSET_RING - 1 ? 0 : slot + 1;
    }
    this.foldSize = n;
    if (bassTotal <= 0 || highTotal <= 0) return 0;
    let bassTop = 0;
    let bassBin = 0;
    let highTop = 0;
    let highBin = 0;
    for (let bin = 0; bin < ONSET_BINS; bin++) {
      if (!binCount[bin]) continue;
      const v = bassSum[bin] / binCount[bin];
      const h = highSum[bin] / binCount[bin];
      if (v > bassTop) {
        bassTop = v;
        bassBin = bin;
      }
      if (h > highTop) {
        highTop = h;
        highBin = bin;
      }
    }
    const bassHalf = (bassBin + TG_HALF) % ONSET_BINS;
    const highHalf = (highBin + TG_HALF) % ONSET_BINS;
    this.foldHalfRatio = bassTop > 0 && binCount[bassHalf] ? bassSum[bassHalf] / binCount[bassHalf] / bassTop : 0;
    const bassPeak = (bassTop + (binCount[bassHalf] ? bassSum[bassHalf] / binCount[bassHalf] : 0)) / 2 / (bassTotal / n);
    const highPeak = (highTop + (binCount[highHalf] ? highSum[highHalf] / binCount[highHalf] : 0)) / 2 / (highTotal / n);
    return bassPeak * highPeak;
  }

  /** Hoppets sökning: ett steg i tempogrammet, och efter varje helt varv valet av tempo. */
  searchStep(now: number): void {
    const slow = this.memSlow;
    for (let r = 0; r < TG_PER_HOP; r++) {
      // MINNENA: ett steg per hopp i kort, långt och låtens minne
      const step = this.lapStep;
      const stepBpm = 80 * Math.pow(TG_STEP, step);
      const fast = this.memFast;
      const fastScore = this.foldScore(stepBpm, now, TG_FWIN_MS);
      this.lapScore[step] = fastScore;
      if (fastScore > 0) fast[step] = fast[step] < 0 || this.foldSize < TG_FFULL_N ? fastScore : fast[step] + TG_FA * (fastScore - fast[step]);
      const slowScore = this.foldScore(stepBpm, now);
      if (slowScore > 0) slow[step] = slow[step] < 0 || this.foldSize < TG_FULL_N ? slowScore : slow[step] + TG_A * (slowScore - slow[step]);
      if (slowScore > 0) {
        const song = this.memSong;
        song[step] = song[step] < 0 ? slowScore : song[step] + (
          this.songLaps * TG_LA < 1 ? 1 / (this.songLaps + 1)
            : this.boundarySure ? Math.max(1 / (this.songLaps + 1), TG_SONG_A)
            : TG_LA
        ) * (slowScore - song[step]);
        if (step === TG_K - 1) this.songLaps++;
      }
      if (++this.lapStep < TG_K) continue;
      this.lapStep = 0;
      // VARVET ÄR KLART. BREAK-PAUS: i ett break står tempot stilla en stund
      if (now - this.breakAt >= TG_WIN_MS) {
        this.breakArmed = true;
        this.breakFrom = 0;
      } else if (this.breakArmed && this.tempoBpm > 0) {
        if (this.breakFrom === 0) this.breakFrom = now;
        if (now - this.breakFrom < TG_BRK_MAX_MS) return;
        this.breakArmed = false;
      }
      // VARVETS BEVIS: logaritmen, toppen i grannskapet och brusnivån
      const score = this.lapScore;
      const nearTop = this.lapNearTop;
      const logScore = this.lapLogScore;
      const evidence = this.holdEvidence;
      let hasScore = false;
      let noise = 0;
      for (let i = 0; i < TG_K; i++) {
        logScore[i] = score[i] > 0 ? Math.log(score[i]) : 0;
        if (score[i] > 0) hasScore = true;
      }
      if (hasScore) {
        for (let i = 0; i < TG_K; i++) {
          let v = logScore[i];
          for (let d = 1; d <= TG_NB; d++) {
            const a = logScore[(i + d) % TG_K];
            const b = logScore[(i + TG_K - d) % TG_K];
            if (a > v) v = a;
            if (b > v) v = b;
          }
          nearTop[i] = v;
        }
        logScore.sort();
        noise = logScore[TG_K >> 1] + TG_NOISE;
      }
      // LÅTENS MINNE RÄCKER: hållningen släpps, minnet väljer
      const songKnown = this.boundarySure && this.songLaps * TG_LA >= 1;
      if (songKnown) {
        this.holdStep = -1;
        this.lockLaps = 0;
        this.lockStep = -1;
        this.switchLaps = 0;
        this.firstPick = false;
      }
      // HÅLLNING: bevisen för och emot det hållna steget, varv för varv
      if (this.holdStep >= 0 && hasScore) {
        const heldStep = this.holdStep;
        const lead = Math.max(0, nearTop[heldStep] - noise);
        let bestStep = heldStep;
        let bestEvidence = 0;
        this.holdLead += TG_HL_A * (lead - this.holdLead);
        evidence[heldStep] += lead;
        bestEvidence = evidence[heldStep];
        const evidenceFloor = -(TG_SW_P + TG_SW_G * this.holdLead);
        for (let i = 0; i < TG_K; i++) {
          if (i === heldStep) continue;
          const d = Math.max(evidence[i], evidenceFloor) + nearTop[i] - noise;
          evidence[i] = d;
          if (d > bestEvidence) {
            bestEvidence = d;
            bestStep = i;
          }
        }
        for (let i = 0; i < TG_K; i++) evidence[i] -= bestEvidence;
        const rawDist = Math.abs(bestStep - heldStep);
        if (Math.min(rawDist, TG_K - rawDist) > 2 && (-evidence[heldStep] >= TG_Q_LEAD || this.simRepeats(bestStep, now))) {
          for (let i = 0; i < TG_K; i++) {
            if (score[i] > 0) {
              slow[i] = score[i];
              fast[i] = score[i];
            }
          }
          this.holdStep = -1;
          this.lockLaps = 0;
          this.lockStep = -1;
          this.switchLaps = 0;
          this.tempoSwitches++;
        } else if (Math.min(rawDist, TG_K - rawDist) <= 2) {
          this.holdStep = bestStep;
        }
      }
      // HÅLLNING: det korta minnet pekar länge på ett annat tempo
      if (this.holdStep >= 0) {
        const heldStep = this.holdStep;
        const song = this.memSong;
        let fastStep = -1;
        let fastTop = 0;
        for (let i = 0; i < TG_K; i++) {
          if (fast[i] > fastTop) {
            fastTop = fast[i];
            fastStep = i;
          }
        }
        const rawDist = fastStep < 0 ? 0 : Math.abs(fastStep - heldStep);
        const dist = Math.min(rawDist, TG_K - rawDist);
        const heldTop = Math.max(fast[heldStep], fast[(heldStep + 1) % TG_K], fast[(heldStep + TG_K - 1) % TG_K]);
        if (fastStep >= 0 && dist > TG_SW_STEPS && fastTop >= heldTop * TG_HOLD) {
          if (++this.switchLaps >= TG_SW_N) {
            let songAtFast = 0;
            let songAtHeld = 0;
            for (let d = -2; d <= 2; d++) {
              const a = song[(fastStep + d + TG_K) % TG_K];
              const b = song[(heldStep + d + TG_K) % TG_K];
              if (a > songAtFast) songAtFast = a;
              if (b > songAtHeld) songAtHeld = b;
            }
            if (songAtFast < TG_KNOWN * songAtHeld && this.simRepeats(fastStep, now)) {
              slow.set(fast);
              this.tempoSwitches++;
              this.holdStep = -1;
              this.lockLaps = 0;
              this.lockStep = -1;
            }
            this.switchLaps = 0;
          }
        } else {
          this.switchLaps = 0;
        }
      }
      // UTAN HÅLLNING: långa minnet tar över det korta när det pekat länge på annat
      const isHeld = this.holdStep >= 0;
      const memory = songKnown ? this.memSong : slow;
      if (isHeld || songKnown) {
        /* minnena rörs inte */
      } else if (this.foldSize < TG_FULL_N) {
        slow.set(fast);
      } else if (this.tempoBpm > 0) {
        let fastStep = -1;
        let fastTop = 0;
        for (let i = 0; i < TG_K; i++) {
          if (fast[i] > fastTop) {
            fastTop = fast[i];
            fastStep = i;
          }
        }
        const currentStep = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
        const rawDist = fastStep < 0 ? 0 : ((fastStep - currentStep) % TG_K + TG_K) % TG_K;
        const dist = Math.min(rawDist, TG_K - rawDist);
        const heldTop = Math.max(fast[currentStep], fast[(currentStep + 1) % TG_K], fast[(currentStep + TG_K - 1) % TG_K]);
        if (fastStep >= 0 && dist > TG_SW_STEPS && fastTop >= heldTop * TG_HOLD) {
          if (++this.switchLaps >= TG_SW_N) {
            slow.set(fast);
            this.switchLaps = 0;
            this.tempoSwitches++;
          }
        } else {
          this.switchLaps = 0;
        }
      }
      // VINNARE
      let topStep = -1;
      let topScore = 0;
      if (isHeld) {
        topStep = this.holdStep;
        topScore = slow[topStep];
        for (let d = -2, c0 = topStep; d <= 2; d++) {
          const j = (c0 + d + TG_K) % TG_K;
          if (slow[j] > topScore) {
            topScore = slow[j];
            topStep = j;
          }
        }
        if (!(topScore > 0)) topStep = -1;
      } else {
        for (let i = 0; i < TG_K; i++) {
          if (memory[i] > topScore) {
            topScore = memory[i];
            topStep = i;
          }
        }
      }
      if (topStep < 0) {
        this.tempoBpm = 0;
        return;
      }
      // TYDLIGHET: vinnaren mot tvåan
      {
        let secondScore = 0;
        for (let i = 0; i < TG_K; i++) {
          const v = memory[i];
          const dist = Math.abs(i - topStep);
          const d = dist < TG_K - dist ? dist : TG_K - dist;
          if (d > 2 && v > secondScore && v >= memory[(i + 1) % TG_K] && v >= memory[(i + TG_K - 1) % TG_K]) secondScore = v;
        }
        this.clarity = Math.max(0, Math.min(1, 3 * (1 - secondScore / topScore)));
      }
      // SYSKON: ett besläktat tempo måste vinna klart
      if (!isHeld && !songKnown && this.tempoBpm > 0) {
        const currentStep = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
        const currentScore = Math.max(slow[currentStep], slow[(currentStep + 1) % TG_K], slow[(currentStep + TG_K - 1) % TG_K]);
        const d = ((topStep - currentStep) % TG_K + TG_K) % TG_K;
        const isSibling = TG_SIB.some((q) => Math.abs(d - q) <= 2 || Math.abs(d - (TG_K - q)) <= 2);
        if (isSibling && currentScore > 0 && topScore < currentScore * TG_HOLD) {
          this.lockLaps = 0;
          this.tempoBpm = this.simJudge(this.tempoBpm, now);
          return;
        }
      }
      // LÅSNING: samma vinnare flera varv i rad blir hållen
      if (!isHeld && !songKnown) {
        const lockDist = Math.abs(topStep - this.lockStep);
        const sameStep = this.lockStep >= 0 && Math.min(lockDist, TG_K - lockDist) <= 2;
        const lead = hasScore ? nearTop[topStep] - noise : 0;
        this.lockLaps = sameStep && lead > 0 && this.foldSize >= TG_FULL_N ? this.lockLaps + 1 : 0;
        this.lockStep = topStep;
        if (this.lockLaps >= TG_LOCK_N) {
          this.holdStep = topStep;
          this.lockLaps = 0;
          evidence.fill(0);
          this.holdLead = lead;
          this.firstPick = false;
        }
      }
      // OKTAVKANT: mellan stegen, och vid 80/160 väljs hela eller dubbla tempot
      const a = memory[(topStep + TG_K - 1) % TG_K];
      const c = memory[(topStep + 1) % TG_K];
      const curve = a - 2 * topScore + c;
      const offset = a >= 0 && c >= 0 && curve < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / curve)) : 0;
      let bpm = 80 * Math.pow(TG_STEP, topStep + offset);
      if (!(bpm < 80 * TG_EDGE || bpm > 160 / TG_EDGE)) this.octaveLowLaps = 0;
      if (bpm < 80 * TG_EDGE || bpm > 160 / TG_EDGE) {
        const lowBpm = bpm < 120 ? bpm : bpm / 2;
        this.foldScore(lowBpm, now);
        this.octaveLowLaps = lowBpm < TG_OCT_LO ? this.octaveLowLaps + 1 : 0;
        this.octaveRatio = this.octaveLaps++ === 0 ? this.foldHalfRatio : this.octaveRatio + TG_OCT_A * (this.foldHalfRatio - this.octaveRatio);
        if (this.octaveLaps === 1) {
          this.octaveHigh = this.octaveRatio >= TG_OCT_UP;
        } else if (this.octaveHigh ? this.octaveRatio < TG_OCT_DN : this.octaveRatio >= TG_OCT_UP) {
          this.octaveHigh = !this.octaveHigh;
        }
        bpm = this.octaveHigh || this.octaveLowLaps >= TG_OCT_LO_N ? 2 * lowBpm : lowBpm;
      }
      // VITTNEN: omröstningen, sedan självlikheten (sim = similarity) som får sista ordet
      {
        const before = this.tempoBpm;
        const voted = Math.min(159.9, Math.max(80, this.voteTempo(bpm, now)));
        const judged = this.simJudge(voted, now);
        this.tempoBpm = judged;
        if (judged !== voted && this.firstPick) this.lockLaps = 0;
        if (judged !== voted && judged !== before && this.holdStep >= 0) {
          this.holdStep = ((Math.round(Math.log(judged / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
          this.holdEvidence.fill(0);
        }
      }
      return;
    }
  }

  /** Topprösten: byter till ett syskontempo vars vikning är tydligt spetsigare, bara tidigt i låten. */
  private voteTempo(bpm: number, now: number): number {
    const isOpen = this.voteAge++ < HV_AGE;
    if (!isOpen) {
      if (this.voteAge === HV_AGE + 1) this.voteKept = this.voteEver ? this.tempoBpm : 0;
      const kept = this.voteKept;
      if (kept > 0 && Math.abs(bpm / kept - 1) >= 0.02) {
        let isSibling = false;
        for (let i = 0; i < HV_R.length; i++) {
          let alt = bpm * HV_R[i];
          while (alt >= 160) alt /= 2;
          while (alt < 80) alt *= 2;
          if (Math.abs(alt / kept - 1) < 0.02) isSibling = true;
        }
        if (isSibling && this.voteScore(kept, now) * HV_K >= this.voteScore(bpm, now)) return kept;
        this.voteKept = 0;
      }
      if (!this.voteGiven) return bpm;
    }
    const ownScore = this.voteScore(bpm, now);
    if (!(ownScore > 0)) {
      this.voteRun = 0;
      this.voteGiven = false;
      return bpm;
    }
    const current = this.tempoBpm;
    let best = bpm;
    let bestScore = ownScore * HV_K;
    for (let i = 0; i < HV_R.length; i++) {
      let alt = bpm * HV_R[i];
      while (alt >= 160) alt /= 2;
      while (alt < 80) alt *= 2;
      const score = this.voteScore(alt, now) * (this.voteEver && current > 0 && Math.abs(alt / current - 1) < 0.02 ? HV_K : 1);
      if (score > bestScore) {
        bestScore = score;
        best = alt;
      }
    }
    if (best === bpm) {
      this.voteRun = 0;
      this.voteGiven = false;
      return bpm;
    }
    if (this.voteEver && current > 0 && Math.abs(best / current - 1) < 0.02) {
      this.voteRun = 0;
      return best;
    }
    if (this.voteRun > 0 && (Math.abs(bpm / this.voteFrom - 1) >= 0.02 || Math.abs(best / this.voteFor - 1) >= 0.02)) this.voteRun = 0;
    this.voteFrom = bpm;
    this.voteFor = best;
    if (isOpen && ++this.voteRun >= HV_N) {
      this.voteRun = 0;
      this.voteSwitches++;
      this.voteGiven = true;
      this.voteEver = true;
      return best;
    }
    if (!isOpen) this.voteGiven = false;
    return bpm;
  }

  /** Toppröstens poäng: toppen mot medel, bas gånger diskant. */
  private voteScore(bpm: number, now: number): number {
    const bassSum = this.foldBass;
    const binCount = this.foldCount;
    const highSum = this.foldHigh;
    const { time, bass, high, count, pos } = this.ring;
    bassSum.fill(0);
    binCount.fill(0);
    highSum.fill(0);
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (now - time[(pos - 1 - mid + 2 * ONSET_RING) % ONSET_RING] > TG_WIN_MS) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    const n = lo;
    if (n < TG_MIN_N) return 0;
    const start = (pos - n + 2 * ONSET_RING) % ONSET_RING;
    const hopMs = (time[(pos + ONSET_RING - 1) % ONSET_RING] - time[start]) / (n - 1);
    const binStep = (hopMs * bpm / 60000) * ONSET_BINS;
    let slot = start;
    let binPos = 0;
    let bassTotal = 0;
    let highTotal = 0;
    for (let i = 0; i < n; i++) {
      const bin = binPos | 0;
      const v = bass[slot];
      const h = high[slot];
      bassSum[bin] += v;
      highSum[bin] += h;
      binCount[bin]++;
      bassTotal += v;
      highTotal += h;
      binPos += binStep;
      if (binPos >= ONSET_BINS) binPos -= ONSET_BINS;
      slot = slot === ONSET_RING - 1 ? 0 : slot + 1;
    }
    if (bassTotal <= 0 || highTotal <= 0) return 0;
    let bassTop = 0;
    let highTop = 0;
    for (let bin = 0; bin < ONSET_BINS; bin++) {
      if (!binCount[bin]) continue;
      const v = bassSum[bin] / binCount[bin];
      const h = highSum[bin] / binCount[bin];
      if (v > bassTop) bassTop = v;
      if (h > highTop) highTop = h;
    }
    return (bassTop / (bassTotal / n)) * (highTop / (highTotal / n));
  }

  /** Är bpm ett syskontempo till other? */
  private isSibling(bpm: number, other: number): boolean {
    for (let i = 0; i < PW_Q.length; i++) {
      let alt = other * PW_Q[i];
      while (alt >= 160) alt /= 2;
      while (alt < 80) alt *= 2;
      if (Math.abs(bpm / alt - 1) <= TG_SNAP) return true;
    }
    return false;
  }

  /** Seriens likhet med sig själv lag värden bort, över fönstret simWindow. */
  private simCorr(series: Float32Array, lag: number): number {
    const n = this.simWindow;
    const pairs = n - lag;
    if (pairs < 200) return 0;
    const mask = PW_RING - 1;
    const start = this.simPos - n + 2 * PW_RING;
    let sa = 0;
    let sb = 0;
    let saa = 0;
    let sbb = 0;
    let sab = 0;
    for (let i = 0; i < pairs; i++) {
      const a = series[(start + i) & mask];
      const b = series[(start + i + lag) & mask];
      sa += a;
      sb += b;
      saa += a * a;
      sbb += b * b;
      sab += a * b;
    }
    const va = saa - sa * sa / pairs;
    const vb = sbb - sb * sb / pairs;
    return va > 0 && vb > 0 ? (sab - sa * sb / pairs) / Math.sqrt(va * vb) : 0;
  }

  /** Långsamma minnets poäng kring ett tempo. */
  private slowAt(bpm: number): number {
    const slow = this.memSlow;
    const step = ((Math.round(Math.log(bpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
    let top = 0;
    for (let i = -2; i <= 2; i++) {
      const score = slow[(step + i + TG_K) % TG_K];
      if (score > top) top = score;
    }
    return top;
  }

  /** Mönstrets självlikhet 2 och 4 slag bort, bas och diskant. */
  private simScore(bpm: number): number {
    const lag2 = Math.round(120000 / bpm / this.simHopMs);
    const lag4 = Math.round(240000 / bpm / this.simHopMs);
    return this.simCorr(this.simBass, lag2) + this.simCorr(this.simBass, lag4) + this.simCorr(this.simHigh, lag2) + this.simCorr(this.simHigh, lag4);
  }

  /** Självlikheten som domare mellan syskontempon: stoppar ett byte eller rättar ett fel. */
  private simJudge(candidate: number, now: number): number {
    const current = this.tempoBpm;
    const isFirst = this.firstPick;
    if (!(current > 0)) {
      this.simMutedTo = now + PW_WIN_MS;
      this.simRun = 0;
      if (!isFirst) return candidate;
    }
    const moved = current > 0 && Math.abs(candidate / current - 1) > TG_SNAP;
    const isSibling = moved && this.isSibling(candidate, current);
    if (moved && !isSibling) {
      this.simMutedTo = now + PW_WIN_MS;
      this.simRun = 0;
      if (!isFirst) return candidate;
    }
    if (!isFirst && now < this.simMutedTo) return candidate;
    const mask = PW_RING - 1;
    let lo = 0;
    let hi = this.simCount;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (now - this.simTime[(this.simPos - 1 - mid + 2 * PW_RING) & mask] > PW_WIN_MS) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    if (lo < 1000) return candidate;
    this.simWindow = lo;
    this.simHopMs = (this.simTime[(this.simPos - 1 + PW_RING) & mask] - this.simTime[(this.simPos - lo + 2 * PW_RING) & mask]) / (lo - 1);
    if (!(this.simHopMs > 0)) return candidate;
    if (isFirst) {
      const candidateScore = this.simScore(candidate);
      let bestScore = 0;
      let best = 0;
      for (let i = 0; i < PW_Q.length; i++) {
        let alt = candidate * PW_Q[i];
        while (alt >= 160) alt /= 2;
        while (alt < 80) alt *= 2;
        const score = this.simScore(alt);
        if (score > bestScore) {
          bestScore = score;
          best = alt;
        }
      }
      if (!(bestScore >= PW_MIN && bestScore > (candidateScore > 0 ? candidateScore * TG_HOLD : 0))) return candidate;
      this.simWindow = lo >> 1;
      return this.simScore(best) >= PW_MIN ? best : candidate;
    }
    const currentScore = this.simScore(current);
    if (isSibling) {
      const candidateScore = this.simScore(candidate);
      if (currentScore >= PW_MIN && currentScore > (candidateScore > 0 ? candidateScore * TG_HOLD : 0)) {
        this.simWindow = lo >> 1;
        const recentScore = this.simScore(current);
        if (recentScore >= PW_MIN) {
          this.simVetos++;
          this.simRun = 0;
          return current;
        }
      }
      this.simRun = 0;
      return candidate;
    }
    let bestScore = 0;
    let best = 0;
    for (let i = 0; i < PW_Q.length; i++) {
      let alt = candidate * PW_Q[i];
      while (alt >= 160) alt /= 2;
      while (alt < 80) alt *= 2;
      const score = this.simScore(alt);
      if (score > bestScore) {
        bestScore = score;
        best = alt;
      }
    }
    if (bestScore >= PW_MIN && bestScore > (currentScore > 0 ? currentScore * TG_HOLD : 0) && this.slowAt(best) * TG_HOLD >= this.slowAt(candidate)) {
      if (this.simRun > 0 && Math.abs(best / this.simCandidate - 1) <= TG_SNAP) {
        this.simRun++;
      } else {
        this.simCandidate = best;
        this.simRun = 1;
      }
      if (this.simRun >= HV_N) {
        this.simRun = 0;
        this.simFixes++;
        return best;
      }
    } else {
      this.simRun = 0;
    }
    return candidate;
  }

  /** Upprepar sig mönstret på tempot vid step i fönstrets senare halva? */
  private simRepeats(step: number, now: number): boolean {
    const mask = PW_RING - 1;
    let lo = 0;
    let hi = this.simCount;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (now - this.simTime[(this.simPos - 1 - mid + 2 * PW_RING) & mask] > PW_WIN_MS) {
        hi = mid;
      } else {
        lo = mid + 1;
      }
    }
    if (lo < 1000) return true;
    this.simHopMs = (this.simTime[(this.simPos - 1 + PW_RING) & mask] - this.simTime[(this.simPos - lo + 2 * PW_RING) & mask]) / (lo - 1);
    if (!(this.simHopMs > 0)) return true;
    this.simWindow = lo >> 1;
    return this.simScore(80 * Math.pow(TG_STEP, step)) >= TG_Q_SIM;
  }

  /** Ny låt. Mjukt (soft): minnena och självlikheten får vara kvar. */
  reset(soft = false): void {
    if (!soft) {
      this.simCount = 0;
      this.memSlow.fill(-1);
      this.memFast.fill(-1);
    }
    this.simRun = 0;
    this.switchLaps = 0;
    this.holdStep = -1;
    this.breakArmed = false;
    this.breakFrom = 0;
    this.lockLaps = 0;
    this.lockStep = -1;
    this.holdLead = 0;
    this.memSong.fill(-1);
    this.songLaps = 0;
    this.lapStep = 0;
    this.tempoBpm = 0;
    this.octaveLaps = 0;
    this.voteRun = 0;
    this.voteAge = 0;
    this.voteGiven = false;
    this.voteKept = 0;
    this.voteEver = false;
    this.firstPick = true;
  }

  /** Var låtgränsen bara ett break i samma låt? quietAt = när låten senast var tyst. */
  sameSong(now: number, quietAt: number): boolean {
    // inte i ett hållet break, eller låten tystnade
    if (this.boundarySure || this.breakAt !== now || !this.breakArmed || !(this.tempoBpm > 0) || quietAt >= (this.breakFrom || now)) return false;
    const fast = this.memFast;
    const currentStep = ((Math.round(Math.log(this.tempoBpm / 80) / Math.log(TG_STEP)) % TG_K) + TG_K) % TG_K;
    let fastStep = currentStep;
    let fastTop = 0;
    for (let i = 0; i < TG_K; i++) {
      if (fast[i] > fastTop) {
        fastTop = fast[i];
        fastStep = i;
      }
    }
    const rawDist = Math.abs(fastStep - currentStep);
    // breakets rytm säger inte emot det hållna tempot
    return Math.min(rawDist, TG_K - rawDist) <= TG_SW_STEPS
      || fastTop < Math.max(fast[currentStep], fast[(currentStep + 1) % TG_K], fast[(currentStep + TG_K - 1) % TG_K]) * TG_HOLD;
  }
}
