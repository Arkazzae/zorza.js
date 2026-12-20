# Group filters

Use a transparent engine and a fixed-size group layer.

```ts
import { createGroupLayer, filterGroup } from 'zorzajs/2d';

const layer = createGroupLayer(engine, { width, height });
layer.group.addSprite({ texture });
await layer.ready;
const effect = await filterGroup(engine, layer, [
  { blur: 1 }, { colorMatrix: rows }, { displacement: map, scale: [8, 8] },
]);
layer.update();
const sprite = scene.addSprite({ texture: layer.texture });
```

Call `layer.update()` before drawing the parent. It skips unchanged groups.
Writes to an active displacement map through `writeTexture` or
`writeTextureRegion` refresh the layer on its next update. The filter
list is read at setup. To replace it, call `effect.remove()` and install a
new list. Remove consumers before calling `layer.remove()`.

The last filter converts premultiplied linear colour to straight RGBA in the
same draw. One-pass chains need no extra surface. Longer chains alternate
the group's existing scratch and one additional sRGB target. A layer mask
can consume `layer.texture` after update. Moving that mask reuses the filtered
image. Keep the group size fixed while the effect is installed.

- Blur uses a separable five-tap kernel with integer tap spacing of 1–64 pixels
  and clamped edges. Leave transparent space around objects to retain the halo.
- Matrix rows multiply straight linear RGBA plus a constant in units of 1.
  Supply 20 row-major numbers.
- Displacement reads a same-size rg8 map at each layer pixel and offsets the
  bilinear source lookup by (RG − 0.5) times scale in pixels.

A full-size filtered texture can go straight to the canvas when it is the
only visible quad over transparent black. The fast path requires a single
filter, the original orientation and sampling, and no tint or opacity change.
Chains retain the intermediate sRGB rounding at translucent edges.

## Moving the filter input

For a single color matrix or displacement filter, the renderer can reuse the
unfiltered image in the layer's scratch surface. It still updates the vertex
buffer and runs the filter. Movement shifts the lookup in the source image.
The displacement field stays in layer coordinates.

This requires a power-of-two layer, a single batch of axis-aligned rectangles
using the same 1 × 1 texture and a clear border of at least one pixel. All
rectangles must move by the same whole-pixel distance. The renderer compares
their geometry and colors with the last rasterized frame. It keeps one copy
of those records on the CPU, 56 bytes per visible rectangle at peak.

Displacement also requires even integer scales up to 65,536 in magnitude and
an RG8 map containing only 0 and 255. Transparent engines check RG8 writes
for this property, stopping at the first other value. A partial write can
preserve the property. Restoring it requires a full write. Fractional motion
and explicit `layer.invalidate()` force a fresh render.

The [motion check](../../../test/2d/filter-translation-probe.ts) compares both
the straight RGBA texture and the presented canvas with a second layer that
redraws on every update. It covers overlapping translucent rectangles, edits
to the input and displacement map, and a matrix with a positive alpha bias.
Run on a GPU host after installing the benchmark dependencies.

```sh
out=.shots/filter-translation
mkdir -p "$out"
cp test/2d/filter-translation.html "$out/"
node --input-type=module <<'JS'
import { build } from './bench/.vendor/node_modules/esbuild/lib/main.js'
import { productionPlugin } from './tools/production.ts'
await build({
  entryPoints: ['test/2d/filter-translation-probe.ts'],
  outdir: '.shots/filter-translation', format: 'esm', target: 'es2022',
  splitting: true, minify: true, bundle: true,
  plugins: [productionPlugin([process.cwd()])]
})
JS
for backend in webgl2 webgpu; do
  node tools/shot.ts --root "$out" --page filter-translation.html \
    --mode plain --size 256x128 --frames 2 --url-params backend="$backend" \
    --out "$out/$backend.png"
done
```

## Checks

Use the [isolated PixiJS 8.23.0 install](../pixi-compare/README.md#production-comparison).
Run from the repository root with a new output directory.

```sh
node bench/render2d/pixi-filters/run.ts .shots/pixi823 .shots/filter-images
```

Both backends render 60 red and blue sprites into 512 × 256 pixels. Compare
individual filters and the blur → matrix → displacement sequence. The PixiJS
blur uses strength 1, kernel size 5 and quality 1. The matrix rotates RGB
channels. The map shifts each axis by ±4 pixels. Saturated primaries with
nonoverlapping halos keep linear and encoded colour arithmetic comparable.
The fixture tests a transparent background and partially covered edges.
It does not establish parity for arbitrary sRGB colours or fractional offsets.

Every channel must match PixiJS and a CPU reference exactly, including alpha,
for the initial frame, a three-pixel move and replay. Capture counts and
validation errors before timing. Optional `--gpu` collects separate diagnostic
windows only after the image checks. It cannot establish a release win.

## GPU controls

Select one backend (`webgl2` or `webgpu`) and one filter (`blur`, `matrix`,
`offset` for displacement, or `sequence`). Use an exclusive measurement window.

```sh
node bench/render2d/pixi-filters/controls.ts --gpu webgl2 --filter offset --controls --pixi .shots/pixi823 --out .shots/offset-gl
node bench/render2d/pixi-filters/controls.ts --gpu webgl2 --filter offset --replay .shots/offset-gl
```

Each of nine groups launches four independent Zorza runs (A through D) and one
PixiJS run (P). P and A are adjacent and alternate their order. Each browser
checks all four images before warming up for 16 frames and measuring 48 frames
of the selected filter. The first five B/A ratios calibrate noise. D/C checks
the margin over five and nine pairs before the shared GPU gate judges P/A.
Replay reads the saved reports and checks their hashes without launching Chrome.
