/**
 * Vägarna för mätverktygen: tempominnet, profilering och felsökningsloggen.
 * Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { attachedTempoCache } from './serverTillstand.js';

export function matningVagar(app: Express): void {
  // SJALVPROFILERING (2026-09-21, stall-jakten): V8:s CPU-profiler inifran processen (inspector-sessionen), ms=5000..120000.
  // Skriver <DATA_DIR>/cpuprofile-<ts>.cpuprofile; analyseras pa PC:n (tools/tempo-facit-pc/cpuprofile_top.py). Ingen omstart.
  let _profBusy = false;
  app.post('/api/debug/cpuprofile', async (req, res) => {
    if (_profBusy) { res.status(409).json({ error: 'profilering pagar' }); return; }
    const ms = Math.max(5000, Math.min(120_000, Number(req.query.ms ?? req.body?.ms) || 30_000));
    _profBusy = true;
    try {
      const { Session } = await import('node:inspector');
      const { DATA_DIR } = await import('./storage.js');
      const fsp = await import('node:fs/promises');
      const sess = new Session(); sess.connect();
      const post = (m: string, p?: any) => new Promise<any>((ok, no) => sess.post(m, p, (e, r) => (e ? no(e) : ok(r))));
      await post('Profiler.enable'); await post('Profiler.setSamplingInterval', { interval: 500 }); await post('Profiler.start');
      const file = `${DATA_DIR}/cpuprofile-${new Date().toISOString().replace(/[:.]/g, '-')}.cpuprofile`;
      res.json({ ok: true, ms, file });
      setTimeout(async () => {
        try { const { profile } = await post('Profiler.stop'); await fsp.writeFile(file, JSON.stringify(profile)); console.log(`[debug] cpuprofile skriven: ${file}`); }
        catch (e: any) { console.log('[debug] cpuprofile FEL:', e?.message ?? e); }
        finally { try { sess.disconnect(); } catch { /* */ } _profBusy = false; }
      }, ms);
    } catch (e: any) { _profBusy = false; res.status(500).json({ error: e?.message ?? String(e) }); }
  });
  app.get('/api/debug/cpuprofile', async (req, res) => {
    const { DATA_DIR } = await import('./storage.js');
    const f = String(req.query.file ?? '');
    if (!/^cpuprofile-[0-9TZ-]+\.cpuprofile$/.test(f)) { res.status(400).json({ error: 'ogiltigt filnamn' }); return; }
    res.sendFile(`${DATA_DIR}/${f}`);
  });
  // FELSOKNINGSLOGG (2026-10-04): periodiska rader ([gc] 10 s, [raster] period, alla dlog) bara nar brytaren ar pa.
  // PUT {enabled:true|false}; motorn startar alltid tyst, galler till omstart. 88 % av engine.log var annars dessa rader.
  // record finns kvar i svaret som false (samma form som i ladan); lotus har ingen inspelare sedan 12-24.
  const _debugState = async () => { const d = await import('./debugLog.js'); return { enabled: d.isDebugEnabled(), record: false }; };
  app.get('/api/debug/verbose', async (_req, res) => res.json(await _debugState()));
  app.put('/api/debug/verbose', async (req, res) => {
    const d = await import('./debugLog.js'); d.setDebugEnabled(req.body?.enabled === true);
    const st = await _debugState();
    console.log(`[debug] felsokningslogg ${st.enabled ? 'PA' : 'AV'}`); res.json(st);
  });
  app.get('/api/tempo/cache', async (_req, res) => {
    if (!attachedTempoCache) { res.status(503).json({ error: 'ingen cache' }); return; }
    try { res.json(await attachedTempoCache.listFull()); } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }   // fran disk (tempo-minnet)
  });
}
