/**
 * Vägarna för behörigheter: självkontrollen av rättigheter och BLE-självtestet. Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { getStorageDiagnostics } from './storage.js';

export function behorighetVagar(app: Express): void {
  // ─── Runtime permissions self-check ───
  // Frontend visar en "Setup måste köras"-banner om något saknas.
  // Detta händer typiskt när PCC packar upp release utan att köra setup-lotus.sh
  // (managed:false + runInstallOnRelease:false).
  app.get('/api/permissions', async (_req, res) => {
    const fs = await import('node:fs');
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const exec = promisify(execFile);

    const result: {
      ok: boolean;
      rfkillAccess: boolean;
      rfkillError: string | null;
      groups: string[];
      hasNetdev: boolean;
      hasBluetooth: boolean;
      hasAudio: boolean;
      uid: number;
      // Self-check additions (PCC verifierar runtime-perms efter release)
      nodeCaps: string | null;        // getcap-output på process.execPath
      hasNetRaw: boolean;             // CAP_NET_RAW i caps eller ambient
      hasNetAdmin: boolean;           // CAP_NET_ADMIN i caps eller ambient
      bluetoothdActive: boolean;      // systemctl is-active bluetooth
      bluetoothdStatus: string;       // raw output
      nobleState: string;             // 'poweredOn' | 'unknown' | ...
      storage: Array<{ name: string; path: string; writable: boolean; error: string | null }>;
      missing: string[];
      setupCommand: string;
    } = {
      ok: false,
      rfkillAccess: false,
      rfkillError: null,
      groups: [],
      hasNetdev: false,
      hasBluetooth: false,
      hasAudio: false,
      uid: process.getuid?.() ?? -1,
      nodeCaps: null,
      hasNetRaw: false,
      hasNetAdmin: false,
      bluetoothdActive: false,
      bluetoothdStatus: 'unknown',
      nobleState: 'unknown',
      storage: [],
      missing: [],
      setupCommand: (() => {
        const cfgPort = Number(process.env.PORT ?? process.env.ENGINE_PORT ?? process.env.BACKEND_PORT ?? 3050);
        const uiPort = process.env.UI_PORT ? Number(process.env.UI_PORT) : Math.max(1, cfgPort - 50);
        const core = Number(process.env.PCC_CORE ?? process.env.CPU_CORE ?? 1);
        return `sudo bash /opt/lotus-light/pi/setup-lotus.sh --port ${uiPort} --core ${core}`;
      })(),
    };

    // 1. /dev/rfkill access
    try {
      fs.accessSync('/dev/rfkill', fs.constants.R_OK | fs.constants.W_OK);
      result.rfkillAccess = true;
    } catch (e: any) {
      result.rfkillError = e?.code ?? String(e);
    }

    // 2. Supplementary groups
    try {
      const { stdout } = await exec('id', ['-Gn']);
      result.groups = stdout.trim().split(/\s+/);
    } catch {}
    result.hasNetdev    = result.groups.includes('netdev');
    result.hasBluetooth = result.groups.includes('bluetooth');
    result.hasAudio     = result.groups.includes('audio');

    // 3. Node-binary caps (getcap) + ambient caps från /proc/self/status
    try {
      const { stdout } = await exec('getcap', [process.execPath], { timeout: 1500 });
      result.nodeCaps = stdout.trim() || '(none)';
    } catch (e: any) {
      result.nodeCaps = `error: ${e?.code ?? e?.message ?? 'unknown'}`;
    }
    try {
      const status = fs.readFileSync('/proc/self/status', 'utf8');
      const ambLine = status.match(/^CapAmb:\s+([0-9a-fA-F]+)/m);
      const effLine = status.match(/^CapEff:\s+([0-9a-fA-F]+)/m);
      const ambHex = ambLine ? BigInt('0x' + ambLine[1]) : 0n;
      const effHex = effLine ? BigInt('0x' + effLine[1]) : 0n;
      const combined = ambHex | effHex;
      // CAP_NET_ADMIN = 12, CAP_NET_RAW = 13
      const CAP_NET_ADMIN = 1n << 12n;
      const CAP_NET_RAW   = 1n << 13n;
      result.hasNetAdmin = (combined & CAP_NET_ADMIN) !== 0n;
      result.hasNetRaw   = (combined & CAP_NET_RAW)   !== 0n;
    } catch {}
    // Fallback: getcap-output kan visa caps även om CapEff är tom (file caps på binär)
    if (result.nodeCaps && /cap_net_raw/i.test(result.nodeCaps))   result.hasNetRaw = true;
    if (result.nodeCaps && /cap_net_admin/i.test(result.nodeCaps)) result.hasNetAdmin = true;

    // 4. bluetoothd active
    try {
      const { stdout } = await exec('systemctl', ['is-active', 'bluetooth'], { timeout: 1500 });
      result.bluetoothdStatus = stdout.trim();
      result.bluetoothdActive = result.bluetoothdStatus === 'active';
    } catch (e: any) {
      // is-active returnerar exit-code != 0 om inte aktiv → execFile rejectar.
      // Men: i vissa PCC-miljöer saknas systemctl i PATH, eller execFile
      // timeout:ar — då får vi 'error' utan att tjänsten faktiskt är nere.
      // Behandla som okänt (verifieras senare via nobleState nedan).
      result.bluetoothdStatus = e?.stdout?.toString().trim() || (e?.code ?? 'error');
      result.bluetoothdActive = false;
    }

    // 5. noble adapter state
    try {
      const mod = await import('./ble-driver/noble-singleton.js');
      const noble: any = (mod as any).getNoble?.() ?? (mod as any).noble ?? null;
      if (noble) {
        result.nobleState = noble.state ?? noble._state ?? 'unknown';
      }
    } catch {}

    // Om noble är poweredOn så ÄR bluetoothd uppe per definition (noble kan
    // inte powera upp adaptern utan en aktiv bluetoothd-stack). Override
    // systemctl-checken som kan ha failat p.g.a. PATH/timeout i PCC-miljön.
    if (result.nobleState === 'poweredOn') {
      result.bluetoothdActive = true;
      if (!['active'].includes(result.bluetoothdStatus)) {
        result.bluetoothdStatus = 'active (inferred from noble)';
      }
    }

    // Storage write access — bannern ska även visa de faktiska katalogerna
    // som save-endpoints skriver till (PCC_DATA_DIR/PCC_CONFIG_DIR).
    result.storage = getStorageDiagnostics();

    // Missing-rapport
    for (const dir of result.storage) {
      if (!dir.writable) result.missing.push(`${dir.name} ${dir.path} (${dir.error ?? 'ej skrivbar'})`);
    }
    if (!result.rfkillAccess)    result.missing.push('/dev/rfkill (BLE)');
    if (!result.hasNetdev)       result.missing.push('netdev-grupp (BLE)');
    if (!result.hasBluetooth)    result.missing.push('bluetooth-grupp (BLE)');
    if (!result.hasAudio)        result.missing.push('audio-grupp (mic)');
    if (!result.hasNetRaw)       result.missing.push('CAP_NET_RAW (BLE HCI)');
    if (!result.hasNetAdmin)     result.missing.push('CAP_NET_ADMIN (BLE HCI)');
    if (!result.bluetoothdActive) result.missing.push(`bluetoothd (${result.bluetoothdStatus})`);
    if (result.nobleState !== 'poweredOn') result.missing.push(`noble adapter state=${result.nobleState}`);

    result.ok = result.missing.length === 0;
    res.json(result);
  });

  // ─── BLE self-test (aktivt prov) ───
  // Försöker:
  //  1. Ladda noble (lazy singleton)
  //  2. Vänta på poweredOn (max 5s)
  //  3. Köra en kort scan-start/stop (verifierar HCI-write-rättighet)
  // Returnerar steg-för-steg resultat så UI:t kan peka på exakt fel.
  app.post('/api/permissions/ble-selftest', async (_req, res) => {
    const steps: Array<{ step: string; ok: boolean; detail?: string; ms?: number }> = [];
    const t0 = Date.now();
    let noble: any = null;

    // Step 1: load noble singleton (via async loader — synkron getNoble() kastar om ej laddad)
    const s1 = Date.now();
    try {
      const mod = await import('./ble-driver/noble-singleton.js');
      const loader = (mod as any).getNobleAsync ?? (mod as any).getNoble;
      if (typeof loader !== 'function') throw new Error('noble-singleton saknar getNobleAsync/getNoble');
      noble = await loader();
      steps.push({ step: 'load-noble', ok: !!noble, ms: Date.now() - s1, detail: noble ? 'singleton ok' : 'loader returnerade null' });
      if (!noble) return res.json({ ok: false, durationMs: Date.now() - t0, steps });
    } catch (e: any) {
      steps.push({ step: 'load-noble', ok: false, ms: Date.now() - s1, detail: e?.message ?? String(e) });
      return res.json({ ok: false, durationMs: Date.now() - t0, steps });
    }

    // Step 2: wait for poweredOn (max 5s)
    const s2 = Date.now();
    const initial = noble.state ?? noble._state ?? 'unknown';
    if (initial === 'poweredOn') {
      steps.push({ step: 'wait-poweredOn', ok: true, ms: 0, detail: 'already poweredOn' });
    } else {
      const reached = await new Promise<boolean>((resolve) => {
        const timeout = setTimeout(() => resolve(false), 5000);
        const onState = (st: string) => {
          if (st === 'poweredOn') {
            clearTimeout(timeout);
            try { noble.removeListener?.('stateChange', onState); } catch {}
            resolve(true);
          }
        };
        try { noble.on?.('stateChange', onState); } catch { resolve(false); }
      });
      const stateNow = noble.state ?? noble._state ?? 'unknown';
      steps.push({
        step: 'wait-poweredOn',
        ok: reached || stateNow === 'poweredOn',
        ms: Date.now() - s2,
        detail: `state=${stateNow} (initial=${initial})`,
      });
      if (!reached && stateNow !== 'poweredOn') {
        return res.json({ ok: false, durationMs: Date.now() - t0, steps });
      }
    }

    // Step 3: scan-start/stop (verifierar HCI-write-permission)
    const s3 = Date.now();
    try {
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('scan-start timeout 2s')), 2000);
        try {
          noble.startScanning([], false, (err: any) => {
            clearTimeout(timeout);
            if (err) reject(err); else resolve();
          });
        } catch (e) { clearTimeout(timeout); reject(e); }
      });
      try { noble.stopScanning?.(); } catch {}
      steps.push({ step: 'scan-start-stop', ok: true, ms: Date.now() - s3, detail: 'HCI write ok' });
    } catch (e: any) {
      steps.push({ step: 'scan-start-stop', ok: false, ms: Date.now() - s3, detail: e?.message ?? String(e) });
      return res.json({ ok: false, durationMs: Date.now() - t0, steps });
    }

    res.json({ ok: true, durationMs: Date.now() - t0, steps });
  });
}
