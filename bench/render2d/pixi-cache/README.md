# Cached panels and group effects

Import `createGroupLayer` from `zorzajs/2d` to share a cached image between masks and filters.

```ts
const layer = createGroupLayer(engine, { width: 256, height: 128 })
layer.group.addSprite({ texture })
await layer.ready
if (layer.update()) {
  // Read layer.texture in an effect pass. Write to a different target.
}
// Release consumers before layer.remove().
```

One local unit is one texel. The origin is top left. The engine needs
`transparent: true`. The output is a straight RGBA texture after the existing
transparent resolve. An effect that changes independently can reuse the same
input. Call `layer.invalidate()` when external state changes. A downstream
pass owns its own targets and runs after update. The cache owns the source
scene, its group, and the resolved target and scratch. It never owns inputs.

For a panel without an effect, import `addCachedGroup` from the 2D entry:

```ts
const panel = addCachedGroup(scene, { width: 256, height: 128 })
const icon = panel.group.addSprite({ texture })
await panel.ready
panel.sprite.x = 40
engine.render(scene, camera)
icon.x = 12
engine.render(scene, camera)
panel.remove()
```

The display sprite controls placement and receives picks as one rectangle.
The panel refreshes on render or capture. Moving the display sprite reuses
the image. The size is fixed. Keep its texture attached to the display sprite.

## Image control

Run `node tools/bench/pixi-cache.ts --pixi .shots/pixi823 --out .shots/cache-images`
with the isolated PixiJS 8.23.0 install. Each backend compares 128 sprites
against PixiJS cacheAsTexture and an independent RGBA oracle. Rows show the
initial frame, unchanged reuse, one moved child and an atlas write. PixiJS
gets updateCacheTexture after each edit. Draw counts cover the complete
Zorza submission, including the target resolve. Engine stats describe the
final scene alone. This is a correctness check, with no speed verdict.
