/**
 * HEARTBEAT = ENERGILAGRET (lotus). Ligger EFTER effekten: effekten lämnar pulsen (kedjan/effektHjartslag.ts) och färgen, och här läggs
 * låtens energi på: ljuset = energin × effektens puls, och sedan uttoningen. "Nej"-vägen: pa = 0 släpper effektens ljus orört förbi.
 * Ordningen varje tick:
 *   1. NIVÅN    frame.bassEnergy rakt av (låtens energi ur analysatorn).
 *   2. TYSTNAD  effektens tystnad (ljus.tyst, räknas i kedjan/effekt.ts) -> nivån 0.
 *   3. ENERGIN  ladans räkning (kedjan/energi.ts, delad med DMX sedan 12-20): spannet, pulsens dal, toppen, partiets dämpning, kurvan.
 *   4. LÄGG PÅ  energin × pulsen.
 *   5. UTTONINGEN som i ladan: upp direkt, en nådd nivå hålls UTTONING.hallMs, sedan faller ljuset med UTTONING.fallS. Sist den jämna kurvan.
 * TV-läget är en egen effekt (kedjan/effektTv.ts) som säger nej till heartbeat: då räknar blocket vidare men släpper ljuset orört.
 */
import type { HeartbeatBlock } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal } from './dirigent.js';
import type { LotusLjus } from './effekt.js';
import { Energi, B_SPAN_DB } from './energi.js';
import { Uttoning } from './uttoning.js';   // håll och fall (delad med DMX)
import { BASS_SPAN_DB } from '../audio-analyser/analyser.js';

/** ENERGIN SOM I LADAN (12-20, ägaren: "jag vill ... vara så lik dmx det går" och "kan vi inte kopiera den delen från ladan?").
 *  Räkningen ligger i den delade kedjan/energi.ts. Före 12-20: TAKET (golv 0,45, 400 ms upp, 2500 ms ner, ljus × 1,2), ett medel
 *  av basenergin som aldrig gick under golvet (backup-tagg backup/fore-en-gain-20261220; mellansteget B, ladans kurva på det långsamma taket, backup/fore-energi-c-20261220). Lotus ger varken dropläge,
 *  lyft eller golv (0): lampans golv ligger i output (cal.utGolv). */
/** UTTONINGEN EFTER ENERGIN (12-20), samma räkning som ladans (DMX kedjan/heartbeat.ts step, här för ett tal): upp direkt, en nådd
 *  nivå hålls hallMs (ladans MIN_ON_MS) och sedan faller ljuset med tidskonstanten fallS (ladans FADE_MIN_S). Utan den släpper
 *  energin på 100 ms och halvfallet blev 55-65 ms i bänken; med den 175-205 ms (före 12-20: 140-180 ms). Håll och fall är
 *  samma fil som ladans (kedjan/uttoning.ts); färg per lampa, hålltid per färgkanal och lampans gamma är ladans egna. */
export const UTTONING = { hallMs: 150, fallS: 0.25 };
/** ENERGINS LJUS: ljusLugn = lugn kväll lyser så här mycket svagare (ljuset × (1 − ljusLugn), så att det inte blir
 *  ljusare av att falla mindre). JÄMN KURVA: hystPct = minsta vändning uppåt i lampans procent (2,5 %, syns aldrig som trappsteg). */
export const LJUS = { ljusLugn: 0.15, hystPct: 2.5 };

/** PARTIET (12-20): 11-30 togs basens partinivå (frame.bassLevel) bort ur lotus (ägaren i källaren: "vi skulle ju inte bry oss om vers
 *  eller inte i lotus. bara takt och energi"). Den är tillbaka med ladans räkning, eftersom det är den som visar när låten växer
 *  (ägaren 12-20: "takten ser jag men inte om låten tex ökar i energi"). Effekten beter sig fortfarande lika i alla delar; borta är
 *  som förut sektionsdynamiken mot refrängen, förvarningen före refrängen och sektionstabellen ur låtminnet. */

export class LotusHeartbeat implements HeartbeatBlock<LotusInfo, DirigentVal, LotusLjus> {
  /** Nivån ut denna tick (diagnostiken energyForm). */
  form = 0;
  /** Nivån in i taket (ram-inspelarens kolumn shape). */
  shapeSm = 0;
  /** Effektens tystnad denna tick. */
  tyst = false;
  private readonly energi = new Energi(BASS_SPAN_DB / B_SPAN_DB);
  /** Taket som ljusvågen har nått (v5): vågen tonar upp till taket över slagets halva stigtid, ner följer den taket direkt. */
  private _takV = 0;
  /** Uttoningen: nivån ljuset har nått, och när (visningstid, ms). */
  private readonly _ut = new Uttoning(new Float64Array(1));
  private _visT = NaN; private _formUt = -1; private _hDir = 0;   // jämna kurvan (j1): senaste visning, ljuset ut, riktningen

  /** Ny session (play/anslutning). */
  nollstallSession(): void { this._formUt = -1; this._hDir = 0; this._ut.nolla(0); }
  steg(ljus: LotusLjus, pa: number, info: LotusInfo, _val: DirigentVal): LotusLjus {
    const cal = info.cal;
    // ── 1-2. NIVÅN som taket ska följa, och TYSTNADEN (rumsbrus -> nivån 0) ──
    const tyst = ljus.tyst;
    this.tyst = tyst;
    const _f = info.frame;
    // Låtens energi rakt ur analysatorn (frame.bassEnergy, 0..1 mot frasens tak; 0 i tystnad). Formen gör energin (kedjan/energi.ts).
    const raw = _f && !tyst ? _f.bassEnergy : 0;
    const ceil = raw < 0 ? 0 : raw > 1 ? 1 : raw;
    this.shapeSm = ceil;
    const tickMs = info.tickMs || 18;
    // VREDET (cal.mjukhet 0..1): över 0,5 mot lugn kväll (lugn = 0..1).
    const mj = Math.max(0, Math.min(1, +(cal.mjukhet ?? 0.5))), lugn = Math.max(0, 2 * mj - 1);
    // ── 3. ENERGIN ur ladans räkning (kedjan/energi.ts): basenergin över sin dal, mot toppen, dämpad av partiets nivå, i kurvan.
    // Inget dropläge, inget lyft och inget golv i lotus. Lugn kväll lyser LJUS.ljusLugn svagare.
    let tak = Math.max(0.001, this.energi.steg(ceil, ceil, _f ? _f.bassLevel ?? 1 : 1, tickMs / 1000, 0, 0, 0) * (1 - LJUS.ljusLugn * lugn));
    if (tak > 1) tak = 1; else if (tak < 0) tak = 0;
    const t = info.visasMs, H = ljus.H;
    // LJUS = ENERGIN × PULSEN i varje tick. Fade-in har vågen, inte taket (ägaren 12-01: "taket skall inte ha det. utan ljusvågen"):
    // stiger taket tonar ljuset upp till det över slagets halva stigtid, ner direkt.
    if (!(this._takV > 0) || tak <= this._takV) this._takV = tak; else this._takV += (tak - this._takV) * Math.min(1, tickMs / Math.max(1, H / 2));
    let form = this._takV * ljus.puls;
    // ── 5. UTTONINGEN (som i ladan): upp direkt, håll, sedan fall. Tystnad släcker direkt (släck är släck).
    if (tyst) {
      form = 0;
      this._ut.nolla(0);
    } else {
      const fall = this._ut.fall(0, t, UTTONING.hallMs, Math.exp(-(tickMs / 1000) / UTTONING.fallS));
      if (form >= fall) this._ut.upp(0, t, form);
      else {
        this._ut.niva[0] = fall;
        form = fall;
      }
    }
    // JÄMN KURVA (jokern j1). 1) Samma visningsögonblick = samma ljus (a3b del C): två ticks för samma paket fick förut olika
    // övergångsvikt/slag och fladdrade 1 enhet mitt i en stigning (47, 46). 2) Riktningsspärren (a2 D1): samma riktning följs direkt,
    // en vändning först när den är minst LJUS.hystPct procent; toppar och dalar ligger kvar exakt. Tystnad och 0 går rakt igenom.
    if (!tyst && this._formUt >= 0 && Math.abs(t - this._visT) < 1) form = this._formUt;
    else if (tyst || this._formUt < 0 || form <= 0) this._hDir = 0;
    else {
      const d = form - this._formUt;
      if (d !== 0) {
        const sg = d > 0 ? 1 : -1;
        // Bara vändningar UPPÅT spärras (12-01): toppens fall släpps direkt, annars stod ljuset still efter toppen och föll sedan
        // ett snäpp (flimmer i lugn kvälls långsamma fall, ägaren: "lotus flimrar lite").
        if (sg === this._hDir || sg < 0 || Math.abs(d) * 95 >= LJUS.hystPct) this._hDir = sg; else form = this._formUt;
      }
    }
    this._visT = t; this._formUt = form;

    // LÄGG PÅ: pa = 1 ger taket × pulsen; pa = 0 släpper effektens ljus orört förbi.
    const f = ljus.form * (1 - pa) + pa * form;
    ljus.form = f; this.form = f;
    return ljus;
  }
}
