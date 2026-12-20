/**
 * BLE BLEDOM protocol: packet formats, write pipeline, keepalive, brightness.
 *
 * ASYNC 1-SLOT WRITER (2026-08-25):
 * sendToBLE() är SYNKRON och returnerar direkt efter att ha lagt senaste frame
 * i en 1-plats-slot (senaste vinner). En separat writer tömmer sloten när
 * lease + ACL-outstanding-gate är fria. BLE-stall droppar alltså frames utan
 * att engine-ticken/smoothing/beat kan frysa.
 *
 * Stuck-detektion: >1000 ms outstanding → räkna + warn, INGEN force-disconnect.
 * (Force-disconnect provades 2026-09-02 och återtogs — se leaseAndDrainState.)
 *
 * Conn-interval: 14 units = 17,5 ms (se forceConnInterval.ts — 7.5 ms hängde Pi:n, 13 gav styrenhetsstopp).
 */

import { getDevice, bleStats } from './state.js';
import { getOutstandingPackets, isControllerDrainAttached } from './controllerDrain.js';
import { rasterNoteWrite } from './raster.js';
import { skrivBegaran } from './begaran.js';
import { dlog } from "./log.js";
import type { ConnectedDevice } from './types.js';

// Pre-allocated write buffers (zero alloc per tick)
const writeBuf = Buffer.from([0x7e, 0x07, 0x05, 0x03, 0, 0, 0, 0x00, 0xef]);
export const brightMaxBuf = Buffer.from([0x7e, 0x04, 0x01, 0xff, 0x00, 0x00, 0x00, 0x00, 0xef]);

// ── BLEDOM power on/off ──
// Lampan har intern off-state (fjärr-OFF, intern timer, power-glitch)
// där LED-driver är släckt men BLE-radio fortfarande ACK:ar paket.
// Power-byten väcker LED-drivern. Verifierat live på BLEDOM01 2026-05-01.
const powerOnBuf  = Buffer.from([0x7e, 0x04, 0x04, 0x01, 0xff, 0x00, 0x00, 0x00, 0xef]);
const powerOffBuf = Buffer.from([0x7e, 0x04, 0x04, 0x00, 0xff, 0x00, 0x00, 0x00, 0xef]);

/** Skicka power on/off till lampan. Returnerar 'sent' | 'no-device' | 'error'. */
export async function sendPower(on: boolean): Promise<'sent' | 'no-device' | 'error'> {
  const device = getDevice();
  if (!device || !device.characteristic) return 'no-device';
  const buf = on ? powerOnBuf : powerOffBuf;
  try {
    await device.characteristic.writeAsync(buf, true);
    dlog(`[protocol] sendPower(${on}) sent`);
    return 'sent';
  } catch (e: any) {
    console.warn(`[protocol] sendPower(${on}) error: ${e?.message ?? e}`);
    return 'error';
  }
}

// ── Dimming gamma ──
let dimmingGamma = 1.6;   // samma som DMX (ägaren 11-30: "sätt gamma 1,6 i lotus också")
export function setDimmingGamma(v: number) {
  dimmingGamma = Math.max(1.0, Math.min(3.0, v));
  rebuildBrightnessLut();
}
export function getDimmingGamma(): number { return dimmingGamma; }

// Pre-computed brightness LUT (101 entries for 0–100%)
const brightnessLut = new Float64Array(101);
function rebuildBrightnessLut(): void {
  for (let i = 0; i <= 100; i++) {
    const norm = i / 100;
    brightnessLut[i] = norm <= 0 ? 0 : Math.pow(norm, dimmingGamma);
  }
}
rebuildBrightnessLut();

function brightnessToScale(brightness: number): number {
  const idx = brightness < 0 ? 0 : brightness > 100 ? 100 : (brightness + 0.5) | 0;
  return brightnessLut[idx];
}

// ── Write result type — synkron rapport till engine ──
export type WriteResult =
  | 'sent'         // frame accepterad/queued (faktisk write sker i async writer)
  | 'no-device';   // ingen ConnectedDevice

// ── Lease state ──
// Lease-tiden = engine.tickMs. Sätts via setSlotLeaseMs() från piEngine.
let slotLeaseMs = 25;
let slotLockedUntil = 0;
let writePending = false;
// När writePending sattes (stale-release efter WRITE_PENDING_TIMEOUT_MS = 150 ms).
// Om noble/HCI hänger settlar writeAsync aldrig.
// Stale-release gör BLE-stall icke-blockerande: writern kan droppa gamla frames
// och fortsätta med senaste utan att engine-ticken berörs.
// 2026-08-25: 1000ms → 150ms. En hängande write ska kosta EN frame, inte en
// sekund av frusen leverans (motorn tickar vidare, framen droppas).
let writePendingSince = 0;
const WRITE_PENDING_TIMEOUT_MS = 150;


// ── ACL-outstanding gate ──
// HCI på BCM43438 (Pi Zero 2W / Pi3) rapporterar acl_max_pkt=7. Om host
// skickar fler ACL-paket än så utan att vänta på Number_Of_Completed_Packets
// börjar kärnan tappa paket och logga warnings ("hci_send_acl ... no slot").
// Taket här är 2 (förr 6 med env-override; se konstanten).
const ACL_MAX_OUTSTANDING = 2;   // 2026-12-14: konstant, vardet Pi:n korde med (flaggan BLE_ACL_MAX_OUTSTANDING ar borta). Tak 2 = kon ar 0 efter varje kvitto (btmon 09-21: tak 6 gav 8 % paket 45-133 ms gamla, tak 3 ett kvitto sent for varje paket).

// 1-PLATS-SLOTEN: EN återanvänd plats (12-20; förr ett nytt objekt per tick, ~55/s). queuedFull = platsen bär en oskriven ram.
// Ingen utanför filen får ramen: sendToBLE fyller platsen, drainQueuedWrite läser den synkront.
const queuedFrame = { r: 0, g: 0, b: 0, brightness: 0 };
let queuedFull = false;
let drainTimer: ReturnType<typeof setTimeout> | null = null;
let drainImmediate: ReturnType<typeof setImmediate> | null = null;

let drainRunning = false;
let writeSeq = 0;

// När senaste accepterade write skickades till noble (för drain-diagnostik).
let lastSendStartedAt = 0;
const STUCK_THRESHOLD_MS = 1000;
/**
 * Fastnad styrenhet -> begar ACL-rivning via KARNAN (rot-tjansten lotus-ble-drop).
 *
 * Vad som inte fungerade (2026-09-02): att riva lanken fran nobles sida
 * (disconnectAsync + scheduleAutoReconnect i samma process). Lampan kom inte
 * tillbaka pa tre minuter. Nobles egen nedrivning wedgar dess tillstand.
 *
 * Det har ar en ANNAN vag: `hcitool ledc` fran rot, via ble-drop.req. Kärnan
 * slapper lanken -> noble far ett akta disconnect-event -> samma
 * ateranslutning som efter en supervision-timeout. Alltsa den naturliga
 * aterhamtningen, bara 3 s tidigare i stallet for efter 5. Projektminnet:
 * "hcitool ledc botar" — det ar den dokumenterade boten, inte nobles.
 */
const STUCK_DROP_MS = 2000;
let stuckDropRequested = false;

// Diagnostisk latch: räknar stuck-events en gång per episod, men river inte länk.
let stuckRecoveryInFlight = false;

export function getSlotLeaseMs(): number { return slotLeaseMs; }
export function setSlotLeaseMs(ms: number): void {
  slotLeaseMs = Math.max(5, Math.min(500, ms | 0));
  bleStats.slotLeaseMs = slotLeaseMs;
}



let lastR = -1, lastG = -1, lastB = -1, lastBr = -1, lastPct = -1;
let lastWriteTime = 0;
let writeFailStreak = 0;   // misslyckade skrivningar I FÖLJD (bara för loggen, nollas vid lyckad skrivning); summan är bleStats.writeFailCount
let _writeLatAvgPrecise = 0;
const WRITE_FAIL_THRESHOLD = 5;
// Rate-limit för stuck-warn-loggen — annars kan en hängande drain-diagnostik
// spamma journald i timmar och äta diskutrymme på Pi:n.
let lastStuckWarnAt = 0;
let lastStallWarnAt = 0;   // egen spärrtid (12-20; förr delade varningarna en, så den ena kunde tysta den andra i 10 s)
const STUCK_WARN_INTERVAL_MS = 10_000;

export function resetLastSent(): void {
  lastR = lastG = lastB = lastBr = lastPct = -1;
  clearQueuedWrite();
  writePending = false;
  writeSeq++;
  slotLockedUntil = 0;
  lastSendStartedAt = 0;
  stuckRecoveryInFlight = false;
  lastWriteTime = 0;
  _writeLatAvgPrecise = 0;
  bleStats.controllerOutstandingCount = 0;
  bleStats.outstandingAgeMs = 0;
  bleStats.requestedIntervalMs = '—';
  bleStats.intervalSource = 'unknown';
}

function cancelDrain(): void {
  if (drainTimer) {
    clearTimeout(drainTimer);
    drainTimer = null;
  }
  if (drainImmediate) {
    clearImmediate(drainImmediate);
    drainImmediate = null;
  }
}

/** Drop any not-yet-written active frame without touching an in-flight native write. */
export function clearQueuedWrite(): void {
  queuedFull = false;
  cancelDrain();
}

export function hasQueuedWrite(): boolean { return queuedFull; }

export function flushQueuedWriteNow(): void {
  cancelDrain();
  drainQueuedWrite();
}




/** Senast skickade RGB + brightness-scale (0–255). För UI-display (Output-färg). */
export function getLastSent(): { r: number; g: number; b: number; brightness: number; pct: number } | null {
  if (lastR < 0) return null;
  // pct = EXAKT det motorn kommenderade (0–100) — samma tal som UI-baren visar.
  // brightness är samma värde efter dimmings-gamma, i BLEDOM:s 0–255-skala.
  return { r: lastR, g: lastG, b: lastB, brightness: lastBr, pct: lastPct };
}

/** Kontrollerns utestående paket: statistiken, fastnad-vakten (räknar och varnar efter STUCK_THRESHOLD_MS, begär ACL-rivning av
 *  kärnan efter STUCK_DROP_MS) och nollställningen när kön är tom. Ändrar inte grinden. */
function noteraUtestaende(now: number, outstanding: number): void {
  bleStats.controllerOutstandingCount = outstanding;
  if (outstanding > bleStats.outstandingMaxObserved) {
    bleStats.outstandingMaxObserved = outstanding;
  }

  if (outstanding > 0 && lastSendStartedAt > 0) {
    const ageMs = Math.round(now - lastSendStartedAt);
    bleStats.outstandingAgeMs = ageMs;
    if (ageMs >= STUCK_THRESHOLD_MS && !stuckRecoveryInFlight) {
      stuckRecoveryInFlight = true;
      bleStats.controllerStuckCount++;
      bleStats.lastStuckReason = `outstanding=${outstanding} age=${ageMs}ms`;
      if (now - lastStuckWarnAt >= STUCK_WARN_INTERVAL_MS) {
        console.warn(`[BLE] controller-drain stuck: ${bleStats.lastStuckReason}`);
        lastStuckWarnAt = now;
      }
    }
    if (ageMs >= STUCK_DROP_MS && !stuckDropRequested) {
      stuckDropRequested = true;
      console.warn(`[BLE] controller hangde ${ageMs}ms — begar ACL-rivning via karnan (ble-drop.req)`);
      const mac = (getDevice() as any)?.peripheral?.address ?? '';
      skrivBegaran('ble-drop', String(mac).toUpperCase()).catch((e: any) => console.warn(`[BLE] kunde inte begara rivning: ${e?.message ?? e}`));
    }
    // INGEN FORCE-DISCONNECT FRAN NOBLES SIDA. Provat 2026-09-02 och ATERTAGET.
    //
    // Resonemanget var att `controllerStuckCount` och `disconnectCount` foljts
    // at i alla observerade fall, sa frankopplingen kom anda — att riva lanken
    // tidigare skulle bara korta frysningen. Det holl inte i drift: rivningen
    // loste ut EN gang och lampan kom sedan inte tillbaka pa tre minuter.
    //
    // Att vanta ut supervision-timeouten ar langsammare men aterhamtar sig.
    // En snabbare rivning ar inte battre an en som faktiskt kommer tillbaka.
  } else {
    bleStats.outstandingAgeMs = 0;
    if (lastSendStartedAt > 0 && outstanding === 0) {
      bleStats.controllerCompleteCount++;
      lastSendStartedAt = 0;
    }
    if (outstanding === 0) {
      stuckRecoveryInFlight = false;
      stuckDropRequested = false;
    }
  }
}

/** En skrivning väntar på sitt kvitto. Har den väntat längre än WRITE_PENDING_TIMEOUT_MS släpps sloten (sant); annars är sloten
 *  upptagen (falskt). */
function slappHangandeSkrivning(now: number): boolean {
  if (now - writePendingSince >= WRITE_PENDING_TIMEOUT_MS) {
    // Stall: släpp sloten så motorn kan fortsätta ticka (write:en får landa senare).
    writePending = false;
    bleStats.writeStallReleaseCount = (bleStats.writeStallReleaseCount ?? 0) + 1;
    if (now - lastStallWarnAt >= STUCK_WARN_INTERVAL_MS) {
      console.warn(`[BLE] writeAsync stall >${WRITE_PENDING_TIMEOUT_MS}ms — släpper sloten (icke-blockerande recovery)`);
      lastStallWarnAt = now;
    }
    return true;
  }
  return false;
}

// ── Lease-gate + ACL-outstanding-gate (delas av sendToBLE + keep-alive) ──
//
// Returnerar 'ready' = sloten är fri, write tillåten
//            'busy'  = sloten är låst (lease, writePending, ELLER outstanding ≥ tak)
//
// outstanding ≥ ACL_MAX_OUTSTANDING ⇒ host väntar på Number_Of_Completed_Packets
// från controllern innan vi släpper fram nästa write. Detta är vad som hindrar
// kärnan från att logga dropped ACL-paket samt håller fade-smoothing-takten
// jämn (ingen spike av fördröjda färgändringar när controllern hunnit ikapp).
function leaseAndDrainState(now: number): 'ready' | 'busy' {
  const drainAttached = isControllerDrainAttached();
  const outstanding = drainAttached ? getOutstandingPackets() : 0;
  noteraUtestaende(now, outstanding);

  if (writePending && !slappHangandeSkrivning(now)) return 'busy';
  if (now < slotLockedUntil) return 'busy';
  // Hård host-side ACL-gate: aldrig fler än ACL_MAX_OUTSTANDING paket ute samtidigt.
  // Bara aktiv när drain faktiskt är attached — annars degraderar vi till lease-only
  // (säkrare än att aldrig skriva när noble-internalen flyttats i en framtida build).
  if (drainAttached && outstanding >= ACL_MAX_OUTSTANDING) return 'busy';
  return 'ready';
}

/** Ta sloten för en skrivning (ljus eller keep-alive): markera skrivningen som väntande, lås sloten en lease framåt. Ger skrivningens löpnummer. */
function taSloten(now: number): number {
  writePending = true;
  writePendingSince = now;
  lastSendStartedAt = now;
  slotLockedUntil = now + slotLeaseMs;
  lastWriteTime = now;
  return ++writeSeq;
}

function recordQueuedDrop(now: number): void {
  bleStats.skipBusyCount++;
  if (writePending) {
    bleStats.skipInFlightCount++;
  } else if (now < slotLockedUntil) {
    bleStats.skipLeaseLockedCount++;
  } else if (isControllerDrainAttached() && getOutstandingPackets() >= ACL_MAX_OUTSTANDING) {
    bleStats.skipControllerBusyCount++;
  }
}

function nextDrainDelay(now: number): number {
  if (writePending) {
    const remaining = WRITE_PENDING_TIMEOUT_MS - (now - writePendingSince);
    return Math.max(1, Math.min(25, remaining));
  }
  if (now < slotLockedUntil) return Math.max(1, Math.min(25, slotLockedUntil - now));
  return 10;
}

// (10-18, skräp: förr en ny closure per armDrain-anrop - nu två återanvända funktioner)
function drainFromImmediate(): void { drainImmediate = null; drainQueuedWrite(); }
function drainFromTimer(): void { drainTimer = null; drainQueuedWrite(); }
function armDrain(delayMs = 0): void {
  if (drainTimer || drainImmediate) return;
  if (delayMs <= 0) {
    // setTimeout(...,0) klampas till 1 ms och kostar en timer-heap-insert per
    // frame (~50-66/s). setImmediate kör fortfarande off caller-stacken.
    drainImmediate = setImmediate(drainFromImmediate);
    return;
  }
  drainTimer = setTimeout(drainFromTimer, delayMs);
}


// Leveransstamplar for jamnhetsmattet (gap p90/median, 08-30). Bara ljus-skrivningar
// (drain), inte keep-alive. 1024 stamplar ~ 19 s vid 53,6/s.
const _sentAt = new Float64Array(1024);
let _sentIdx = 0, _sentN = 0;
export function getSentGapStats(): { n: number; medianMs: number; p90Ms: number; p99Ms: number; ratio: number; meanMs: number } {
  const n = Math.min(_sentN, _sentAt.length);
  if (n < 3) return { n, medianMs: 0, p90Ms: 0, p99Ms: 0, ratio: 0, meanMs: 0 };
  const gaps: number[] = [];
  let prev = _sentAt[(_sentIdx - n + _sentAt.length) % _sentAt.length];
  for (let k = 1; k < n; k++) {
    const t = _sentAt[(_sentIdx - n + k + _sentAt.length) % _sentAt.length];
    const g = t - prev; prev = t;
    if (g > 0 && g < 2000) gaps.push(g);   // hoppa over ateranslutningar
  }
  gaps.sort((a, b) => a - b);
  const q = (p: number) => gaps[Math.min(gaps.length - 1, Math.floor(p * gaps.length))];
  const med = q(0.5), p90 = q(0.9);
  const mean = gaps.reduce((a, b) => a + b, 0) / Math.max(1, gaps.length);
  return { n: gaps.length, medianMs: +med.toFixed(2), p90Ms: +p90.toFixed(2), p99Ms: +q(0.99).toFixed(2), ratio: +(p90 / med).toFixed(3), meanMs: +mean.toFixed(2) };
}

/** Ramen (färg 0..255 och ljus 0..100) till paketet i writeBuf, och senast skickat (getLastSent). */
function fyllPaketet(frame: { r: number; g: number; b: number; brightness: number }): void {
  // BLEDOM RGB-mode: brightness-byten har ingen effekt i 0x03-packet — bara
  // RGB-värdena styr ljusstyrkan. Därför MÅSTE vi pre-skala RGB med brightness.
  const scale = brightnessToScale(frame.brightness);
  const cr = (frame.r * scale + 0.5) | 0;
  const cg = (frame.g * scale + 0.5) | 0;
  const cb = (frame.b * scale + 0.5) | 0;
  const cbr = (scale * 0xff + 0.5) | 0;

  writeBuf[4] = cr; writeBuf[5] = cg; writeBuf[6] = cb;

  lastR = cr; lastG = cg; lastB = cb; lastBr = cbr;
  lastPct = frame.brightness < 0 ? 0 : frame.brightness > 100 ? 100 : frame.brightness;
}

/** Ta sloten och skriv paketet i writeBuf. Kastar skrivningen räknas felet och sloten släpps; annars mäts den synkrona tiden. */
function skrivPaketet(device: ConnectedDevice, now: number): void {
  const writeStartedAt = now;
  const seq = taSloten(now);

  const _syncT0 = performance.now();
  drainWriteStartedAt = writeStartedAt; drainWriteSeq = seq;   // läses av onDrainWriteDone (se SKRIVNINGEN UTAN SKRÄP)
  try {
    device.characteristic.write(writeBuf, true, onDrainWriteDone);
    rasterNoteWrite(_syncT0);   // write→kvitto-latens mäts mot radions raster (raster.ts)
  } catch (e: any) {
    writePending = false;
    writeFailStreak++;
    bleStats.writeFailCount++;
    console.warn(`[BLE] Write failed (${writeFailStreak}x): ${e?.message ?? e}`);
    if (queuedFull) armDrain(0);
    return;
  }
  const _syncMs = performance.now() - _syncT0;
  if (_syncMs > bleStats.writeSyncMaxMs) bleStats.writeSyncMaxMs = Math.round(_syncMs * 10) / 10;
  if (_syncMs >= 50) {
    bleStats.writeSyncSlowCount++;
    bleStats.lastStuckReason = `write-sync ${_syncMs.toFixed(1)}ms (blocking native call)`;
  }

  // (kvittot hanteras av onDrainWriteDone - se SKRIVNINGEN UTAN SKRÄP nedan)
}

function drainQueuedWrite(): void {
  if (drainRunning) return;
  const device = getDevice();
  if (!device || !queuedFull) return;

  drainRunning = true;
  try {
    const now = performance.now();
    if (leaseAndDrainState(now) === 'busy') {
      armDrain(nextDrainDelay(now));
      return;
    }

    const frame = queuedFrame;
    queuedFull = false;

    fyllPaketet(frame);
    skrivPaketet(device, now);
  } finally {
    drainRunning = false;
  }
}

// ── SKRIVNINGEN UTAN SKRÄP (2026-10-18, live-profil på lotus: drainQueuedWrite ~136 kB/s) ──
// Förr device.characteristic.writeAsync(buf, true).then(..).catch(..).finally(..): per skrivning (~125/s) ett promise i noble +
// _withDisconnectHandler (två promises, en closure, två mallsträngar, en lyssnare in/ut) + tre closures och tre promises här.
// Nu noble:s write(buf, true, callback) med EN återanvänd callback; skrivningens seq/starttid i modulvariabler (noble håller bara
// EN väntande write-callback per characteristic - onceExclusive - så den som fyrar hör alltid till senaste registrerade skrivning).
// Arbetet görs i en mikrotask som förr (.then körde aldrig synkront inne i write()). Frånkoppling mitt i en skrivning avvisade förr
// promiset; nu släpps sloten av stall-vakten (WRITE_PENDING_TIMEOUT_MS) och anslutningslogiken tar över som förut.
let drainWriteStartedAt = 0, drainWriteSeq = 0, drainWriteError: any = undefined;
function onDrainWriteDone(error?: any): void { drainWriteError = error; queueMicrotask(drainWriteSettled); }
function drainWriteSettled(): void {
  const e = drainWriteError; drainWriteError = undefined;
  if (e === undefined || e === null) {
        const writeStartedAt = drainWriteStartedAt;
        const elapsed = performance.now() - writeStartedAt;
        bleStats.sentCount++;
        _sentAt[_sentIdx] = performance.now(); _sentIdx = (_sentIdx + 1) % _sentAt.length; _sentN++;
        bleStats.writeLatMs = Math.round(elapsed * 10) / 10;
        _writeLatAvgPrecise = _writeLatAvgPrecise * 0.9 + elapsed * 0.1;
        bleStats.writeLatAvgMs = Math.round(_writeLatAvgPrecise * 10) / 10;
        if (elapsed > bleStats.writeLatMaxMs) bleStats.writeLatMaxMs = Math.round(elapsed * 10) / 10;
        if (writeFailStreak > 0) dlog(`[BLE] Write recovered after ${writeFailStreak} failures`);
        writeFailStreak = 0;
  } else {
        writeFailStreak++;
        bleStats.writeFailCount++;
        if (writeFailStreak === 1 || writeFailStreak === WRITE_FAIL_THRESHOLD) {
          console.warn(`[BLE] Write failed (${writeFailStreak}x): ${e?.message ?? e}`);
        }
  }
  // (förr .finally)
  if (drainWriteSeq === writeSeq) writePending = false;
  if (queuedFull) armDrain(nextDrainDelay(performance.now()));
}

// ── Keepalive (idle-vägen) ──
/** Keep-alive har gett upp länken: anslutningssidan (connect.ts) städar och schemalägger återanslutning. Kroken sätts av connect.ts
 *  (12-20; förr importerade protocol.ts connect.js dynamiskt = cirkelberoende). */
let lankTappad: (() => void) | null = null;
export function setLankTappad(fn: (() => void) | null): void { lankTappad = fn; }
const KEEPALIVE_MS = 200;
const KEEPALIVE_FAIL_THRESHOLD = 5;
let keepAliveTimer: ReturnType<typeof setInterval> | null = null;
let keepAliveFailCount = 0;



export function startKeepAlive(): void {
  stopKeepAlive();
  keepAliveFailCount = 0;
  lastWriteTime = performance.now();
  keepAliveTimer = setInterval(() => {
    const device = getDevice();
    if (!device) return;
    const now = performance.now();
    const elapsed = now - lastWriteTime;
    if (elapsed < KEEPALIVE_MS * 0.8) return;

    // Keep-alive följer samma lease-gate som sendToBLE.
    if (leaseAndDrainState(now) === 'busy') return;

    const buf = writeBuf;
    const seq = taSloten(now);

    device.characteristic.writeAsync(buf, true)
      .then(() => {
        bleStats.sentCount++;
        if (keepAliveFailCount > 0) {
          dlog(`[BLE] Keep-alive recovered after ${keepAliveFailCount} failures`);
          keepAliveFailCount = 0;
        }
      })
      .catch((e: any) => {
        keepAliveFailCount++;
        if (keepAliveFailCount <= 3 || keepAliveFailCount % 10 === 0) {
          console.warn(`[BLE] Keep-alive write failed (${keepAliveFailCount}x): ${e?.message ?? e}`);
        }
        if (keepAliveFailCount >= KEEPALIVE_FAIL_THRESHOLD && getDevice()) {
          console.warn(`[BLE] keep-alive failed ${keepAliveFailCount}x — link lost, marking disconnected + scheduling auto-reconnect`);
          stopKeepAlive();
          lankTappad?.();
        }
      })
      .finally(() => {
        // Släpp ENDAST writePending. slotLockedUntil styr nästa write.
        if (seq === writeSeq) writePending = false;
      });
  }, KEEPALIVE_MS);
}

export function stopKeepAlive(): void {
  if (keepAliveTimer) { clearInterval(keepAliveTimer); keepAliveTimer = null; }
}

/**
  * SYNKRON BLE-submit — lägger senaste frame i 1-slot och returnerar direkt.
  * Den separata writern (drainQueuedWrite) skriver när BLE-gaten är fri.
 */
export function sendToBLE(r: number, g: number, b: number, brightness: number): WriteResult {
  const device = getDevice();
  if (!device) return 'no-device';

  const now = performance.now();
  if (queuedFull) recordQueuedDrop(now);
  const q = queuedFrame; q.r = r; q.g = g; q.b = b; q.brightness = brightness;
  queuedFull = true;
  armDrain(0);

  return 'sent';
}

/**
 * Synkron idle-färg-uppdate — uppdaterar bara writeBuf + senast-skickat (getLastSent).
 * INGEN write triggas här. Keep-alive-loopen (200ms) bär färgen vid nästa tick.
 */
export function setIdleColor(r: number, g: number, b: number): void {
  const cr = Math.max(0, Math.min(255, r | 0));
  const cg = Math.max(0, Math.min(255, g | 0));
  const cb = Math.max(0, Math.min(255, b | 0));
  writeBuf[4] = cr; writeBuf[5] = cg; writeBuf[6] = cb;
  lastR = cr; lastG = cg; lastB = cb; lastBr = 0xff; lastPct = 100;
}

/**
 * Diagnostik för watchdogen: är en BLE-write hängande just nu, och hur gammal
 * är den? Används i frys-dumpen för att avgöra BLE kontra mic.
 */
export function getWriteDiag(): {
  writePending: boolean;
  pendingAgeMs: number;
  lastWriteAgeMs: number;
  slotLockedForMs: number;
} {
  const now = performance.now();
  return {
    writePending,
    pendingAgeMs: writePending && writePendingSince > 0 ? Math.round(now - writePendingSince) : 0,
    lastWriteAgeMs: lastWriteTime > 0 ? Math.round(now - lastWriteTime) : -1,
    slotLockedForMs: now < slotLockedUntil ? Math.round(slotLockedUntil - now) : 0,
  };
}
