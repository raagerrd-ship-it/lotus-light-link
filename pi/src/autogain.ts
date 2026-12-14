/**
 * AUTOGAIN (utbruten ur alsaMic.ts 2026-12-14, ägaren: "rena moduler som enkelt går att ta bort"). Koden är flyttad ordagrant;
 * det enda som ändrats är kopplingen till alsaMic.ts: analysatorns AGC-seed kommer in genom kopplaAutogain, och micens hälsa
 * (skräpkanal/frysning) kommer in som argument till autoGainFrame. alsaMic.ts läser micGainAuto och anropar autoGainFrame per bandram.
 */
import { dlog } from './debugLog.js';
import { getItem, setItem } from './storage.js';

/** Analysatorns AGC-startvärde (analyser.resetGain) - sätts av alsaMic.ts när analysatorn finns. */
let analysatorSeed: (seed: number) => void = () => {};
export function kopplaAutogain(seed: (seed: number) => void): void { analysatorSeed = seed; }

// Persistens av mic-state över restart. Tappades tidigare vid varje crash/restart →
// användaren upplevde "den glömde autogain mitt i låten" som en buggig auto-update.
// Sparas i DATA_DIR/mic-state.json via samma storage-shim som resten av engine.
const MIC_STATE_KEY = 'mic-state';
interface PersistedMicState {
  /** AUTOGAIN (12-13): Sonos-volym → gain. */
  autoGain?: Record<string, number>;
  /** Gammalt format (FIX 4b, t.o.m. 12-13): volym → {ref}. Blir startvärden (gain = 0,6/ref) vid första laddningen. */
  learnedGain?: Record<string, { ref: number }>;
}
function saveMicState(): void {
  try {
    const autoGain: Record<string, number> = {};
    for (const [vol, g] of agTable) autoGain[String(vol)] = Math.round(g * 1000) / 1000;
    const st: PersistedMicState = { autoGain };
    setItem(MIC_STATE_KEY, JSON.stringify(st));
  } catch (e: any) {
    dlog(`[ALSA] saveMicState failed: ${e?.message ?? e}`);
  }
}


function loadMicState(): PersistedMicState | null {
  try {
    const raw = getItem(MIC_STATE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PersistedMicState;
  } catch (e: any) {
    dlog(`[ALSA] loadMicState failed: ${e?.message ?? e}`);
    return null;
  }
}

// ── AUTOGAIN (12-13, ägaren: "ta bort reglagen, och den bara löpande kollar om den skall sänka gain"; "sakta upp, men det skall vara mycket sakta") ──
// En gain per Sonos-volym. Gainen skalar BARA ljusvägens nivå (tystnadsgrinden, TV-läget, nivåstapeln) — analysatorn har egen
// nivåreglering (08-24). NED direkt: nivån (frame.inputRms × gain) > 1 i AG_CLIP_FRAMES ramar i följd → gainen sätts så att den
// högsta av dem hamnar på 1,0 (full upplösning vid låtens topp; bara nya, högre toppar sänker igen). UPP mycket sakta: AG_UP_DB_PER_MIN medan musiken spelar utan klipp.
// Lär bara när musik spelar, inte i TV-läge, inte direkt efter volymbyte och bara när micen är frisk (ingen skräpkanal/frysning:
// 12-13 hade skräpbitarna annars tryckt gainen till en sjättedel). Ersätter tvåpunktskurvan med reglagen, 15 s-mätningen och den
// låsta inlärningen (FIX 4b).
const AUTO_GAIN_MAX = 300.0;
const AUTO_GAIN_MIN = 0.1;
const AG_DEFAULT = 12;            // olärd volym utan grannar (= gamla kurvans punkt vid vol 12)
const AG_CLIP_FRAMES = 3;         // 3 bandramar (~24 ms) — ett ensamt knäpp sänker inte
const AG_UP_DB_PER_MIN = 0.1;     // 1 dB per 10 min musik utan klipp
const AG_SILENCE_RMS = 0.003;     // under detta (−50 dBFS) är det inte musik → ingen uppkrypning
const AG_SETTLE_MS = 3000;        // efter volymbyte: vänta in Sonos-rampen
const agTable = new Map<number, number>();   // Sonos-volym → gain (persisteras)
export let micGainAuto = AG_DEFAULT;
let prevGainForSeed = AG_DEFAULT;
let lastSonosVol: number | null = null;
let agVolChangedAt = -1e9;
let agLearnAllowed = false;
let agClipRun = 0;
let agClipMaxRms = 0;
let agUpAt = 0;
let agSaveTimer: ReturnType<typeof setTimeout> | null = null;

function updateEffectiveGain(): void {
  const prev = prevGainForSeed;
  prevGainForSeed = micGainAuto;
  // Seeda analysatorns AGC-startvärde när gainen flyttar sig markant (>1.5×) — bara ett startvärde, AGC:n fortsätter fritt.
  if (prev > 0 && (micGainAuto / prev > 1.5 || prev / micGainAuto > 1.5)) seedAnalyserGain('gain-change');
}

export function seedAnalyserGain(reason: string): void {
  const seed = Math.max(0.5, Math.min(AUTO_GAIN_MAX, micGainAuto));
  analysatorSeed(seed);
  dlog(`[ALSA] AGC seedad till ${seed.toFixed(1)}x (${reason})`);
}

export function getEffectiveGain(): number { return micGainAuto; }

/** Tabellen för /api/auto-gain. */
export function getAutoGainTable(): Array<{ vol: number; gain: number }> {
  return [...agTable.entries()].sort((a, b) => a[0] - b[0]).map(([vol, gain]) => ({ vol, gain }));
}

/** Gatar inlärningen: bara musik, inte TV-läge (icke-normaliserat ljud). */
export function setGainLearnGate(playing: boolean, tvMode: boolean): void {
  agLearnAllowed = playing && !tvMode;
}

function scheduleAgSave(): void {
  if (agSaveTimer) return;
  agSaveTimer = setTimeout(() => { agSaveTimer = null; saveMicState(); }, 30000);
  (agSaveTimer as any)?.unref?.();
}

/** Gain för en volym: egen post → log-interpolerade grannar → närmaste granne → AG_DEFAULT. */
function gainForVolume(v: number): number {
  const own = agTable.get(v);
  if (own != null) return own;
  const ks = [...agTable.keys()].sort((a, b) => a - b);
  const lo = ks.filter(k => k < v).pop();
  const hi = ks.find(k => k > v);
  if (lo != null && hi != null) {
    const t = (v - lo) / (hi - lo);
    return Math.exp(Math.log(agTable.get(lo)!) + t * (Math.log(agTable.get(hi)!) - Math.log(agTable.get(lo)!)));
  }
  if (lo != null) return agTable.get(lo)!;
  if (hi != null) return agTable.get(hi)!;
  return AG_DEFAULT;
}

function setAutoGain(g: number): void {
  if (!Number.isFinite(g) || lastSonosVol == null) return;
  micGainAuto = Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, g));
  agTable.set(lastSonosVol, micGainAuto);
  updateEffectiveGain();
  scheduleAgSave();
}

/** Per bandram från emitBands: rms = analysatorns ingångsnivå (utan gain); micSjuk = skräpkanal eller frysning (alsaMic.ts). */
export function autoGainFrame(rms: number, micSjuk: boolean): void {
  const now = performance.now();
  if (!agLearnAllowed || !(lastSonosVol != null && lastSonosVol > 0) || micSjuk
      || now - agVolChangedAt < AG_SETTLE_MS || !(rms > 0)) {
    agClipRun = 0; agClipMaxRms = 0; agUpAt = now;
    return;
  }
  if (rms * micGainAuto > 1) {
    agClipRun++;
    if (rms > agClipMaxRms) agClipMaxRms = rms;
    if (agClipRun >= AG_CLIP_FRAMES) {
      const was = micGainAuto;
      setAutoGain(1 / agClipMaxRms);
      dlog(`[ALSA] Autogain vol=${lastSonosVol}: klipp → ${was.toFixed(2)}x → ${micGainAuto.toFixed(2)}x`);
      agClipRun = 0; agClipMaxRms = 0;
    }
    agUpAt = now;
    return;
  }
  agClipRun = 0; agClipMaxRms = 0;
  if (rms < AG_SILENCE_RMS) { agUpAt = now; return; }
  const dt = now - agUpAt;
  if (dt >= 1000) {
    agUpAt = now;
    setAutoGain(micGainAuto * Math.pow(10, (AG_UP_DB_PER_MIN * dt / 60000) / 20));
  }
}

export function setAutoGainFromVolume(sonosVolume: number): void {
  // Volym 0 = mutad / falsk 0:a från pollning → behåll gainen (tystnadsgolvet tar ljuset till idle ändå).
  if (!(sonosVolume > 0)) return;
  if (sonosVolume !== lastSonosVol) agVolChangedAt = performance.now();
  lastSonosVol = sonosVolume;
  micGainAuto = gainForVolume(sonosVolume);
  updateEffectiveGain();
}

// Restore persisted state vid modulinit. Körs efter att alla let:s deklarerats.
(function restoreMicState() {
  const st = loadMicState();
  if (!st) { dlog('[ALSA] No persisted mic-state found, using defaults'); return; }
  const put = (k: string, g: number) => {
    const vol = Number(k);
    if (Number.isFinite(vol) && vol > 0 && Number.isFinite(g) && g > 0) agTable.set(vol, Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, g)));
  };
  if (st.autoGain) for (const [k, g] of Object.entries(st.autoGain)) put(k, g);
  else if (st.learnedGain) for (const [k, e] of Object.entries(st.learnedGain)) put(k, 0.6 / (e?.ref ?? NaN));   // gamla tabellen = startvärden
  dlog(`[ALSA] Autogain: ${agTable.size} volymer laddade`);
})();
