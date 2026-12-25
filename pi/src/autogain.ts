/**
 * INGÅNGENS GAIN (2026-12-20, ägaren: "en enda gain, som lär sig, ligger i input och inte klipper"). EN gain per Sonos-volym,
 * lagd på samplen i micens ljudperiod (alsaMic.ts), så att analysatorn och ljusvägens nivå får SAMMA signal. Analysatorns egen
 * nivåreglering är låst på 1× som i ladan (micAnalys.ts). Ersätter de två regleringarna 08-24 till 12-20: analysatorns fria AGC
 * och autogainen som bara skalade ljusvägens nivå (backup-tagg backup/fore-en-gain-20261220).
 *
 * NED direkt: ingångens nivå (analysatorns frame.inputRms, per bandram) över AG_NIVA i AG_CLIP_FRAMES bandramar i följd → gainen sätts
 * så att den högsta av dem hamnar på AG_NIVA. UPP mycket sakta: AG_UP_DB_PER_MIN medan musiken spelar utan att nå dit. Samma regel som
 * autogainen 12-13, bara med nivån 0,16 i stället för 1,0 som mål, så att samplen får plats under full skala. Lär bara när musik
 * spelar, inte i TV-läge, inte direkt efter volymbyte och bara när micen är frisk (ingen skräpkanal/frysning: 12-13 hade
 * skräpbitarna annars tryckt gainen till en sjättedel). alsaMic.ts läser micGainAuto en gång per ljudperiod; micBand.ts anropar
 * autoGainFrame per bandram.
 */
import { dlog } from './debugLog.js';
import { getItem, setItem } from './storage.js';

// Tabellen sparas i DATA_DIR/mic-state.json (samma storage-shim som resten av motorn) och överlever omstart.
const MIC_STATE_KEY = 'mic-state';
interface PersistedMicState {
  /** INGÅNGENS GAIN (12-20): Sonos-volym → gain. Gamla nyckeln autoGain (12-13, annan definition: bandnivåns topp = 1,0 på
   *  ljusvägen) läses inte och försvinner ur filen vid första sparningen. */
  inGain?: Record<string, number>;
}

function saveMicState(): void {
  try {
    const inGain: Record<string, number> = {};
    for (const [vol, g] of agTable) inGain[String(vol)] = Math.round(g * 1000) / 1000;
    const st: PersistedMicState = { inGain };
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

const AUTO_GAIN_MAX = 300.0;
const AUTO_GAIN_MIN = 0.1;
/** NIVÅNS TAK: hit når ingångens högsta nivå (rms per bandram) efter gain. 0,16 lägger sampeltopparna runt 0,5, alltså 6 dB under
 *  full skala och på ladans linjenivå (mätt 12-20 på sju inspelningar: se LAGET.md; ladan 11-13: sampeltopp 0,46 och 0,48,
 *  AGC 1×). Ljusvägens nivå räknas i andel av det här taket (micBand.ts), så 1,0 betyder samma sak som före 12-20. */
export const AG_NIVA = 0.16;
const AG_DEFAULT = 12;            // olärd volym utan grannar: hellre för högt (faller direkt) än för lågt (kryper 1 dB per 10 min)
const AG_DB_PER_VOL = 0.6;        // olärd volym utanför de lärda: närmaste granne flyttad så här många dB per volymsteg (mätt: 20 dB mellan vol 12 och 45, 08-25)
const AG_CLIP_FRAMES = 3;         // 3 bandramar (~24 ms) — ett ensamt knäpp sänker inte
const AG_VANTA_FRAMES = 2;        // bandramar efter en sänkning utan mätning: analysatorns fönster (512 sampel, 10,7 ms) bär ännu sampel med den gamla gainen
const AG_UP_DB_PER_MIN = 0.1;     // 1 dB per 10 min musik utan att nå taket
const AG_ATER_DB_PER_S = 1;      // under golvet (prat, smäll): tillbaka så här fort när nivån inte längre når taket
const AG_SILENCE_RMS = 0.003;     // under detta (−50 dBFS före gain) är det inte musik → ingen uppkrypning
const AG_SETTLE_MS = 3000;        // efter volymbyte (Sonos-rampen) och efter micens första ljud (micens insvängning): ingen inlärning

const agTable = new Map<number, number>();   // Sonos-volym → gain (persisteras)
export let micGainAuto = AG_DEFAULT;
let lastSonosVol: number | null = null;
let agVolChangedAt = -1e9;
let agLearnAllowed = false;
let agClipRun = 0;
let agVanta = 0;
let agClipMax = 0;
let agUpAt = 0, agUpMs = 0;   // förra ramens tid, och tiden med musik sedan förra steget upp
/** GOLVET UR HÖGRE VOLYMER (12-25, ägaren: "om jag spelar lågt och vi pratar massa i källaren [får den inte] aldrig kunna justera om").
 *  Musiken blir aldrig starkare i micen av en lägre Sonos-volym, så en lägre volym behöver aldrig lägre gain än en högre inlärd.
 *  Det som kräver lägre gain än så är inte musiken (prat, en smäll): gainen faller direkt som vanligt, så inget klipper, men
 *  tabellen behåller golvet och gainen går tillbaka AG_ATER_DB_PER_S när det är över. Utan högre inlärd volym: inget golv. */
let agGolv = 0;
function golvForVolume(v: number): number {
  let g = 0;
  for (const [vol, gain] of agTable) if (vol > v && gain > g) g = gain;
  return g;
}
let agSaveTimer: ReturnType<typeof setTimeout> | null = null;
// SÄNKNINGENS RAD I JOURNALEN (12-25: gainen stod på 0,25 vid volym 8 och loggen var tyst, så orsaken gick inte att se). En rad
// per sänkning, även med felsökningsloggen av; flera sänkningar inom en sekund blir en rad. Inget görs här när gainen inte sänks.
let agMicAt = -1e9, agVolAt = -1e9;   // micens första ljud och senaste volymbyte (performance.now)
let agLogTimer: ReturnType<typeof setTimeout> | null = null;
let agLogFran = 0, agLogNiva = 0, agLogSteg = 0, agLogMicS = 0, agLogVolS = 0, agLogVol = 0;
function loggaSankning(fran: number, niva: number, now: number): void {
  agLogSteg++;
  if (niva > agLogNiva) agLogNiva = niva;
  if (agLogTimer) return;
  agLogFran = fran; agLogVol = lastSonosVol ?? 0; agLogMicS = (now - agMicAt) / 1000; agLogVolS = (now - agVolAt) / 1000;
  agLogTimer = setTimeout(() => {
    agLogTimer = null;
    const s = (x: number): string => x > 1e5 ? '-' : x.toFixed(1);
    console.log(`[gain] sänkt vol=${agLogVol}: ${agLogFran.toFixed(3)} → ${micGainAuto.toFixed(3)}, nivå ${agLogNiva.toFixed(3)} före gain, ${agLogSteg} steg, mic öppen ${s(agLogMicS)} s, volymbyte för ${s(agLogVolS)} s sedan`);
    agLogNiva = 0; agLogSteg = 0;
  }, 1000);
  (agLogTimer as any)?.unref?.();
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

/** Gain för en volym: egen post → log-interpolerade grannar → närmaste granne flyttad AG_DB_PER_VOL per volymsteg → AG_DEFAULT. */
function gainForVolume(v: number): number {
  const own = agTable.get(v);
  if (own != null) return Math.max(own, golvForVolume(v));
  const ks = [...agTable.keys()].sort((a, b) => a - b);
  const lo = ks.filter(k => k < v).pop();
  const hi = ks.find(k => k > v);
  if (lo != null && hi != null) {
    const t = (v - lo) / (hi - lo);
    return Math.exp(Math.log(agTable.get(lo)!) + t * (Math.log(agTable.get(hi)!) - Math.log(agTable.get(lo)!)));
  }
  const n = lo ?? hi;
  if (n == null) return AG_DEFAULT;
  return Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, agTable.get(n)! * Math.pow(10, (AG_DB_PER_VOL * (n - v)) / 20)));
}

function setAutoGain(g: number): void {
  if (!Number.isFinite(g) || lastSonosVol == null) return;
  micGainAuto = Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, g));
  agTable.set(lastSonosVol, Math.max(micGainAuto, agGolv));
  scheduleAgSave();
}

/** Per bandram från emitBands (micBand.ts): rms = ingångens nivå FÖRE gain (frame.inputRms delat med gainen); micSjuk = skräpkanal
 *  eller frysning. */
export function autoGainFrame(rms: number, micSjuk: boolean): void {
  const now = performance.now();
  if (!agLearnAllowed || !(lastSonosVol != null && lastSonosVol > 0) || micSjuk
      || now - agVolChangedAt < AG_SETTLE_MS || !(rms > 0)) {
    agClipRun = 0; agVanta = 0; agClipMax = 0; agUpAt = now;
    return;
  }
  if (agVanta > 0) { agVanta--; agUpAt = now; return; }
  if (rms * micGainAuto > AG_NIVA) {
    agClipRun++;
    if (rms > agClipMax) agClipMax = rms;
    if (agClipRun >= AG_CLIP_FRAMES) {
      const was = micGainAuto;
      setAutoGain(AG_NIVA / agClipMax);
      loggaSankning(was, agClipMax, now);
      dlog(`[ALSA] Ingångens gain vol=${lastSonosVol}: taket → ${was.toFixed(2)}x → ${micGainAuto.toFixed(2)}x`);
      agClipRun = 0; agClipMax = 0; agVanta = AG_VANTA_FRAMES;
    }
    agUpAt = now;
    return;
  }
  agClipRun = 0; agClipMax = 0;
  // TYSTNAD PAUSAR KLOCKAN (12-25): förr nollade varje tyst ram den, så en för låg gain med svag musik (ramar under och över
  // gränsen om vartannat) aldrig kröp upp (Pi:n 14:40: 0,376 stod still i 200 s). Nu räknas bara tiden med musik.
  const steg = Math.min(100, now - agUpAt);
  agUpAt = now;
  if (rms < AG_SILENCE_RMS) return;
  agUpMs += steg;
  const dt = agUpMs;
  if (dt >= 1000) {
    agUpMs = 0;
    if (micGainAuto < agGolv) setAutoGain(Math.min(agGolv, micGainAuto * Math.pow(10, (AG_ATER_DB_PER_S * dt / 1000) / 20)));
    else setAutoGain(micGainAuto * Math.pow(10, (AG_UP_DB_PER_MIN * dt / 60000) / 20));
  }
}

/** MICENS FÖRSTA LJUD (12-22): när ljudkortet öppnas ger INMP441 en topp i full skala och svänger in på ett par sekunder (rått ur
 *  kortet 12-22 07:38: fönstrets nivå 0,44 vid start, över nivåns tak fram till 1,5 s vid gain 12, i vila efter cirka 3 s). Utan
 *  väntan satte den toppen gainen till 0,16 / 0,44 = 0,36 vid varje öppning (på Pi:n: 0,33 vid volym 9, 0,62 vid volym 14), och
 *  uppkrypningen på 1 dB per 10 min hann aldrig tillbaka: analysatorn fick 30 dB för svag signal och takten låste inte. Samma
 *  väntan som efter ett volymbyte. */
export function autoGainMicStart(): void { agVolChangedAt = agMicAt = performance.now(); }

export function setAutoGainFromVolume(sonosVolume: number): void {
  // Volym 0 = mutad / falsk 0:a från pollning → behåll gainen (tystnadsgolvet tar ljuset till idle ändå).
  if (!(sonosVolume > 0)) return;
  // Gainen hämtas ur tabellen bara vid volymbyte: mellan bytena kan den ligga under tabellens värde (prat, se golvet).
  if (sonosVolume === lastSonosVol) return;
  agVolChangedAt = agVolAt = performance.now();
  lastSonosVol = sonosVolume;
  agGolv = golvForVolume(sonosVolume);
  micGainAuto = gainForVolume(sonosVolume);
}

// Tabellen läses vid modulinit. Körs efter att alla let:s deklarerats.
(function restoreMicState() {
  const st = loadMicState();
  if (!st?.inGain) { dlog('[ALSA] Ingångens gain: ingen sparad tabell, varje volym lärs från start'); return; }
  for (const [k, g] of Object.entries(st.inGain)) {
    const vol = Number(k);
    if (Number.isFinite(vol) && vol > 0 && Number.isFinite(g) && g > 0) agTable.set(vol, Math.max(AUTO_GAIN_MIN, Math.min(AUTO_GAIN_MAX, g)));
  }
  dlog(`[ALSA] Ingångens gain: ${agTable.size} volymer laddade`);
})();
