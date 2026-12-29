#!/bin/sh
# Every measurement of docs/development/experiments/shadow-budgets.md. Run from the repository root after
# `node tools/build.ts`, with CHROME set up as in docs/development/gpu-testing.md:
#   OUT=<folder> examples/shadow-budgets-experiment/run.sh time|image [webgpu|webgl2] [scene ...]
# Timings need the graphics card alone (wrap the call in the host's lock).
set -eu
task="$1"; backend="${2:-webgpu}"; shift; [ $# -gt 0 ] && shift
scenes="${*:-city drive interior offcamera rocks}"
OUT="${OUT:-.shots/shadow-budgets}"; mkdir -p "$OUT"
if [ "$backend" = webgpu ]; then
  flags="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
else
  flags="--ignore-gpu-blocklist --use-angle=gl"
fi
for scene in $scenes; do
  CHROME_FLAGS="$flags" node tools/shot.ts --page examples/shadow-budgets-experiment/index.html --frames 3 --timeout 600 \
    --url-params "task=$task&scene=$scene&backend=$backend${PARAMS:+&$PARAMS}" --out "$OUT/shot.png" > "$OUT/$task-$backend-$scene.json" || echo "$scene: exit $?"
  node -e '
    const fs = require("fs"), [file, scene, png] = process.argv.slice(1);
    const r = JSON.parse(fs.readFileSync(file)), s = r.stats ?? {};
    if (s.sheet) { fs.writeFileSync(png, Buffer.from(s.sheet.split(",")[1], "base64")); delete s.sheet; fs.writeFileSync(file, JSON.stringify(r, null, 1)); }
    console.log(scene, JSON.stringify({ results: s.results, texels: s.texels, rock: s.rock, error: r.error ?? r.errors?.slice(0, 3) }));
  ' "$OUT/$task-$backend-$scene.json" "$scene" "$OUT/$task-$backend-$scene.png"
done
rm -f "$OUT/shot.png"
