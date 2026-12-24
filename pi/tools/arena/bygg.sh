#!/bin/bash
# bygg.sh <variantmapp>: kompilerar <variantmapp>/src (en kopia av pi/src) till <variantmapp>/dist for den deterministiska riggen:
# BLE-stubbar, falsk alsa-capture (FAKE_WAV) och domarens krok i dirigenten (TVINGA=<effekt> tvingar dirigentens val; utan
# TVINGA ingen skillnad). Variantmappen ska ligga under pi/ (t.ex. pi/.arena/<korning>/<id>) sa att node_modules hittas.
#   bash pi/tools/arena/bygg.sh pi/.arena/stamning1/a1
set -e
V=$(cd "$1" && pwd)
H=$(cd "$(dirname "$0")" && pwd)
PI=$(cd "$H/../.." && pwd)
[ -d "$V/src" ] || { echo "saknar $V/src"; exit 1; }
REL=$(python -c "import os,sys;print(os.path.relpath(sys.argv[1],sys.argv[2]).replace(os.sep,'/'))" "$PI/tsconfig.json" "$V")
cat > "$V/tsconfig.json" <<EOF
{ "extends": "$REL", "compilerOptions": { "rootDir": "src", "outDir": "dist", "declaration": false, "sourceMap": false }, "include": ["src/**/*"] }
EOF
rm -rf "$V/dist" "$V/vendor"
mkdir -p "$V/vendor/alsa-capture"
cp "$H/stubs/alsa-capture.js" "$V/vendor/alsa-capture/index.js"
echo '{"type":"module"}' > "$V/package.json"
( cd "$PI" && npx tsc -p "$V/tsconfig.json" )
for f in protocol connect controllerDrain raster state; do cp "$H/stubs/$f.js" "$V/dist/ble-driver/$f.js"; done
python - "$V/dist/kedjan/dirigent.js" <<'EOF'
import sys
p = sys.argv[1]; s = open(p, encoding='utf-8').read()
old = "v.index = i;"
assert s.count(old) == 1, 'dirigentens krok: hittar inte raden'
s = s.replace(old, "if (globalThis.__TVINGA) { const _t = this.effekter.findIndex((e) => e.namn === globalThis.__TVINGA); if (_t >= 0) i = _t; }\n        v.index = i;")
open(p, 'w', encoding='utf-8').write(s)
EOF
# analysatorn inline (motorn kor alltid worker): den fejkade klockan kraver en trad
python - "$V/dist/micAnalys.js" <<'EOF'
import sys
p = sys.argv[1]; s = open(p, encoding='utf-8').read()
old = "createAnalyser(ANALYSER_CFG)"
assert s.count(old) == 1, 'micAnalys: hittar inte createAnalyser'
open(p, 'w', encoding='utf-8').write(s.replace(old, "createAnalyser(ANALYSER_CFG, 'inline')"))
EOF
echo "byggd $V"
