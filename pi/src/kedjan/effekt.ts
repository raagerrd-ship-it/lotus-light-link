/**
 * EFFEKT (lotus, 2026-12-01; ägaren: "skulle vi ju egentligen aktivera den i lotus och effekten mest bara sätta färg?" - "Kör").
 * Effekten lämnar sitt FULLA ljus (form = 1). Ljusstyrkan (låtens energi och slaget) läggs på efter effekten, i heartbeat-blocket
 * (kedjan/heartbeat.ts = energilagret). Färgen ligger i dag i output och ska flyttas hit (LAGET.md, lotus resterande flyttar).
 */
import type { EffektBlock, EffektUt } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal, EffektVal, Nyckel } from './dirigent.js';

/** Ljuset genom lotus-kedjan: formen 0..1, effektens tystnad (output låter färg-tilten vila i tystnad) och hur stor del av ljuset
 *  som går med takten (taktens vikt 0..1; heartbeatets fall väljs ur den). */
/** form = effektens fulla ljus (0..1, utan låtens energi), energi = låtens energi just nu (0..1), som HEARTBEAT lägger på. */
/** varm = effektens färgtilt (−1..1, 0 = ingen): output skalar rött med 1 + varm och blått med 1 − varm (utom i tystnad). */
export interface LotusLjus { form: number; energi: number; tyst: boolean; takt: number; varm: number }

/** Takten räknas som säker efter ms i följd låst med tempot inom andel (12-14, ägaren: fladder "mellan att den inte visste takten
 *  till att den visste den"; mätt efter ett låtbyte: låst/olåst 12 gånger och tempot 86-150 BPM på 30 s). */
export const TAKT_SAKER = { ms: 2000, andel: 0.05 };
/** Färgtiltens utjämning av basandelen (ms, 12-14, ägaren: rött hoppade 5-10 steg per paket med basandelen). */
const TILT_MS = 1000;

/** NYCKELN TAKT: analysatorns klocka låst (info.takt) i TAKT_SAKER.ms i följd med tempot inom TAKT_SAKER.andel. Släpper direkt. */
function taktNyckel(): Nyckel<LotusInfo> {
  let sedan = NaN, bpm = 0;
  return { namn: 'takt', villkor(info: LotusInfo): boolean {
    if (!info.takt) { sedan = NaN; return false; }
    if (!(sedan === sedan) || Math.abs(info.bpm - bpm) > TAKT_SAKER.andel * bpm) { sedan = info.visasMs; bpm = info.bpm; }
    return info.visasMs - sedan >= TAKT_SAKER.ms;
  } };
}

/**
 * LOTUS EFFEKTER - listan dirigenten väljer ur. Bara HJARTSLAG (reserven, tom knippa) sedan 12-01 (ägaren: "denna lyser ju snyggare
 * än de andra två", "gör hjärtslag till vanliga och ta bort glöd", och sedan ja till att andning och nivå också tas bort). Den klarar
 * själv både takt (klockans slag) och ingen takt (bara ljudet). Borta: REFRANG (11-29), GLÖD, ANDNING och NIVA (12-01).
 */
export type LotusEffektNamn = 'hjartslag';
export const LOTUS_EFFEKTER: ReadonlyArray<EffektVal<LotusInfo> & { namn: LotusEffektNamn }> = [
  { namn: 'hjartslag', knippa: [taktNyckel()] },   // med klockans slag (nyckeln takt)
  { namn: 'hjartslag', knippa: [] },                // reserven: bara ljudet
];

export class LotusEffekt implements EffektBlock<LotusInfo, DirigentVal, LotusLjus> {
  private readonly ut: EffektUt<LotusLjus> = { ljus: { form: 1, energi: 0, tyst: false, takt: 0, varm: 0 }, heartbeat: 1 };
  private _basSm = NaN;
  /** Fullt ljus, heartbeat på, och färgtilten. energi, tyst och takt fylls i av heartbeat-blocket. */
  steg(info: LotusInfo, _val: DirigentVal): EffektUt<LotusLjus> {
    const ut = this.ut;
    ut.ljus.form = 1; ut.heartbeat = 1;
    // FÄRG-TILT på spektralbalansen (aldrig ljusstyrka): bas-tung mix → varmare, diskant-tung → svalare. Basandelen utjämnad.
    const bs = info.bands.bassShare ?? 0.5;
    this._basSm = this._basSm === this._basSm ? this._basSm + (bs - this._basSm) * Math.min(1, info.tickMs / TILT_MS) : bs;
    const tilt = info.cal.colorSpectralTilt;
    ut.ljus.varm = tilt > 0 ? (this._basSm * 2 - 1) * tilt : 0;
    return ut;
  }
}
