# Moving layer masks

The optional prototype lives in `src/2d/layer-mask.ts`. Use a transparent
engine and a straight RGBA texture. For a cached group, use the resolved
`layer.texture` from the group layer module. If filters wrap the resolve,
update the layer before masking. Moving the mask alone reuses the filtered
image. A transparent render target also works without the cache module.

```ts
const mask = await createLayerMask(engine, layer.texture, {
  mask: alphaTexture, x: 96, y: 72, width: 128, height: 128,
})
const display = scene.addSprite({ texture: mask.texture })

function draw(x: number) {
  layer.update()
  mask.x = x
  mask.update()
  engine.render(scene, camera)
}
```

The centre is in pixels from the top left. Rotation is clockwise in radians.
Use `'rect'`, `'ellipse'` or a whole RGBA texture sampled at nearest texels.
Only its alpha contributes. Set `mask.inverse = true` for one minus coverage,
including outside the shape. The output uses one extra four-byte texel per
source pixel. Keep both sizes fixed. Remove the display, mask and layer in
that order. Picking uses the display rectangle.

Run `node tools/bench/pixi-targets.ts --masks --pixi <pin> --out <empty-dir>`
with the isolated PixiJS 8.23.0 pin. The diagnostic compares all four
channels against a CPU reference, then checks replay and upload calls.
Each engine renders the same nested quarter-turn sprite and bitmap text
once. Rows show a rectangle and a sprite mask, each normal and inverted.
Columns pair Zorza with PixiJS before and after the move. The report counts
CPU texture writes during movement. It gives no timing verdict.

Use a second empty output directory and add `--scaled` to repeat the checks
with a 4 × 2 source enlarged to the same 128 × 128 coverage. Both runs
require exact agreement. Check the per-engine error counts if a run fails.

PixiJS 8.23.0 uses the filter input sampler for both textures on WebGPU.
The adapter sets the pool and the mask to nearest. Leaving the pool at
linear changes the scaled mask, even with nearest on the mask sprite.
