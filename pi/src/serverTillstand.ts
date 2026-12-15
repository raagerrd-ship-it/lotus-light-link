/**
 * Serverns tillstånd (lotus): det index.ts kopplar in efter start (motorn, mikrofonen, tempocachen, starterna) och
 * versionsuppgifterna. Vägarna (vagar*.ts) läser detta som levande bindningar. Flyttat ordagrant ur configServer.ts 12-15.
 */
import { readFileSync } from 'fs';
import type { PiLightEngine } from './piEngine.js';

export type AlsaMicModule = typeof import('./alsaMic.js');

export let attachedEngine: PiLightEngine | null = null;
export let attachedMic: AlsaMicModule | null = null;
/** Tömmer motorns cache av vilofärgen (index.ts kopplar in den); PUT /api/idle-color anropar den. */
export let invalidateIdleColorCacheFn: (() => void) | null = null;

export interface SubsystemStarters {
  startMic: () => Promise<void>;
  startSonos: () => Promise<void>;
}
export let _starters: SubsystemStarters | null = null;
export function attachSubsystemStarters(s: SubsystemStarters): void {
  _starters = s;
  console.log('[Config] subsystem starters attached');
}

// ── Profiler BORTTAGNA (2026-08-25) ──
// Dirigenten har EN global inställnings-uppsättning. TV-mode/preset-växlingen,
// per-profil-speglingen och profiles-storage är borta. dimmingGamma och
// gainCalibration är globala igen och bor i sina egna storage-nycklar.

export let attachedTempoCache: { get(k: string): any; upsert(k: string, a: string, t: string, p: any): void; appendDropEvent(k: string, a: string, t: string, ev: any): void; listFull(): Promise<any[]> } | null = null;

/** TEMPOCACHEN VID BOOT (2026-09-23, morgonagenten): attachConfigRuntime() kors forst nar mic-subsystemet startar,
 *  dvs. nar Sonos spelar. Tempocachen ar bara en lasbar tabell pa disk och finns redan vid boot - men
 *  `/api/tempo/cache` svarade 503 hela dagen efter 05:00-rebooten, sa nattjobbet/morgonagenten fick noll Pi-statistik
 *  nar de kordes om efter rebooten (2026-09-23: hela dygnsposten blev {"error": "HTTP 503"}). Cachen kopplas nu in
 *  sa fort index.ts har laddat den; attachConfigRuntime satter samma referens igen, vilket ar ofarligt. */
export function setTempoCache(tc: { get(k: string): any; upsert(k: string, a: string, t: string, p: any): void; appendDropEvent(k: string, a: string, t: string, ev: any): void; listFull(): Promise<any[]> } | null): void {
  attachedTempoCache = tc;
}

export function attachConfigRuntime(runtime: {
  engine: PiLightEngine;
  mic: AlsaMicModule;
  tempoCache?: { get(k: string): any; upsert(k: string, a: string, t: string, p: any): void; appendDropEvent(k: string, a: string, t: string, ev: any): void; listFull(): Promise<any[]> } | null;
  invalidateIdleColorCache?: () => void;
}): void {
  attachedEngine = runtime.engine;
  attachedMic = runtime.mic;
  attachedTempoCache = runtime.tempoCache ?? null;
  invalidateIdleColorCacheFn = runtime.invalidateIdleColorCache ?? null;

  // A2: cal-punkter laddas ENBART ur mic-state.json (alsaMic:s restoreMicState).
  // Den redundanta laddningen härifrån skrev över auto-kalibrerade punkter med
  // gamla gain-cal-points.json-värden vid varje boot.


  console.log('[Config] Runtime attached (engine + mic)');
}


// Version info — cached at boot.
export let SERVICE_VERSION = '1.0.0';
export let GIT_COMMIT = 'unknown';
export let GIT_COMMIT_SHORT = 'unknown';
export let GIT_BRANCH = 'unknown';
export const START_TIME = Date.now();
export let lastVersionRefreshAt = 0;
export const VERSION_REFRESH_TTL_MS = 60_000;
export let versionWarningLogged = false;

export function readVersionFileOnce(): boolean {
  const paths = [
    '/opt/lotus-light/VERSION.json',
    new URL('../VERSION.json', import.meta.url).pathname,
    new URL('../../VERSION.json', import.meta.url).pathname,
  ];
  for (const p of paths) {
    try {
      const raw = readFileSync(p, 'utf8');
      const vf = JSON.parse(raw);
      if (vf.version) {
        SERVICE_VERSION = vf.version;
        GIT_COMMIT = vf.commit ?? GIT_COMMIT;
        GIT_COMMIT_SHORT = vf.commitShort ?? (typeof vf.commit === 'string' ? vf.commit.substring(0, 7) : GIT_COMMIT_SHORT);
        GIT_BRANCH = vf.branch ?? GIT_BRANCH;
        return true;
      }
    } catch {
      // try next path
    }
  }
  return false;
}

export function refreshVersionInfo(): void {
  const now = Date.now();
  if (now - lastVersionRefreshAt < VERSION_REFRESH_TTL_MS) return;
  lastVersionRefreshAt = now;
  const ok = readVersionFileOnce();
  if (!ok && !versionWarningLogged) {
    versionWarningLogged = true;
    console.warn(`[Config] VERSION.json not found — using fallback v${SERVICE_VERSION}/${GIT_COMMIT_SHORT}`);
  }
}

readVersionFileOnce();
lastVersionRefreshAt = Date.now();

// ── Vägarnas åtkomst till motorn och mikrofonen ──
export const getEngine = () => attachedEngine;
export const getMic = () => attachedMic;
export const requireEngine = (res: any): PiLightEngine | null => {
  if (attachedEngine) return attachedEngine;
  res.status(503).json({ error: 'Engine bootar fortfarande — försök igen om en stund' });
  return null;
};
export const requireMic = (res: any): AlsaMicModule | null => {
  if (attachedMic) return attachedMic;
  res.status(503).json({ error: 'Mikrofonmodulen laddas efter BLE-init — försök igen om en stund' });
  return null;
};
