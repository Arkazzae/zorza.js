# Packaged Cheetah Strike smoke fixture

The fixture imports the installed public package and uses the game's R8 density layout with synthetic occupancy and corridor geometry. See the [render-only pilot report](../../results/070-cheetah-strike/smoke.md) for the original frame composition and the features outside this probe.

From the Zorza checkout, install a local tarball into an empty consumer directory. Build the fixture into a separate directory and copy the two compiled paths into the consumer.

```sh
consumer=$(mktemp -d)
built=$(mktemp -d)
npm install --prefix "$consumer" --ignore-scripts --no-audit --no-fund /path/to/zorzajs-0.7.0-dev.tgz
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({root: process.cwd(), outDir: process.argv[1],
    dirs: ["examples/lifecycle", "bench/volume/cheetah-smoke"]});
' "$built"
mkdir -p "$consumer/bench/volume" "$consumer/examples"
cp -R "$built/bench/volume/cheetah-smoke" "$consumer/bench/volume/"
cp -R "$built/examples/lifecycle" "$consumer/examples/"
for tier in webgpu webgl2 webgl2-sdr; do
  params="backend=${tier%-sdr}"
  if [ "$tier" = webgl2-sdr ]; then params="$params&sdr=1"; fi
  node tools/shot.ts --root "$consumer" --mode plain --size 768x192 \
    --page bench/volume/cheetah-smoke/index.html --url-params "$params" --frames 1 \
    --out "$consumer/$tier.png" > "$consumer/$tier.json"
done
```

The screenshot shows three 256 × 192 views in order from left to right. The wall clips the smoke in the first, the camera is inside in the second, and a transparent marker overlaps the smoke in the third. The report lists each numeric probe and resource counter.

Append `&composition=1` to each `--url-params` value to also check an independent
weapon camera and a UI marker. The three panels then show the tone-mapped
world (including smoke and FX), the transparent weapon layer, and the final
image with the UI marker. The composition uses two engine canvases and
Canvas2D after display conversion. The original game's weapon passes
through its common HDR colour target before display conversion.
