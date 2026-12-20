/**
 * HEARTBEAT = ENERGILAGRET (lotus). Ligger EFTER effekten: effekten lämnar pulsen (kedjan/effektHjartslag.ts) och färgen, och här läggs
 * låtens energi på: ljuset = TAKET × effektens puls. "Nej"-vägen: pa = 0 släpper effektens ljus orört förbi.
 * Ordningen varje tick:
 *   1. NIVÅN    frame.bassEnergy rakt av (låtens energi ur analysatorn).
 *   2. TYSTNAD  effektens tystnad (ljus.tyst, räknas i kedjan/effekt.ts) -> nivån 0.
 *   3. TAKET    följer nivån i ETT steg (TAKET): upp över uppMs, ner över nerMs. Takets höjd ur ladans spann, topp, kurva och
 *               partidämpning (kedjan/energi.ts, 12-20).
 *   4. LÄGG PÅ  taket × pulsen, och den jämna kurvan.
 * TV-läget är en egen effekt (kedjan/effektTv.ts) som säger nej till heartbeat: då räknar blocket vidare men släpper ljuset orört.
 */
import type { HeartbeatBlock } from './motor.js';
import type { LotusInfo } from './input.js';
import type { DirigentVal } from './dirigent.js';
import type { LotusLjus } from './effekt.js';
import { B_SPAN_DB, E_TOP, B_CURVE, B_PART_DIM } from './energi.js';
import { BASS_SPAN_DB } from '../audio-analyser/analyser.js';

/** TAKET (musik): följer frame.bassEnergy i ETT steg (12-15; förr fyra steg i rad: basens utjämning, formens utjämning,
 *  attack/släpp och takets fall). uppMs = hur fort taket följer uppåt: 400 ms gör att taket lägger sig på basens medelnivå och inte
 *  på varje kicks topp. nerMs = takets fall. TIDERNA är lotus egna (fallet efter ett slag och nedtoningen står kvar).
 *  TAKETS HÖJD SOM I LADAN (12-20, ägaren: "takten ser jag men inte om låten tex ökar i energi", "så lik dmx det går", valet
 *  "B: ladans kurva, lotus fall"): medlet går genom ladans spann (de översta B_SPAN_DB), topp (E_TOP) och kurva (B_CURVE), och
 *  partiets nivå (frame.bassLevel, samma tider) dämpar med B_PART_DIM. Talen ligger i den delade kedjan/energi.ts. Ladans dal och
 *  100 ms-uttoning per bastryck är inte med: de tredubblade fallets fart i bänken (halvfall 170 -> 55 ms). Före 12-20: golv 0,45
 *  och ljus × 1,2 (backup-tagg backup/fore-energi-b-20261220). */
export const TAKET = { uppMs: 400, nerMs: 2500 };
/** TAKETS LJUS: ljusLugn = lugn kväll lyser så här mycket svagare (ljuset × (1 − ljusLugn), så att det inte blir
 *  ljusare av att falla mindre). JÄMN KURVA: hystPct = minsta vändning uppåt i lampans procent (2,5 %, syns aldrig som trappsteg). */
export const LJUS = { ljusLugn: 0.15, hystPct: 2.5 };

/** LÅTENS DELAR: effekten beter sig lika i alla delar (ägaren 11-30 i källaren: "i källaren behöver effekten inte köra refräng").
 *  Basens partinivå (frame.bassLevel) togs bort 11-30 ("vi skulle ju inte bry oss om vers eller inte i lotus. bara takt och energi")
 *  och är tillbaka 12-20 som dämpning av taket, eftersom det är den som visar när låten växer. Borta som förut: sektionsdynamiken
 *  mot refrängen (sectionLevelVsHighDb), förvarningen före refrängen (expectHighInMs) och sektionstabellen ur låtminnet. */

export class LotusHeartbeat implements HeartbeatBlock<LotusInfo, DirigentVal, LotusLjus> {
  /** Nivån ut denna tick (diagnostiken energyForm). */
  form = 0;
  /** Nivån in i taket (ram-inspelarens kolumn shape). */
  shapeSm = 0;
  /** Effektens tystnad denna tick. */
  tyst = false;
  private _ceilMedel = 0;
  /** Partiets nivå (frame.bassLevel) i takets tider. */
  private _partMedel = 1;
  /** Taket som ljusvågen har nått (v5): vågen tonar upp till taket över slagets halva stigtid, ner följer den taket direkt. */
  private _takV = 0;
  private _visT = NaN; private _formUt = -1; private _hDir = 0;   // jämna kurvan (j1): senaste visning, ljuset ut, riktningen

  /** Ny session (play/anslutning). */
  nollstallSession(): void { this._formUt = -1; this._hDir = 0; }
  steg(ljus: LotusLjus, pa: number, info: LotusInfo, _val: DirigentVal): LotusLjus {
    const cal = info.cal;
    // ── 1-2. NIVÅN som taket ska följa, och TYSTNADEN (rumsbrus -> nivån 0) ──
    const tyst = ljus.tyst;
    this.tyst = tyst;
    const _f = info.frame;
    // Låtens energi rakt ur analysatorn (frame.bassEnergy, 0..1 mot frasens tak; 0 i tystnad). All följning gör TAKET.
    const raw = _f && !tyst ? _f.bassEnergy : 0;
    const ceil = raw < 0 ? 0 : raw > 1 ? 1 : raw;
    this.shapeSm = ceil;
    const tickMs = info.tickMs || 18;
    // VREDET (cal.mjukhet 0..1): över 0,5 mot lugn kväll (lugn = 0..1).
    const mj = Math.max(0, Math.min(1, +(cal.mjukhet ?? 0.5))), lugn = Math.max(0, 2 * mj - 1);
    // ── 4. TAKET FÖLJER LÅTENS ENERGI (ägaren 11-30: "jag vill ju att taket skall följa låtens energi"; 12-01: taket "sjunker sedan
    // sakta över flera sekunder. Nästa är hur lampan lyser och formar vågen"). ETT steg (12-15): upp över TAKET.uppMs,
    // ner över TAKET.nerMs. Ingen sektionsdynamik (11-30), ingen ettans accent och inget lyft av uppbyggnaden (12-15).
    { const c = this._ceilMedel;
      if (c <= 0) this._ceilMedel = ceil;
      else this._ceilMedel = c + (ceil - c) * (ceil >= c ? 1 - Math.exp(-tickMs / TAKET.uppMs) : Math.min(1, tickMs / TAKET.nerMs)); }
    // PARTIET i takets tider, sedan TAKETS HÖJD ur ladans tal (kedjan/energi.ts): spannet, toppen, kurvan och partiets dämpning.
    { const bl = _f && !tyst ? _f.bassLevel ?? 1 : 1, c = this._partMedel;
      this._partMedel = c + (bl - c) * (bl >= c ? 1 - Math.exp(-tickMs / TAKET.uppMs) : Math.min(1, tickMs / TAKET.nerMs)); }
    let tak: number;
    { let eb = 1 - (1 - this._ceilMedel) * (BASS_SPAN_DB / B_SPAN_DB); if (!(eb > 0)) eb = 0;
      eb = eb >= E_TOP ? 1 : eb / E_TOP;
      tak = Math.max(0.001, (1 - B_PART_DIM * (1 - this._partMedel)) * Math.pow(eb, B_CURVE) * (1 - LJUS.ljusLugn * lugn)); }
    if (tak > 1) tak = 1; else if (tak < 0) tak = 0;
    const t = info.visasMs, H = ljus.H;
    // LJUS = TAKET × PULSEN i varje tick. Fade-in har vågen, inte taket (ägaren 12-01: "taket skall inte ha det. utan ljusvågen"):
    // stiger taket tonar ljuset upp till det över slagets halva stigtid, ner direkt.
    if (!(this._takV > 0) || tak <= this._takV) this._takV = tak; else this._takV += (tak - this._takV) * Math.min(1, tickMs / Math.max(1, H / 2));
    let form = this._takV * ljus.puls;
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
