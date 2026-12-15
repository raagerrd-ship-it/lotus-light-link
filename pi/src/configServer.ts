/**
 * Config server — Express API for mobile configuration.
 * API-only — the web UI is served by a separate frontend process.
 */

import express from 'express';
import { behorighetVagar } from './vagarBehorighet.js';
import { matningVagar } from './vagarMatning.js';
import { statusVagar } from './vagarStatus.js';
import { bleVagar } from './vagarBle.js';
import { installningVagar } from './vagarInstallningar.js';
import { uppdateringVagar } from './vagarUppdatering.js';
// lightRecorder borttaget (2026-06-02): inspelning/offline-playback avvecklad.

// Det index.ts kopplar in efter start (tillståndet ligger i serverTillstand.ts och vagarMatning.ts).
export { attachSubsystemStarters, setTempoCache, attachConfigRuntime, type SubsystemStarters } from './serverTillstand.js';
export { setCaptureToggle, takeManualCapture } from './vagarMatning.js';

/** Startar servern. Vägarna ligger efter ansvar i vagar*.ts. */
export function startConfigServer(port = 3050): void {
  const app = express();
  app.use(express.json());

  app.use((_req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Content-Type');
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    if (_req.method === 'OPTIONS') { res.sendStatus(204); return; }
    next();
  });

  behorighetVagar(app);
  matningVagar(app);
  statusVagar(app);
  bleVagar(app);
  installningVagar(app);
  uppdateringVagar(app);

  // API-only mode — frontend is served by a separate process
  app.get('/', (_req, res) => {
    res.redirect('/api/status');
  });

  app.listen(port, () => {
    console.log(`[Config] Server listening on :${port}`);
  });
}
