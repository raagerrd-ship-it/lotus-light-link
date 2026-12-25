// LOTUS-ARENANS RIGG (kopia av detRun3 11-30). TVINGA=<effekt> tvingar dirigentens val (kroken i bygg.sh).
// detRun3 = detRun2 + analysatorns rutnat (beatPhaseMs-EPOCH, bpm, conf), slagstarter, subdivLevel/pulserPerSlag, barShift per 20 ms-rad.
// DETERMINISTISK RIGG (11-29, ritningen): lotus egen motor (alsaMic + analysatorn inline + piEngine) med FEJKAD KLOCKA.
// performance.now/Date.now/setTimeout/setInterval/setImmediate ersatts av en virtuell handelsko, sa varje korning av samma
// wav ger exakt samma tidslinje - gammal och ny motor kan jamforas bit for bit (varje BLE-paket: tid, r, g, b, pct).
//   node detRun.mjs <eng-dir> <wav> <sek> <ut.json>      (CAL_FILE = kalibreringsfil, VOL = sonos-volym)
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { writeFileSync, mkdirSync, copyFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';

const [engDir, wav, secsS, outP] = process.argv.slice(2); const SECS = Number(secsS || 60);
const data = resolve(outP + '.data'); mkdirSync(data, { recursive: true });
rmSync(resolve(data, 'mic-state.json'), { force: true });   // lärd gain från en tidigare körning med samma utfil, annars ger samma wav inte samma svar
if (process.env.CAL_FILE) copyFileSync(process.env.CAL_FILE, resolve(data, 'light-calibration.json'));
Object.assign(process.env, {
  PCC_DATA_DIR: data, PCC_CONFIG_DIR: data, PCC_LOG_DIR: data, FAKE_WAV: wav, FAKE_SECS: String(SECS),
  LOTUS_BAND_EVERY_HOPS: '3', LOTUS_BLE_INTERVAL_UNITS: '14',
  LOTUS_GC_TRACK: '0.6', LOTUS_PLL_RING: '0', LOTUS_SECTION_CAPTURE_S: '0', LOTUS_SECTION_CAPTURE_MAX: '200', LOTUS_PHASE_FOLLOW: '1',
  LOTUS_TICK_SYNC: '1', LOTUS_TICK_SYNC_GUARD_MS: '4', BLE_ACL_MAX_OUTSTANDING: '2', LOTUS_PULSE_PREDICT: '1', LOTUS_WARMUP: '0',
});

// ── Virtuell klocka ──
const realImm = setImmediate;
let T = 0; const EPOCH = 1_800_000_000_000; let seq = 0;
const heap = [];   // [t, seq, rec]
const less = (a, b) => a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
const push = (e) => { heap.push(e); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (!less(heap[i], heap[p])) break; [heap[i], heap[p]] = [heap[p], heap[i]]; i = p; } };
const pop = () => { const top = heap[0]; const last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && less(heap[l], heap[m])) m = l; if (r < heap.length && less(heap[r], heap[m])) m = r; if (m === i) break; [heap[i], heap[m]] = [heap[m], heap[i]]; i = m; } } return top; };
class FakeTimer {
  constructor(fn, ms, args, rep) { this.fn = fn; this.ms = ms; this.args = args; this.rep = rep; this.dead = false; this.id = ++seq; this.arm(); }
  arm() { this.gen = (this.gen || 0) + 1; push([T + this.ms, ++seq, this, this.gen]); }
  ref() { return this; } unref() { return this; } hasRef() { return true; } refresh() { this.arm(); return this; }
  close() { this.dead = true; return this; } [Symbol.toPrimitive]() { return this.id; }
}
const clr = (t) => { if (t && typeof t === 'object') t.dead = true; };
globalThis.setTimeout = (fn, ms, ...a) => new FakeTimer(fn, Math.max(1, Number(ms) || 0), a, false);
globalThis.setInterval = (fn, ms, ...a) => new FakeTimer(fn, Math.max(1, Number(ms) || 0), a, true);
globalThis.setImmediate = (fn, ...a) => new FakeTimer(fn, 0, a, false);
globalThis.clearTimeout = clr; globalThis.clearInterval = clr; globalThis.clearImmediate = clr;
Object.defineProperty(performance, 'now', { value: () => T, configurable: true, writable: true });
Date.now = () => Math.floor(EPOCH + T);

const logs = []; const keep = (k) => (...a) => { logs.push(k + ' ' + a.map(String).join(' ')); };
console.log = keep('L'); console.warn = keep('W'); console.error = keep('E'); console.info = keep('I'); console.debug = keep('D');
if (process.env.TVINGA) globalThis.__TVINGA = process.env.TVINGA;
const imp = (f) => import(pathToFileURL(resolve(engDir, 'dist', f)).href);
const mic = await imp('alsaMic.js'); const em = await imp('piEngine.js');
const eng = new em.PiLightEngine(18);
if (process.env.TV === '1') eng.setTvMode?.(true);
mic.setAutoGainFromVolume?.(Number(process.env.VOL || 11)); eng.setColor?.([255, 140, 60]); eng.setPlaying?.(true);
mic.setGainLearnGate?.(true, false); mic.startMic(); eng.start();   // inlärningen på som när Sonos spelar (index.ts), annars står gainen på 12

// Sampla motorns tillstand var 20:e virtuella ms (samma som realtidsriggen) - for pulsmattet.
const beat = [], diag = [];
globalThis.setInterval(() => {
  const d = eng.getDiagnostics?.(); if (d) diag.push([+T.toFixed(1), d.inSilence ? 1 : 0, +d.level.toFixed(5), d.brightnessPct, +(d.energyForm ?? 0).toFixed(5), +(d.onsetBoost ?? 0).toFixed(5)]);
  const b = eng.getBeatInfo?.(); const f = mic.getLatestFrame?.();
  if (b) beat.push([+T.toFixed(1), b.locked ? 1 : 0, +b.bpm.toFixed(2), +(b.trust ?? 0).toFixed(3), b.effekt, f ? f.section : '', +(b.phase ?? -1).toFixed(4), f ? +(f.bassEnergy ?? 0).toFixed(4) : 0, f ? +(f.bassLevel ?? 0).toFixed(4) : 0, f ? +(f.silent ? 1 : 0) : 1, f ? f.beatPhaseMs - EPOCH : 0, f ? +(f.bpm || 0).toFixed(3) : 0, f ? +(f.bpmConfidence || 0).toFixed(3) : 0, b.slagstarter ?? 0, b.subdivLevel ?? 0, b.pulserPerSlag ?? 0, f ? (f.barShift ?? -1) : -1]);
}, 20);

const END = (SECS + 15) * 1000; let n = 0;
while (heap.length) {
  const [t, , rec, gen] = pop();
  if (rec.dead || gen !== rec.gen) continue;
  T = t;
  if (globalThis.__audioDone || T > END) break;
  if (rec.rep) rec.arm(); else rec.dead = true;
  try { rec.fn(...rec.args); } catch (e) { logs.push('E timer ' + (e?.stack || e)); }
  if ((++n & 3) === 0) await new Promise((r) => realImm(r));   // mikrouppgifter/promises mellan handelserna
  else await null;
}
try { eng.stop?.(); } catch {}
const s = globalThis.__sent || []; const a0 = globalThis.__audioT0 || 0;
const sent = []; for (let i = 0; i < s.length; i += 5) sent.push([+(s[i] - a0).toFixed(3), s[i + 1], s[i + 2], s[i + 3], s[i + 4]]);
const md5 = createHash('md5').update(JSON.stringify(sent)).digest('hex');
writeFileSync(outP, JSON.stringify({ md5, a0, sent, diag: diag.map((r) => [r[0] - a0, ...r.slice(1)]), beat: beat.map((r) => [r[0] - a0, ...r.slice(1)]), errs: logs.filter((l) => l.startsWith('E') || /worker|FEL|crash/i.test(l)).slice(0, 50) }));
process.stdout.write(`${md5} paket ${sent.length} takt ${beat.length} loggrader ${logs.length} fel ${logs.filter((l) => l.startsWith('E')).length}\n`);
process.exit(0);
