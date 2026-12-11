# Packaged glass and volume transport

The fixture imports the installed public package. It shows clear panes, rough
panes and the glasshouse from left to right. In each pane view the glass is in
front of, inside and behind the uniform volume from left to right.

Install a candidate tarball into an empty consumer directory. Build only the
fixture and shared lifecycle harness from the Zorza checkout.

```sh
consumer=$(mktemp -d)
built=$(mktemp -d)
npm install --prefix "$consumer" --ignore-scripts --no-audit --no-fund /path/to/zorzajs-0.7.0-dev.tgz
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({root: process.cwd(), outDir: process.argv[1],
    dirs: ["examples/lifecycle", "bench/volume/glass-quality"]});
' "$built"
mkdir -p "$consumer/bench/volume" "$consumer/examples"
cp -R "$built/bench/volume/glass-quality" "$consumer/bench/volume/"
cp -R "$built/examples/lifecycle" "$consumer/examples/"
for backend in webgpu webgl2; do
  node tools/shot.ts --root "$consumer" --mode plain --size 864x192 \
    --page bench/volume/glass-quality/index.html --url-params "backend=$backend" \
    --frames 1 --out "$consumer/glass-$backend.png" > "$consumer/glass-$backend.json"
done
```

The reference solves absorption and emission along normal orthographic rays with
constant density. It transports the backdrop through the fog behind the pane,
applies the pane's Beer–Lambert tint, then transports the result through the fog
in front. The final reference encodes the result in display sRGB. Each 21 × 21
region uses a flat backdrop and stays clear of geometry and volume boundaries.
The glasshouse sample sees the nearest panel at normal incidence. The engine's
glass uses the opaque background capture, so the far pane contributes no second
layer to this reference. The probe leaves the glasshouse's seams, oblique rays,
and errors due to rough sampling across nonuniform density for separate image
tests.
