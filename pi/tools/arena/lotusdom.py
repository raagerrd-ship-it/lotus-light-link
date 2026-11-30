"""LOTUS-DOMAREN (stämningsljuset, ägaren 2026-11-30). Kör varje variant i en körningsmapp genom den deterministiska riggen och
rangordnar mot `bas`. Ingen modell dömer: bara de här måtten.

  python pi/tools/arena/lotusdom.py <körningsmapp> [--mangd ovning|mellan|kontroll] [--bara a1,a2] [--jobb 4] [--md]

Körningsmappen (t.ex. pi/.arena/stamning1) har en undermapp per variant med src/ (kopia av pi/src); `bas` = dagens kod.
Domaren bygger (tools/arena/bygg.sh) det som saknar dist/, kör det som saknar utdata och skriver ranking-<mängd>.md/.json.

ÄGARENS KRAV (ordagrant 11-30) -> MÅTT
 1 "jag vill ju att taket skall följa låtens energi"               tak_korr  korrelation ljusets 2 s-medel mot basenergins 2 s-medel (upp)
                                                                     tak_spann ljusets 2 s-topp p90-p10 (upp)
 2 "jag vill ju fortfarande se den [pulsen]" / "ändå i takt"       puls      ljusets spann över ett slag där pulsen hörs (upp)
                                                                     topp      toppens läge mot slaget, median ms (SPÄRR: > 15 ms från bas)
 3 "hörs ingen puls vill jag inte se en puls men den skall ju      tyst      spannet över ett slag där ingen puls hörs, delat med puls (ned)
   fortfarande 'räkna' i bakgrunden"
 4 "'mjukhet' är viktigt så den inte fladdrar när den ändrar        hack      små vändningar (1-3 enheter) per sekund, t.ex. 84 -> 85 mitt i ett
   nivå.. Tex. 86,85,84,85,83,78,80,79,78,77.. utan jämn kurva"               fall (ned)
 5 "målet är ju att båda Andning och Nivå skall se så lika ut det   lika      nivå tvingad (TVINGA=niva) mot det vanliga ljuset på samma ljud,
   bara går. Ljusstyrke mässigt och fadning"                                    i de låsta partierna: |median|+|p10|+|p90| + 5x(|fall|+|stig|) (ned)
 6 (struken: "behövs inte då den skall ju styras av 7")
 7 "ett vred för att öka minska 'mjukheten'"                        vred      cal.mjukhet 0 / 0,5 / 1. Alla mått räknas som medel över de tre
                                                                     lägena (lika bara på 0,5). SPÄRR: vredet måste märkas (fall eller puls minst 15 % lägre vid 1 än vid 0).
                                                                     MÅTT vred (sedan 11-30, ägaren: "mjukt är långsamt fall, ju mjukare, ju
                                                                     mindre skall man reagera på ledlisten" och "gör det inte hårt krav, utan
                                                                     ge dom möjligheten att förbättra"): 0,5 x fall(1)/fall(0) + 0,5 x
                                                                     puls(1)/puls(0), lägre är bättre (bas = 1,0).
Hörs pulsen: basenergins sväng (topp - dal) i 2 s-fönstret >= 0,35 = hörs, < 0,20 = hörs inte (analysatorns bassEnergy).
POÄNG = 100 x summa vikt x relativ förbättring mot bas (varje rad klipps till +-1):
  tak_korr 0,10  tak_spann 0,10  puls 0,20  tyst 0,15  hack 0,25  lika 0,20. vred visas men ger ingen poäng (ägaren 11-30: "vredet är
  mer något vi kan jobba på sen").
SPÄRRAR (DISK): topp > 15 ms från bas; taket följer energin sämre än bas - 0,05 (tak_korr; inlagd 11-30 efter runda 1, ägaren:
"jag är öppen för förslag, men takten och energin är ju ofta hand i hand, men inte alltid"); vredet verkar inte; fel i riggen; ändrade filer utanför src/kedjan/effekt.ts och
src/installningar.ts.
"""
import json, os, sys, glob, bisect, subprocess, statistics as st, argparse, hashlib, filecmp, time
from concurrent.futures import ThreadPoolExecutor

HERE = os.path.dirname(os.path.abspath(__file__))
PI = os.path.dirname(os.path.dirname(HERE))
CL = os.path.dirname(os.path.dirname(PI))   # ...\Desktop\Claude
L13 = os.path.join(CL, 'dmx-control', 'pi-dmx', 'engine', 'tools', 'ladan-2026-11-13')
L14 = os.path.join(CL, 'dmx-control', 'pi-dmx', 'engine', 'tools', 'ladan-2026-11-14')
K = os.path.join(CL, 'lotus-arkiv', 'lotus-inspelningar-fore-20261113', 'kallaren-klocka2')
MANGD = {
    'ovning': [(L13, 'lang-20261113T151659'), (L13, 'lang-20261113T171840'), (K, 'v-140247'), (K, 'v-142343')],
    'mellan': [(L13, 'lang-20261113T160345'), (K, 'v-134233'), (K, 'v-141037')],
    'kontroll': [(L13, 'lang-20261113T172432'), (L14, 'lang-20261114T193040'), (L14, 'lang-20261114T193818'),
                 (L14, 'lang-20261114T200719'), (K, 'v-133709'), (K, 'v-134638'), (K, 'v-134952'), (K, 'v-135342'),
                 (K, 'v-135733'), (K, 'v-141837'), (K, 'v-143325'), (K, 'v-143749')],
}
KNOBS = [0.0, 0.5, 1.0]
VIKT = {'tak_korr': 0.10, 'tak_spann': 0.10, 'puls': 0.20, 'tyst': 0.15, 'hack': 0.25, 'lika': 0.20}   # vred: bara info (ägaren 11-30: "vredet är mer något vi kan jobba på sen")
UPP = {'tak_korr': True, 'tak_spann': True, 'puls': True, 'tyst': False, 'hack': False, 'lika': False, 'vred': False}
TILLATNA = {os.path.join('kedjan', 'effekt.ts'), 'installningar.ts'}
START_MS = 15000

def cal_for(k):
    p = os.path.join(HERE, f'cal-mjuk{int(k * 100)}.json')
    if not os.path.exists(p):
        c = json.load(open(os.path.join(HERE, 'cal-live.json'), encoding='utf-8')); c['mjukhet'] = k
        json.dump(c, open(p, 'w', encoding='utf-8'))
    return p

def jobs_for(vdir, mangd):
    out = []
    for d, f in MANGD[mangd]:
        for k in KNOBS:
            out.append((vdir, os.path.join(d, f + '.wav'), k, None, os.path.join(vdir, 'ut', mangd, f'{f}-m{int(k*100)}.json')))
        out.append((vdir, os.path.join(d, f + '.wav'), 0.5, 'niva', os.path.join(vdir, 'ut', mangd, f'{f}-m50-niva.json')))
    return out

def run(job):
    vdir, wav, k, tv, out = job
    if os.path.exists(out): return out, None
    os.makedirs(os.path.dirname(out), exist_ok=True)
    env = dict(os.environ, CAL_FILE=cal_for(k))
    if tv: env['TVINGA'] = tv
    r = subprocess.run(['node', os.path.join(HERE, 'detRun.mjs'), vdir, wav, '1200', out], env=env, capture_output=True, text=True)
    if r.returncode != 0 or not os.path.exists(out): return out, (r.stderr or r.stdout)[-400:]
    return out, None

def pct(a, q): a = sorted(a); return a[int(q * (len(a) - 1))] if a else 0

def per_fil(p):
    j = json.load(open(p, encoding='utf-8')); a0 = j.get('a0', 0)
    s = [r for r in j['sent'] if r[0] > START_MS]; b = [r for r in j['beat'] if r[0] > START_MS]
    if not s or not b: return None
    bt = [r[0] for r in b]
    # 2 s-fönster
    W = {}
    for r in b: W.setdefault(int(r[0] // 2000), [[], []])[0].append(r[7])
    for r in s: W.setdefault(int(r[0] // 2000), [[], []])[1].append(r[4])
    ws = {k: v for k, v in W.items() if v[0] and v[1]}
    em = [sum(v[0]) / len(v[0]) for v in ws.values()]; lm = [sum(v[1]) / len(v[1]) for v in ws.values()]
    lx = [max(v[1]) for v in ws.values()]
    sving = {k: max(v[0]) - min(v[0]) for k, v in ws.items()}
    try: korr = st.correlation(em, lm)
    except Exception: korr = 0.0
    # per slag (analysatorns rutnät, bara låsta rader)
    slag = {}
    for t, _r, _g, _b, x in s:
        i = bisect.bisect_right(bt, t) - 1
        if i < 0: continue
        R = b[i]
        if not R[1] or R[11] <= 40: continue
        per = 60000 / R[11]; anc = R[10] - a0
        n = int((t - anc) / per + 0.25 + 1e6) - 1000000
        key = (round(anc), n)
        e = slag.setdefault(key, [anc + n * per, per, [], []]); e[2].append(t); e[3].append(x)
    hord, tyst, topp = [], [], []
    for (bt0, per, ts, xs) in slag.values():
        if len(xs) < 8: continue
        sp = max(xs) - min(xs); sw = sving.get(int(bt0 // 2000))
        if sw is None: continue
        if sw >= 0.35:
            hord.append(sp); ip = xs.index(max(xs)); topp.append(ts[ip] - bt0)
        elif sw < 0.20: tyst.append(sp)
    # hack: små vändningar (1-3) per sekund
    x = [r[4] for r in s]; ext = [x[0]]; last = 0
    for xi in x[1:]:
        dd = xi - ext[-1]
        if abs(dd) >= 1:
            sg = 1 if dd > 0 else -1
            if last and sg != last: ext.append(xi)
            else: ext[-1] = xi
            last = sg
    sm = sum(1 for a, c in zip(ext, ext[1:]) if abs(c - a) <= 3)
    T = (s[-1][0] - s[0][0]) / 1000
    return {'tak_korr': korr, 'tak_spann': pct(lx, .9) - pct(lx, .1), 'puls': st.median(hord) if hord else 0,
            'tyst_abs': st.median(tyst) if len(tyst) >= 10 else None, 'n_tyst': len(tyst), 'topp': st.median(topp) if topp else 0,
            'hack': sm / T, 'medel': st.mean(x), 'fel': len(j.get('errs', []))}

def lika_fil(pn, pf):
    """Nivå tvingad mot det vanliga ljuset i de låsta partierna (låst enligt den vanliga körningen)."""
    jn = json.load(open(pn, encoding='utf-8')); jf = json.load(open(pf, encoding='utf-8'))
    b = [r for r in jn['beat'] if r[0] > START_MS]; bt = [r[0] for r in b]
    def stat(j):
        s = [r for r in j['sent'] if r[0] > START_MS]; L = []; F = []; U = []; prev = None
        for t, _r, _g, _b, x in s:
            i = bisect.bisect_right(bt, t) - 1
            if i < 0 or not b[i][1]: prev = None; continue
            L.append(x)
            if prev:
                d = (x - prev[1]) * 20 / max(1, t - prev[0])
                if d < 0: F.append(-d)
                elif d > 0: U.append(d)
            prev = (t, x)
        return pct(L, .5), pct(L, .1), pct(L, .9), (st.median(F) if F else 0), (st.median(U) if U else 0)
    a = stat(jn); c = stat(jf)
    return abs(a[0] - c[0]) + abs(a[1] - c[1]) + abs(a[2] - c[2]) + 5 * (abs(a[3] - c[3]) + abs(a[4] - c[4]))

def fall_med(p):
    j = json.load(open(p, encoding='utf-8')); s = [r for r in j['sent'] if r[0] > START_MS]; F = []
    for (t0, *_a, x0), (t1, *_b, x1) in zip(s, s[1:]):
        d = (x1 - x0) * 20 / max(1, t1 - t0)
        if d < 0: F.append(-d)
    return st.median(F) if F else 0

def matt(vdir, mangd):
    rows = {}; per_knob = {}; fel = 0
    for k in KNOBS:
        fs = []
        for d, f in MANGD[mangd]:
            m = per_fil(os.path.join(vdir, 'ut', mangd, f'{f}-m{int(k*100)}.json'))
            if m: fs.append(m); fel += m['fel']
        tyst = [m['tyst_abs'] / m['puls'] for m in fs if m['tyst_abs'] is not None and m['puls'] > 0]
        per_knob[k] = {'tak_korr': st.mean(m['tak_korr'] for m in fs), 'tak_spann': st.mean(m['tak_spann'] for m in fs),
                       'puls': st.mean(m['puls'] for m in fs), 'tyst': st.mean(tyst) if tyst else 0,
                       'hack': st.mean(m['hack'] for m in fs), 'topp': st.mean(m['topp'] for m in fs),
                       'medel': st.mean(m['medel'] for m in fs),
                       'fall': st.mean(fall_med(os.path.join(vdir, 'ut', mangd, f'{f}-m{int(k*100)}.json')) for d, f in MANGD[mangd])}
    for r in ('tak_korr', 'tak_spann', 'puls', 'tyst', 'hack'):
        rows[r] = st.mean(per_knob[k][r] for k in KNOBS)
    rows['lika'] = st.mean(lika_fil(os.path.join(vdir, 'ut', mangd, f'{f}-m50.json'), os.path.join(vdir, 'ut', mangd, f'{f}-m50-niva.json'))
                           for d, f in MANGD[mangd])
    rows['topp'] = per_knob[0.5]['topp']; rows['medel'] = per_knob[0.5]['medel']
    # VREDET (mått sedan 11-30): mjukt = långsamt fall och mindre reaktion -> medel av fall(1)/fall(0) och puls(1)/puls(0), lägre bättre
    h_, m_ = per_knob[0.0], per_knob[1.0]
    rows['vred'] = 0.5 * (m_['fall'] / max(1e-6, h_['fall'])) + 0.5 * (m_['puls'] / max(1e-6, h_['puls']))
    return rows, per_knob, fel

def andrade(vdir, basdir):
    ut = []
    for root, _d, files in os.walk(os.path.join(vdir, 'src')):
        for fn in files:
            p = os.path.join(root, fn); rel = os.path.relpath(p, os.path.join(vdir, 'src'))
            q = os.path.join(basdir, 'src', rel)
            if not os.path.exists(q) or not filecmp.cmp(p, q, shallow=False): ut.append(rel)
    for root, _d, files in os.walk(os.path.join(basdir, 'src')):
        for fn in files:
            rel = os.path.relpath(os.path.join(root, fn), os.path.join(basdir, 'src'))
            if not os.path.exists(os.path.join(vdir, 'src', rel)): ut.append(rel + ' (borttagen)')
    return ut

LAS = os.path.join(PI, '.arena', '.domlas')

def las_ta():
    """En domare åt gången (bänken är delad): vänta på låset, ta bort ett lås äldre än 40 min."""
    os.makedirs(os.path.dirname(LAS), exist_ok=True); sagt = False
    while True:
        try:
            fd = os.open(LAS, os.O_CREAT | os.O_EXCL | os.O_WRONLY); os.write(fd, str(os.getpid()).encode()); os.close(fd); return
        except FileExistsError:
            try:
                if time.time() - os.path.getmtime(LAS) > 2400: os.remove(LAS); continue
            except FileNotFoundError: continue
            if not sagt: print('väntar på domarlåset (en annan mätning kör)', flush=True); sagt = True
            time.sleep(5)

def main():
    if '--las' in sys.argv: return main2()
    las_ta()
    try: main2()
    finally:
        try: os.remove(LAS)
        except FileNotFoundError: pass

def main2():
    ap = argparse.ArgumentParser(); ap.add_argument('korning'); ap.add_argument('--mangd', default='ovning')
    ap.add_argument('--bara', default=''); ap.add_argument('--jobb', type=int, default=3); ap.add_argument('--md', action='store_true')
    ap.add_argument('--las', action='store_true', help='bara läsa: ranka de varianter som har alla utdata, bygg och kör inget, inget lås')
    a = ap.parse_args()
    K_ = os.path.abspath(a.korning); bas = os.path.join(K_, 'bas')
    ids = sorted(d for d in os.listdir(K_) if os.path.isdir(os.path.join(K_, d, 'src')))
    if a.bara: ids = [i for i in ids if i in a.bara.split(',') or i == 'bas']
    if a.las:
        ids = [i for i in ids if all(os.path.exists(j[4]) for j in jobs_for(os.path.join(K_, i), a.mangd))]
    for i in ([] if a.las else list(ids)):
        v = os.path.join(K_, i)
        if not os.path.exists(os.path.join(v, 'dist', 'piEngine.js')):
            r = subprocess.run(['bash', os.path.join(HERE, 'bygg.sh'), v], capture_output=True, text=True)
            if r.returncode != 0: print('BYGGFEL', i, r.stdout[-300:], r.stderr[-300:]); ids.remove(i)
    jobs = [] if a.las else [j for i in ids for j in jobs_for(os.path.join(K_, i), a.mangd)]
    with ThreadPoolExecutor(a.jobb) as ex:
        for out, err in ex.map(run, jobs):
            if err: print('KÖRFEL', out, err)
    res = {}
    for i in ids:
        try: res[i] = matt(os.path.join(K_, i), a.mangd)
        except Exception as e: print('MÄTFEL', i, e)
    if 'bas' not in res: print('bas saknas'); return
    B = res['bas'][0]; ut = []
    for i, (rows, pk, fel) in res.items():
        poang = 0.0; rel = {}
        for r, w in VIKT.items():
            den = max(abs(B[r]), 1e-3); d = (rows[r] - B[r]) / den
            if not UPP[r]: d = -d
            d = max(-1.0, min(1.0, d)); rel[r] = d; poang += 100 * w * d
        disk = []
        if abs(rows['topp'] - B['topp']) > 15: disk.append(f"topp {rows['topp']:.0f} ms mot bas {B['topp']:.0f}")
        if rows['tak_korr'] < B['tak_korr'] - 0.05: disk.append(f"taket följer energin {rows['tak_korr']:.3f} < bas {B['tak_korr']:.3f} - 0,05")
        if i != 'bas':
            hard, mjuk = pk[0.0], pk[1.0]
            if not (mjuk['fall'] <= 0.85 * hard['fall'] or mjuk['puls'] <= 0.85 * hard['puls']): disk.append('vredet verkar inte')
            fl = [f for f in andrade(os.path.join(K_, i), bas) if f not in TILLATNA]
            if fl: disk.append('ändrade filer: ' + ', '.join(fl[:4]))
        if fel: disk.append(f'{fel} fel i riggen')
        ut.append({'id': i, 'poang': round(poang, 2), 'disk': disk, 'rows': rows, 'rel': rel,
                   'knobs': {str(k): v for k, v in pk.items()}})
    ut.sort(key=lambda x: (bool(x['disk']), -x['poang']))
    json.dump(ut, open(os.path.join(K_, f'ranking-{a.mangd}{"-alla" if a.las else ""}.json'), 'w', encoding='utf-8'), indent=1, ensure_ascii=False)
    hdr = '| id | poäng | tak_korr | tak_spann | puls | tyst | hack/s | lika | vred | topp ms | medel | spärr |'
    L = [f'# Lotus-domaren, {a.mangd}', '', hdr, '|' + '---|' * 12]
    for x in ut:
        r = x['rows']
        L.append(f"| {x['id']} | {x['poang']:+.1f} | {r['tak_korr']:.3f} | {r['tak_spann']:.1f} | {r['puls']:.1f} | {r['tyst']:.2f} | "
                 f"{r['hack']:.2f} | {r['lika']:.1f} | {r['vred']:.2f} | {r['topp']:.0f} | {r['medel']:.0f} | {'DISK: ' + '; '.join(x['disk']) if x['disk'] else 'OK'} |")
    L += ['', 'Per vredläge (mjukhet 0 / 0,5 / 1): fall median per 20 ms, puls', '']
    for x in ut:
        L.append(f"- {x['id']}: " + ' / '.join(f"{v['fall']:.2f}, {v['puls']:.1f}" for v in x['knobs'].values()))
    md = '\n'.join(L) + '\n'
    open(os.path.join(K_, f'ranking-{a.mangd}{"-alla" if a.las else ""}.md'), 'w', encoding='utf-8').write(md)
    print(md)

if __name__ == '__main__':
    main()
