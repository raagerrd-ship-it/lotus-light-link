/**
 * EFFEKT (lotus, 2026-12-01; ägaren: "skulle vi ju egentligen aktivera den i lotus och effekten mest bara sätta färg?" - "Kör").
 * Effekten lämnar sitt FULLA ljus (form = 1). Ljusstyrkan (låtens energi och slaget) läggs på efter effekten, i heartbeat-blocket
 * (kedjan/heartbeat.ts = energilagret). Färgen ligger i dag i output och ska flyttas hit (LAGET.md, lotus resterande flyttar).
 */
import type { EffektBlock, EffektUt } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal, EffektVal } from './dirigent.js';

/** Ljuset genom lotus-kedjan: formen 0..1, effektens tystnad (output låter färg-tilten vila i tystnad) och hur stor del av ljuset
 *  som går med takten (taktens vikt 0..1; heartbeatets fall väljs ur den). */
/** form = effektens fulla ljus (0..1, utan låtens energi), energi = låtens energi just nu (0..1), som HEARTBEAT lägger på. */
export interface LotusLjus { form: number; energi: number; tyst: boolean; takt: number }

/**
 * LOTUS EFFEKTER - listan dirigenten väljer ur. Bara HJARTSLAG (reserven, tom knippa) sedan 12-01 (ägaren: "denna lyser ju snyggare
 * än de andra två", "gör hjärtslag till vanliga och ta bort glöd", och sedan ja till att andning och nivå också tas bort). Den klarar
 * själv både takt (klockans slag) och ingen takt (bara ljudet). Borta: REFRANG (11-29), GLÖD, ANDNING och NIVA (12-01).
 */
export type LotusEffektNamn = 'hjartslag';
export const LOTUS_EFFEKTER: ReadonlyArray<EffektVal<LotusInfo> & { namn: LotusEffektNamn }> = [
  { namn: 'hjartslag', knippa: [] },
];

export class LotusEffekt implements EffektBlock<LotusInfo, DirigentVal, LotusLjus> {
  private readonly ut: EffektUt<LotusLjus> = { ljus: { form: 1, energi: 0, tyst: false, takt: 0 }, heartbeat: 1 };
  /** Fullt ljus, heartbeat på. energi, tyst och takt fylls i av heartbeat-blocket. */
  steg(_info: LotusInfo, _val: DirigentVal): EffektUt<LotusLjus> {
    const ut = this.ut;
    ut.ljus.form = 1; ut.heartbeat = 1;
    return ut;
  }
}
