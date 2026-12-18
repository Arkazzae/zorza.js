# zorzajs/2d, 0.7.2 to 0.8.0 (draft table, moves into docs/guides/migrating-to-0.8.0.md once claude/api-input is on dev)

| 0.7.2 | 0.8.0 |
| --- | --- |
| `engine.fitCamera(camera, bounds, options)` | `fitCamera(engine, camera, bounds, options)`, imported from `zorzajs/2d` |
| `engine.createChunkedSurface(scene, options)` | `createChunkedSurface(scene, options)`, imported from `zorzajs/2d` |
| `createScene({ shapeBatches: [{ capacity, layer, blend, crisp }] })` | `const batch = createShapes({ capacity, layer, blend, crisp })`, then `createScene({ shapes: [batch] })`; a batch draws in one scene |
| `scene.shapeBatches[i]` | the batch returned by `createShapes` |
| `batch.pushSegment`, `pushSegments`, `pushArrow`, `pushArrows`, `pushCircle`, `pushRing`, `pushRect` | `batch.segment`, `segments`, `arrow`, `arrows`, `circle`, `ring`, `rect` |
| `colorMap: { mode, palette, ... }` (a plain object) | `colorMap: createColorMap({ mode, palette, ... })`; a plain object throws |
| `scene.setSpriteColorMapRange(handle, min, max)` | `map.setRange(min, max)`; moves every sprite and surface with the map |
| `scene.addSprite(options)` gives a handle | gives a `Sprite2D` |
| sprite and text option `angle` | `rotation` |
| options `pivotX`, `pivotY` | `anchorX`, `anchorY`, or `anchor` for both |
| option `tint: [r, g, b, a]` (sprites), `color: [r, g, b, a]` (lines, text) | `tint: [r, g, b]`, `'#rrggbb'` or `0xrrggbb`, and `alpha: a` |
| `scene.setSpritePose(h, x, y, angle)` | `sprite.x = x; sprite.y = y; sprite.rotation = angle` |
| `scene.setSpriteTransform(h, x, y, w, h, angle)` | `sprite.x`, `.y`, `.width`, `.height`, `.rotation` |
| `scene.setSpritePoseYUp`, `setSpritePosesYUp` | gone: `sprite.x = x * k + ox; sprite.y = oy - y * k; sprite.rotation = -angle`, or `addMany` |
| `scene.setSpriteRegion(h, x, y, w, h)` | `sprite.region = { x, y, width, height }` |
| `scene.setSpriteColorMap(h, map)`, `setSpriteHook(h, binding)` | `sprite.colorMap = map`, `sprite.hook = binding` |
| `scene.setSpriteHookParam(h, name, x, y, z, w)` | `sprite.params.name = v`; a vector takes an array |
| `scene.addLine(options)` gives a handle | gives a `Line2D` |
| `scene.setLine(h, x0, y0, x1, y1, width)` | `line.set(x0, y0, x1, y1); line.width = width` |
| `scene.setTint(h, r, g, b, a)` | `item.tint = [r, g, b]; item.alpha = a` |
| `scene.setLayer`, `setVisible`, `setBlend`, `setEmission` | `item.layer`, `.visible`, `.blend`, `.emission` |
| `scene.remove(h)` | `item.remove()`; a second call does nothing |
| `scene.pick(x, y)` gives a handle or 0 | gives a `Sprite2D` or `null`; `pickAll`, `pickRect` fill a `(Sprite2D \| null)[]` |
| `scene.setPickable(h, v)` | `sprite.pickable = v` |
| `scene.addText(options)` gives a handle | gives a `Text2D` |
| `scene.setText(h, s)`, `setTextNumber`, `setTextCodes`, `setTextPose` | `label.text = s`, `label.setNumber`, `label.setCodes`, `label.x`, `.y`, `.rotation` |
| pointer event `target`, `hit` (handles) | `Sprite2D` objects |
| JavaScript still passing `angle`, `pivotX`, `pivotY` or `color` | the development copy throws and names the new options; the production files do not check, and ignore them |
