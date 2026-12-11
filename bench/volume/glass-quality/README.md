# Packaged glass and volume transport

The fixture imports the installed public package. It shows clear panes, rough
panes and the glasshouse from left to right. In each pane view the glass is in
front of, inside and behind the uniform volume from left to right.

Install a candidate tarball into an empty consumer directory. Build only the
fixture and shared lifecycle harness from the Zorza checkout.

```sh
consumer=$(mktemp -d)
built=$(mktemp -d)
npm install --prefix "$consumer" --ignore-scripts --no-audit --no-fund /path/to/zorzajs-<version>.tgz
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

## Spatial density, a pane edge and the rough mip chain

Use the same installed consumer with `case=spatial` and `--size 1152x192`.
The strip shows fog alone, clear glass in a lateral gradient, rough glass in
the same gradient, and clear glass in an axial plus lateral gradient. The
first three are acceptance checks. The axial probe records a separate
physical-reference verdict. Add `require-physical=1` to make that verdict
mandatory in the browser run.

The normal-incidence reference uses the analytic optical-depth integral of
density `0.5 + 0.1 × x/2.4 + gradient × z` on each side of the pane.
The source term is proportional to the density. A segment with integrated
density D transforms radiance B to `S + (B − S) exp(−extinction × D)`.
Tint sits between far and near transport. The depth-varying scene also
compares with a column-average split, to distinguish a depth-placement
problem from a problem integrating the whole column. The fog-only image
checks the whole-column integral independently.

For the rough pane, the CPU builds a linear-light mip chain from the analytic
eight-pixel stripe pattern. A row is invariant in Y, so the 2D filter's
horizontal marginal has weights 1/8, 1/4, 1/4, 1/4 and 1/8. Every level uses
bilinear reconstruction at its own texel centres and clamps at the edge.
The reference then interpolates between levels 3 and 4 at LOD 3.268. The
clear pane samples level zero. The fixture records all eight WebGPU mip
passes or the corresponding ordered WebGL 2 mip viewports. It also checks
that the image is closer to its mip reference than to the clear reference.

The CPU reference integrates the continuous unquantized density and uses
linear floating-point radiance. The measured path uses quantized density,
a half-resolution volume solve and finite-precision colour targets. For
this smooth density, rounding each voxel to a byte alone perturbs a full
two-metre density integral by at most 1/255 metre. Half-resolution sampling
changes the lateral coordinate by at most half a full-size pixel away from
volume boundaries. The same 3-code RGB RMSE and 5-code local maximum as the
uniform test leave room for these differences and final colour encoding.
The limits also apply to the six pixels on each side of the pane boundary.
At integer edge positions these pixels are unambiguously inside or outside.
The test uses normal incidence, unlit stripes, no environment reflection,
no tone mapping and no dither. It leaves oblique refraction and whole-scene
glasshouse comparisons to other fixtures. [Measured spatial results](../../results/070-glass-volume/report.md#spatial-density-and-rough-mip-reference)
