/**
 * Vägarna för mätverktygen: snuttar och facit från PC:n, profilering och felsökningsloggen.
 * Flyttat ordagrant ur configServer.ts 12-15.
 */
import type { Express } from 'express';
import { readFileSync, readdirSync, existsSync, unlinkSync } from 'fs';
import { DATA_DIR } from './storage.js';
import { attachedEngine, attachedTempoCache } from './serverTillstand.js';

/** Snuttar for PC-facit: <DATA_DIR>/snippets/<key med | -> __>.wav + .json */
export const SNIPPET_DIR = DATA_DIR + '/snippets';
export const snippetFile = (id: string) => SNIPPET_DIR + '/' + id.replace(/\|/g, '__').replace(/#/g, '_');

export function matningVagar(app: Express): void {
  // ── FACIT FRAN PC:N (09-19) ── PC:n HAMTAR snuttar och skriver facit tillbaka: inga portar att
  // oppna, ingen PC-adress pa Pi:n. Snutten ar 30 s @48 kHz (samma ljud som analysatorn), raderas
  // nar facit kommit. Se tools/tempo-facit-pc/ och index.ts (schemalaggning vid latbyte).
  app.get('/api/tempo/snippets', (_req, res) => {
    try {
      if (!existsSync(SNIPPET_DIR)) { res.json([]); return; }
      const rows = readdirSync(SNIPPET_DIR).filter((f) => f.endsWith('.json') && !f.endsWith('.events.json')).map((f) => {
        try { return JSON.parse(readFileSync(SNIPPET_DIR + '/' + f, 'utf8')); } catch { return null; }
      }).filter(Boolean);
      res.json(rows);
    } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
  });
  app.get('/api/tempo/events', (req, res) => {
    const id = String(req.query.key ?? '');
    if (!/^[a-z0-9|#]+$/.test(id)) { res.status(400).json({ error: 'ogiltig key' }); return; }
    const p = snippetFile(id) + '.events.json';
    if (!existsSync(p)) { res.status(404).json({ error: 'ingen handelselogg' }); return; }
    try { res.json(JSON.parse(readFileSync(p, 'utf8'))); } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
  });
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
  // PUT {enabled:true|false}; motorn startar med LOTUS_DEBUG, galler till omstart. 88 % av engine.log var annars dessa rader.
  // record finns kvar i svaret som false (samma form som i ladan); lotus har ingen inspelare sedan 12-24.
  const _debugState = async () => { const d = await import('./debugLog.js'); return { enabled: d.isDebugEnabled(), record: false }; };
  app.get('/api/debug/verbose', async (_req, res) => res.json(await _debugState()));
  app.put('/api/debug/verbose', async (req, res) => {
    const d = await import('./debugLog.js'); d.setDebugEnabled(req.body?.enabled === true);
    const st = await _debugState();
    console.log(`[debug] felsokningslogg ${st.enabled ? 'PA' : 'AV'}`); res.json(st);
  });
  app.get('/api/tempo/snippet', (req, res) => {
    const key = String(req.query.key ?? '');
    if (!/^[a-z0-9|#]+$/.test(key)) { res.status(400).json({ error: 'ogiltig key' }); return; }
    const p = snippetFile(key) + '.wav';
    if (!existsSync(p)) { res.status(404).json({ error: 'ingen snutt' }); return; }
    res.setHeader('Content-Type', 'audio/wav');
    res.sendFile(p);
  });
  app.put('/api/tempo/facit', async (req, res) => {
    try {
      const b = req.body || {}; const id = String(b.id ?? b.key ?? ''); const key = String(b.key ?? id.split('#')[0]); const bpm = Number(b.bpm) || 0;
      const kind = String(b.kind ?? 'tempo');
      if (!/^[a-z0-9|#]+$/.test(id) || !/^[a-z0-9|]+$/.test(key) || !attachedTempoCache) { res.status(400).json({ error: 'ogiltig key eller ingen cache' }); return; }
      const { foldCatalogBpm } = await import('./tempoLookup.js');
      const artist = String(b.artist ?? ''), title = String(b.title ?? ''), method = String(b.method ?? 'pc');
      // PC-ANALYSEN (09-19) utover tempot: slagfas (kick/puls mot PC:ns slag), nivakorrelation med lag,
      // onset-precision, dropdom och deskriptorer. Allt i raden under `pc`; dropdomar samlas i `dropEvents`.
      const analysis = (b.analysis && typeof b.analysis === 'object') ? b.analysis : undefined;
      if (kind === 'drop') {
        attachedTempoCache.appendDropEvent(key, artist, title, { at: Date.now(), id, ...(analysis?.drop ?? {}), phase: analysis?.phase ?? null });   // de 20 senaste, se tempoLookup
        console.log(`[tempo] PC-dropdom for "${artist} - ${title}": ${JSON.stringify(analysis?.drop ?? {}).slice(0, 160)}`);
      } else if (bpm > 40 && bpm < 300) {
        // Pi-cachen ar telemetri, inte korpus: PC:ns onset-tidslistor (~300 tal/lat) och sektionssegment ligger i corpus/ pa PC:n.
        if (analysis && typeof analysis === 'object') { if (analysis.onset && typeof analysis.onset === 'object') delete analysis.onset.timesS; if (analysis.sections && typeof analysis.sections === 'object') delete analysis.sections.segments; }
        attachedTempoCache.upsert(key, artist, title, { bpm: foldCatalogBpm(bpm), rawBpm: bpm, source: 'pc:' + method, pcConf: Number(b.conf) || 0, candidates: Array.isArray(b.candidates) ? b.candidates.slice(0, 5) : undefined, at: Date.now(), artist, title, ...(analysis ? { pc: analysis, pcAt: Date.now() } : {}) });
        try { (attachedEngine as any)?.setMetaTempo?.(foldCatalogBpm(bpm), 'pc:' + method, artist, title); } catch { /* motorn far aldrig falla pa facit */ }
        console.log(`[tempo] PC-facit ${bpm.toFixed(1)} (${method}, conf ${Number(b.conf) || 0}) for "${artist} - ${title}"${analysis?.phase ? ` | kick ${analysis.phase.kick?.medianMs ?? '-'} ms puls ${analysis.phase.pulse?.medianMs ?? '-'} ms` : ''}${analysis?.level ? ` | niva lag ${analysis.level.lagMs ?? '-'} ms r ${analysis.level.r ?? '-'}` : ''}`);
      } else {
        attachedTempoCache.upsert(key, artist, title, { bpm: 0, source: 'pc:ingen', at: Date.now(), artist, title, ...(analysis ? { pc: analysis, pcAt: Date.now() } : {}) });
        console.log(`[tempo] PC-facit: inget tempo for "${artist} - ${title}"`);
      }
      for (const ext of ['.wav', '.json', '.events.json']) { try { unlinkSync(snippetFile(id) + ext); } catch { /* redan borta */ } }
      res.json({ ok: true });
    } catch (e: any) { res.status(500).json({ ok: false, error: e?.message ?? String(e) }); }
  });
  app.get('/api/tempo/cache', async (_req, res) => {
    if (!attachedTempoCache) { res.status(503).json({ error: 'ingen cache' }); return; }
    try { res.json(await attachedTempoCache.listFull()); } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }   // fran disk (tempo-minnet)
  });
}
