// BEVIS: kedjan/puls.ts (fore 12-14: heartbeat/heartbeat.ts) ar en VERBATIM utbrytning ur piEngine steg 6 (2026-09-23). Referensfunktionerna har ar
// ordagranna kopior av den gamla inline-koden; modulen ska ge bit-identiska tal pa 200 000 slumpade indata + en simulerad
// pulsring. Kor: node pi/scripts/heartbeatProof.mjs   (efter npx tsc)
// 12-15: PulseTrack, trustRaw, trustSmooth, composeEnergy och takets sektionsdynamik togs bort ur puls.ts (ingen kod läste dem) och
// deras jämförelser här. Referensen för taket körs med sektionsdynamiken av (0, 0, 1), som motorn alltid anropade den.
import { pulseEnvelope, pulseAmpFor, pulseSplit, ceilingFrom, toNormalized } from '../dist/kedjan/puls.js';

// ── referens (gamla piEngine-koden, ordagrant) ──
function refPpEnv(dt, amp, cal, pulseIntervalMs, shapeRel) {
  if (dt < 0) return 0;
  const r = cal.onsetRiseMs ?? 0; const H = r > 0 ? r * (cal.onsetRiseHoldK ?? 2.0) : 0;
  if (dt <= H) return r > 0 ? amp * (1 - Math.exp(-dt / r)) : amp;
  const peak = r > 0 ? amp * (1 - Math.exp(-H / r)) : amp;
  let tauS = 1 / Math.log(25);
  if ((cal.fadeMode ?? 0) === 2 && pulseIntervalMs > 0) {
    const _rel = Math.min(1, Math.max(0, shapeRel ?? 1));
    const _fE = (cal.fadeEnergyCalm ?? 1.0) + ((cal.fadeEnergyIntense ?? 1.0) - (cal.fadeEnergyCalm ?? 1.0)) * _rel;
    tauS = Math.max(cal.fadeTauMin ?? 0.12, Math.min(cal.fadeTauMax ?? 1.2, (cal.fadeIntervalK ?? 0.35) * (pulseIntervalMs / 1000) * _fE));
  }
  return peak * Math.exp(-(dt - H) / (tauS * 1000));
}
function refAmpFor(idx, subdivLevel, accent, shift) {
  const fireBase = subdivLevel !== -1 || ((((idx % 2) + 2) % 2) === 0);
  if (!fireBase) return 0;
  const onOne = accent > 1 && shift >= 0 && ((((idx + shift) % 4) + 4) % 4) === 0;
  return onOne ? Math.min(1, 0.45 * accent) : 0.45;
}
function refSplit(onsetBoost, ppOut, barAccent) {
  const NOM = 0.45; const p = Math.max(onsetBoost, ppOut) / NOM; const pn = p < 1 ? p : 1;
  const acc = Math.max(1, barAccent); const one = acc > 1 ? Math.min(1, Math.max(0, p - 1) / (acc - 1)) : 0;
  return { p, pn, one };
}
function refCeil(shapeUse, bu, gain, one, lift, lv, dynDb, dynFloor) {
  let ceil = shapeUse * (1 + bu * gain); ceil += (1 - ceil) * one * lift; if (ceil > 1) ceil = 1;
  if (dynDb > 0 && lv < 0) { const g = 1 + lv / dynDb; ceil *= g > dynFloor ? g : dynFloor; }
  return ceil;
}
function refEnergy(ceil, secScale, build, bd, pn, dropBoost, floorN) {
  let energyForm = ceil * secScale * build * ((1 - bd) + bd * pn);
  if (dropBoost > 0) energyForm += dropBoost * (1 - energyForm);
  if (energyForm > 1) energyForm = 1;
  let outN = floorN + energyForm * (1 - floorN); if (outN < floorN) outN = floorN; if (outN > 1) outN = 1;
  return { energyForm, outN };
}

let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
let n = 0, diff = 0;
const eq = (a, b, tag) => { n++; if (!Object.is(a, b)) { diff++; if (diff <= 5) console.log('AVVIKELSE', tag, a, b); } };

for (let i = 0; i < 200000; i++) {
  const cal = { onsetRiseMs: pick([0, 24, 36, 48]), onsetRiseHoldK: pick([1, 2, 2.5]), fadeMode: pick([0, 2]), fadeEnergyCalm: rnd() * 2, fadeEnergyIntense: rnd() * 2, fadeTauMin: 0.05 + rnd() * 0.2, fadeTauMax: 0.5 + rnd(), fadeIntervalK: rnd() };
  const piv = pick([0, 300, 461.5, 750]); const rel = rnd() * 1.4 - 0.2; const dt = rnd() * 1500 - 100; const amp = rnd();
  const p = { riseMs: cal.onsetRiseMs, riseHoldK: cal.onsetRiseHoldK, fadeMode: cal.fadeMode, pulseIntervalMs: piv, shapeRel: rel, fadeEnergyCalm: cal.fadeEnergyCalm, fadeEnergyIntense: cal.fadeEnergyIntense, fadeTauMin: cal.fadeTauMin, fadeTauMax: cal.fadeTauMax, fadeIntervalK: cal.fadeIntervalK };
  eq(pulseEnvelope(dt, amp, p), refPpEnv(dt, amp, cal, piv, rel), 'env');
  const idx = Math.floor(rnd() * 1000) - 500, sub = pick([-1, 0, 1]), acc = pick([1, 1.3, 1.6, 2.2]), shift = pick([-1, 0, 1, 2, 3]);
  eq(pulseAmpFor(idx, sub, acc, shift), refAmpFor(idx, sub, acc, shift), 'amp');
  const ob = rnd() * 0.9, po = rnd() * 0.9; const s1 = pulseSplit(ob, po, acc), s2 = refSplit(ob, po, acc);
  eq(s1.p, s2.p, 'p'); eq(s1.pn, s2.pn, 'pn'); eq(s1.one, s2.one, 'one');
  const shape = rnd(), bu = rnd(), gain = rnd() * 0.5, lift = rnd() * 0.5;
  const c1 = ceilingFrom(shape, bu, gain, s1.one, lift), c2 = refCeil(shape, bu, gain, s2.one, lift, 0, 0, 1);
  eq(c1, c2, 'ceil');
  const floorN = rnd() * 0.3, r2 = refEnergy(c2, 1, 1, 0, 0, 0, floorN);   // referensens energiform = taket (skala 1, förväntan 1, djup 0, ingen drop)
  eq(toNormalized(c1, floorN), r2.outN, 'outN');
}
console.log(`heartbeatProof: ${n} jamforelser, ${diff} avvikelser ${diff === 0 ? '- IDENTISKT' : '- FEL'}`);
process.exit(diff === 0 ? 0 : 1);
