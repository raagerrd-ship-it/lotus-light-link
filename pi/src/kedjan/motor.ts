/**
 * MOTOR (ägarens ritningar 2026-11-29): ramen runt hela kedjan. Den kör blocken i ritningens ordning och räknar själv
 * ingenting - ingen utjämning, inget fönster, ingen tystnadsgrind, inga lampdetaljer.
 *
 *   INPUT → GRUNDANALYS → SNABB ──────────────→ EFFEKT → HEARTBEAT → OUTPUT
 *                       └→ LÅNGSAM → DIRIGENT ↗        └── "Nej" ──↗
 *                              (prickat: effekten läser även den långsamma informationen)
 *
 * Analysatorn (Grund, Snabb, Långsam) är den delade analysatorfilen; den körs i INPUT-blockets takt (lotus: alsaMic per band-ram,
 * DMX: audio.ts per hopp) och lämnar FULL information om låten i `info`. Motorn skickar `info` oförändrad till dirigenten och
 * effekten. Effekten lämnar ljuset och om heartbeat ska verka (1 = på, 0 = Nej-vägen förbi, däremellan glidning när dirigenten
 * byter effekt). Heartbeat får alltid ljuset, även på Nej-vägen, så att den kan ta över utan hopp; vid 0 släpper den igenom det
 * orört. Output gör om ljuset till lampor.
 *
 * Filen är GENERELL (inga lotus- eller DMX-detaljer) så att den kan delas mellan repona som analysatorn: varje repo ger sina
 * egna block. Typerna: I = information (analysatorns frame + det INPUT ger), V = dirigentens val, L = ljuset.
 */

/** INPUT: mikrofonen/aux genom analysatorn. null = ingen information denna tick (motorn gör då ingenting). */
export interface InputBlock<I> {
  las(): I | null;
}

/** DIRIGENT: läser den långsamma informationen och väljer effekt. */
export interface DirigentBlock<I, V> {
  valj(info: I): V;
}

/** Effektens ut: ljuset och heartbeat (1 = på, 0 = av/"Nej", däremellan andel). */
export interface EffektUt<L> {
  ljus: L;
  heartbeat: number;
}

/** EFFEKT: gör ljus av informationen (snabb + långsam) enligt dirigentens val. */
export interface EffektBlock<I, V, L> {
  steg(info: I, val: V): EffektUt<L>;
}

/** HEARTBEAT: efter effekten. pa = effektens heartbeat (0 = släpp igenom orört). */
export interface HeartbeatBlock<I, V, L> {
  steg(ljus: L, pa: number, info: I, val: V): L;
}

/** OUTPUT: ljuset till lamporna (golv, lampfysik, strobeskydd, sändning). */
export interface OutputBlock<I, L> {
  steg(ljus: L, info: I): void;
}

export class Motor<I, V, L> {
  constructor(
    readonly input: InputBlock<I>,
    readonly dirigent: DirigentBlock<I, V>,
    readonly effekt: EffektBlock<I, V, L>,
    readonly heartbeat: HeartbeatBlock<I, V, L>,
    readonly output: OutputBlock<I, L>,
  ) {}

  /** En tick genom hela kedjan. false = INPUT hade ingen information. */
  tick(): boolean {
    const info = this.input.las();
    if (info === null) return false;
    const val = this.dirigent.valj(info);
    const ut = this.effekt.steg(info, val);
    const ljus = this.heartbeat.steg(ut.ljus, ut.heartbeat, info, val);
    this.output.steg(ljus, info);
    return true;
  }
}
