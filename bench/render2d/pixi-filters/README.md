# Group filters

Use a transparent engine and a fixed-size group layer. This prototype stays
outside the public barrel until the production comparison passes.

```ts
import { createGroupLayer } from '../../../src/2d/group-layer.ts';
import { filterGroup } from '../../../src/2d/group-filters.ts';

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
