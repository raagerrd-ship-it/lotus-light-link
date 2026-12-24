/** ANALYSATORPROFIL — LOTUS. Bara det som skiljer systemen; de gemensamma värdena ligger i analyserProfileBas.ts (samma fil i båda repona). */
import { BAS, type AnalyserProfile } from './analyserProfileBas.js';
export type { AnalyserProfile };

export const PROFILE: AnalyserProfile = {
  envPrefix: 'LOTUS_',
  latgransUrLjudet: false,   // ritningen steg 12: låtgränsen kommer från Sonos (alsaMic hintAnalyserTrackChange), som förr
  ...BAS,
};
