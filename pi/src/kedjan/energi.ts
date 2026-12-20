/**
 * ENERGILAGRETS RÄKNING (delad lotus + DMX, 2026-12-20; ägaren om lotus mot ladan: "kan vi inte kopiera den delen från ladan?").
 * Flyttad ordagrant ur DMX effects.ts stepEnergy. Analysatorn MÄTER (frame.bassEnergy mot frasen, frame.bassEnergyShort mot takten,
 * frame.bassLevel = partiets bastak mot refrängens); här är LJUSETS FORM av den mätningen, en faktor 0..1 som systemet lägger på sitt ljus:
 *   SPANNET   analysatorn mäter basens nivå över BASS_SPAN_DB under taket; ljuset använder de översta B_SPAN_DB (24 = bäst i bänken och
 *             på kontrollmängden 11-11; riggen mörknar i baslösa partier).
 *   DALEN     pulsens dal följer fältet direkt ner och är tillbaka på B_LO_S: ljuset visar hur långt över sin senaste dal basen är, så
 *             varje bastryck svänger över skalan och släpper när basen ligger kvar. Minst B_MIN_SPAN av skalan (ladan 11-07: godkänt;
 *             aldrig kortare än 0,25 s).
 *   TOPPEN    e / E_TOP (klampat till 1): starka partier når full energi och kurvan dämpar allt under (ladan 10-09).
 *   UTTONING  upp direkt, ner E_RELEASE_MS.
 *   PARTIET   ljuset x (1 - B_PART_DIM x (1 - bassLevel)): en vers med svagare bas lyser svagare med samma relativa slag (ägaren 10-12:
 *             "sänka taket beroende på var i låten man är"). Nivån byts bara MELLAN pulserna (under B_PART_AT): ett byte mitt i en puls
 *             flyttar ljusets topp. Dropläget dämpar inte.
 *   KURVAN    upphöjd till B_CURVE (3; förr 10 = nästan av/på). golv = systemets lägsta nivå.
 * Dropläget (dropW: 1 medan dropens lyft bär, tonar ut med fallet: ljuset följer då TAKTENS skala) och lyftet (drop och minidrop
 * släpper energin) är anroparens: ett system utan dem ger 0.
 */
export const E_RELEASE_MS = 100;
export const E_TOP = 0.95;
export const B_CURVE = 3, B_LO_S = 0.25, B_MIN_SPAN = 0.25;
export const B_PART_DIM = 0.7, B_PART_AT = 0.5;
export const B_SPAN_DB = 24;

export class Energi {
  /** Basens puls efter dal, topp och uttoning (0..1), före partiet och kurvan. */
  eBass = 0;
  private bLo = 0; private bPart = 1;
  /** spanK = analysatorns BASS_SPAN_DB / B_SPAN_DB. */
  constructor(private readonly spanK: number) {}

  /** En ruta. dtSec = tiden sedan förra rutan. Ger energin 0..1 (bara dämpning: aldrig över 1). */
  steg(bassEnergy: number, bassEnergyShort: number, bassLevel: number, dtSec: number, dropW: number, golv: number, lift: number): number {
    let eb = 1 - (1 - bassEnergy) * this.spanK; if (!(eb > 0)) eb = 0;   // ljusets spann ur mätningens
    if (dropW > 0) { let es = 1 - (1 - bassEnergyShort) * this.spanK; if (!(es > 0)) es = 0; eb += (es - eb) * dropW; }
    this.bLo = eb < this.bLo ? eb : this.bLo + (eb - this.bLo) * Math.min(1, dtSec / B_LO_S);
    { const sp = 1 - this.bLo > B_MIN_SPAN ? 1 - this.bLo : B_MIN_SPAN; eb = 1 - (1 - eb) / sp; if (!(eb > 0)) eb = 0; }
    eb = eb >= E_TOP ? 1 : eb / E_TOP;
    this.eBass = eb > this.eBass ? eb : this.eBass + (eb - this.eBass) * (1 - Math.exp(-dtSec * 1000 / E_RELEASE_MS));
    if (this.eBass < B_PART_AT) this.bPart = bassLevel;
    const part = 1 - B_PART_DIM * (1 - this.bPart) * (1 - dropW);
    return Math.min(1, Math.max(part * (golv + (1 - golv) * Math.pow(this.eBass, B_CURVE)), lift));
  }
}
