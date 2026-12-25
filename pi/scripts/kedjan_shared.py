"""GEMENSAM KEDJA - deployspärr (ritningen steg 14, 2026-11-30). Samma fil i lotus-light-link (pi/scripts/) och dmx-control
(pi-dmx/engine/tools/), samma tänk som analyser_shared.py. Kedjans gemensamma filer (motor.ts, dirigent.ts, effektram.ts, hjartslag.ts, slagstart.ts, energi.ts, uttoning.ts) är SAMMA byte i båda
repona; systemens egna block (input, effekt, heartbeat, output) ligger bredvid och är inte med.

check() vägrar (sys.exit) om:
  1. en gemensam fil lokalt inte har den md5 som står i manifestet KEDJAN_SHARED.md5 (i kedjans källkatalog),
  2. syskonrepots kopia (om den finns utcheckad) skiljer sig från manifestet,
  3. bygget (dist/kedjan) är äldre än källfilen (odistribuerad ändring).
md5 räknas på innehållet med CRLF -> LF (git autocrlf på Windows får inte ge falsklarm).

Uppdatera manifestet EFTER att filerna kopierats till båda repona:
  python kedjan_shared.py --write <kedjans källkatalog>"""
import hashlib, os, sys

SHARED = ['motor.ts', 'dirigent.ts', 'effektram.ts', 'hjartslag.ts', 'slagstart.ts', 'energi.ts', 'uttoning.ts']
MANIFEST = 'KEDJAN_SHARED.md5'
HEAD = '# md5 (CRLF->LF) av kedjans gemensamma filer - samma i lotus-light-link (pi/src/kedjan/) och dmx-control (pi-dmx/engine/src/kedjan/). Samma format som ANALYSER_SHARED.md5\n'


def md5_of(path):
    with open(path, 'rb') as f:
        return hashlib.md5(f.read().replace(b'\r\n', b'\n')).hexdigest()


def read_manifest(src):
    p = os.path.join(src, MANIFEST)
    if not os.path.exists(p): sys.exit(f'GEMENSAM KEDJA: manifestet saknas ({p}) - deployar inget')
    out = {}
    for line in open(p, encoding='utf-8'):
        parts = line.split()
        if len(parts) == 2 and not line.startswith('#'): out[parts[1]] = parts[0]
    return out


def check(src, sibling=None, dist=None):
    """src = denna repos kedjan-katalog, sibling = syskonrepots, dist = byggets kedjan-katalog (valfri)."""
    man = read_manifest(src)
    bad = []
    for f in SHARED:
        p = os.path.join(src, f)
        if not os.path.exists(p): bad.append(f'{f}: saknas lokalt'); continue
        if man.get(f) != md5_of(p): bad.append(f'{f}: lokal md5 {md5_of(p)[:12]} != gemensam {str(man.get(f))[:12]}')
    if sibling and os.path.isdir(sibling):
        for f in SHARED:
            p = os.path.join(sibling, f)
            if not os.path.exists(p): bad.append(f'{f}: saknas i syskonrepot ({sibling})'); continue
            if man.get(f) != md5_of(p): bad.append(f'{f}: syskonrepots md5 {md5_of(p)[:12]} != gemensam {str(man.get(f))[:12]} ({sibling})')
    if dist:
        for f in SHARED:
            js = os.path.join(dist, f[:-3] + '.js')
            if os.path.exists(js) and os.path.getmtime(js) < os.path.getmtime(os.path.join(src, f)):
                bad.append(f'{f}: bygget ({js}) är äldre än källfilen - bygg om')
    if bad:
        sys.exit('GEMENSAM KEDJA SKILJER SIG - deployar inget:\n  ' + '\n  '.join(bad))
    print(f'gemensam kedja ok: {len(SHARED)} filer = manifestet' + (f' = syskonet ({sibling})' if sibling and os.path.isdir(sibling) else ' (syskonrepot ej utcheckat)'))


if __name__ == '__main__':
    if len(sys.argv) >= 3 and sys.argv[1] == '--write':
        src = sys.argv[2]
        with open(os.path.join(src, MANIFEST), 'w', encoding='utf-8', newline='\n') as fh:
            fh.write(HEAD)
            for f in SHARED: fh.write(f'{md5_of(os.path.join(src, f))} {f}\n')
        print(open(os.path.join(src, MANIFEST), encoding='utf-8').read())
    elif len(sys.argv) >= 2:
        check(sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else None)
    else:
        sys.exit(__doc__)
