## `zorzajs/2d`

Keep the object returned by each add call. Change its properties before rendering. For example, `const hero = scene.addSprite({ texture, anchor: 0.5 })` creates a sprite that turns about its center. Set `hero.rotation = Math.PI / 2` to turn it clockwise by a quarter turn.

### Scenes and drawing

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Engine2D.resize` | The engine follows the canvas size until you call `resize`. |
| `Engine2D.fitCamera`, `TextEngine2D.fitCamera` | Import `fitCamera(engine, camera, bounds, options)`. |
| `Engine2D.createChunkedSurface`, `TextEngine2D.createChunkedSurface` | Import `createChunkedSurface(scene, options)`. |
| `Scene2D.addSprite`, `TextScene2D.addSprite` | Returns a `Sprite2D`. |
| `SpriteOptions2D.angle` | `rotation` in clockwise radians |
| `SpriteOptions2D.pivotX` | `anchorX` from 0 to 1 |
| `SpriteOptions2D.pivotY` | `anchorY` or a single `anchor` for both axes |
| `SpriteOptions2D.tint` | Split RGBA into `tint: [r, g, b]` and `alpha: a`. |
| `Scene2D.setSpritePose`, `TextScene2D.setSpritePose` | `sprite.x = x; sprite.y = y; sprite.rotation = angle` |
| `Scene2D.setSpriteTransform`, `TextScene2D.setSpriteTransform` | Set `sprite.width` and `sprite.height` as well as the pose. |
| `Scene2D.setSpritePoseYUp`, `TextScene2D.setSpritePoseYUp` | `sprite.x = ox + x * k; sprite.y = oy - y * k; sprite.rotation = -angle` |
| `Scene2D.setSpritePosesYUp`, `TextScene2D.setSpritePosesYUp` | Convert each pose as above. For a crowd, write the converted triples to `addMany`'s `poses` and call `changed()`. |
| `Scene2D.setSpriteRegion`, `TextScene2D.setSpriteRegion` | `sprite.region = { x, y, width, height }` |
| `Scene2D.addLine`, `TextScene2D.addLine` | Returns a `Line2D`. |
| `LineOptions2D.color` | `tint: [r, g, b], alpha: a` |
| `Scene2D.setLine`, `TextScene2D.setLine` | `line.set(x0, y0, x1, y1); line.width = width` |
| `Scene2D.setTint`, `TextScene2D.setTint` | `item.tint = [r, g, b]; item.alpha = a` |
| `Scene2D.setLayer`, `TextScene2D.setLayer` | `item.layer = layer` |
| `Scene2D.setVisible`, `TextScene2D.setVisible` | `item.visible = visible` |
| `Scene2D.setBlend`, `TextScene2D.setBlend` | `item.blend = mode` |
| `Scene2D.setEmission`, `TextScene2D.setEmission` | `item.emission = strength` |
| `Scene2D.remove`, `TextScene2D.remove` | `item.remove()`. A second call does nothing. |

### Text and groups

| 0.7.2 | 0.8.0 |
| --- | --- |
| `TextEngine2D.createScene`, `TextSceneOptions2D.textCapacity` | With `text: true`, a scene reserves 32 labels by default. |
| `TextScene2D.addText` | Returns a `Text2D`. |
| `TextOptions2D.angle` | `rotation` in clockwise radians |
| `TextOptions2D.pivotX` | `anchorX` |
| `TextOptions2D.pivotY` | `anchorY` |
| `TextOptions2D.color` | `tint: [r, g, b], alpha: a` |
| `TextScene2D.setText` | `label.text = text` |
| `TextScene2D.setTextNumber` | `label.setNumber(value, fractionDigits)` |
| `TextScene2D.setTextCodes` | `label.setCodes(codes, count)` |
| `TextScene2D.setTextPose` | `label.x = x; label.y = y; label.rotation = angle` |
| `loadSpriteTools2D` | Use `scene.addGroup()`. Import `nineSlice`, `tile` and `createMask` directly. |
| `GroupOptions2D` | Set properties on the group. Panel options use `rotation` for the angle. |
| `PanelOptions2D`, `NineSliceOptions2D`, `TileOptions2D` | Use `rotation` and split RGBA into `tint` and `alpha`. |
| `SpriteGroup2D` | `Group2D` can also hold groups, lines and text. |
| `SpriteGroup2D.handles` | Keep the objects you add. |
| `SpriteGroup2D.destroyed` | `!group.alive` |
| `SpriteGroup2D.addSprite` | `group.addSprite(options)` returns a sprite in local coordinates. |
| `SpriteGroup2D.setTransform` | Set `group.x`, `group.y`, `group.rotation` and `group.scale`. |
| `SpriteGroup2D.setClip` | `group.clip = bounds` |
| `SpriteGroup2D.setVisible` | `group.visible = visible` |
| `SpriteGroup2D.remove` | `child.remove()` |
| `SpriteGroup2D.destroy` | `group.remove()` removes all descendants. |

### Picking and input

| 0.7.2 | 0.8.0 |
| --- | --- |
| `EngineOptions2D.picking` | For direct queries set `picking: true` on the scene. The first `sprite.on` enables picking automatically. |
| `Scene2D.pick`, `TextScene2D.pick` | Returns a sprite or `null`. |
| `Scene2D.pickAll`, `TextScene2D.pickAll` | Supply an array of sprites or nulls in place of the integer array. |
| `Scene2D.pickRect`, `TextScene2D.pickRect` | Supply the same output type as for `pickAll`. |
| `Scene2D.setPickable`, `TextScene2D.setPickable` | `sprite.pickable = enabled` |
| `createPointerEvents2D` | Register on each sprite with `sprite.on('pointerdown', fn)`. Use `pointerup`, `pointermove`, `pointerover` and `pointerout` for release, movement, entry and exit. |
| `PointerEvents2D` | Remove each listener with `sprite.off(type, fn)`. |
| `PointerOptions2D` | The engine handles the canvas mapping. Use DOM events if you need custom pointer capture or cancellation. |
| `SpritePointerEvent2D` | Read `object`, `x`, `y`, `button` and `pointerId`. Use `scene.pick(x, y)` for a separate hit query. |

### Shapes and effects

| 0.7.2 | 0.8.0 |
| --- | --- |
| `SceneOptions2D.shapeBatches`, `TextSceneOptions2D.shapeBatches` | `const batch = createShapes({ capacity }); engine.createScene({ shapes: [batch] })` |
| `Scene2D.shapeBatches`, `TextScene2D.shapeBatches` | Keep the batch returned by `createShapes`. Each batch belongs to one scene. |
| `ShapeBatch2D.pushSegment` | `batch.segment` |
| `ShapeBatch2D.pushSegments` | `batch.segments` |
| `ShapeBatch2D.pushArrow` | `batch.arrow` |
| `ShapeBatch2D.pushArrows` | `batch.arrows` |
| `ShapeBatch2D.pushCircle` | `batch.circle` |
| `ShapeBatch2D.pushRing` | `batch.ring` |
| `ShapeBatch2D.pushRect` | `batch.rect` |
| `ColorMap2D` | Pass the options to `createColorMap`. Use the resulting map on sprites and chunked surfaces. |
| `Scene2D.setSpriteColorMap`, `TextScene2D.setSpriteColorMap` | `sprite.colorMap = map` |
| `Scene2D.setSpriteColorMapRange`, `TextScene2D.setSpriteColorMapRange` | `map.setRange(min, max)` affects all sprites and surfaces sharing the map across scenes. |
| `Scene2D.setSpriteHook`, `TextScene2D.setSpriteHook` | `sprite.hook = binding` |
| `Scene2D.setSpriteHookParam`, `TextScene2D.setSpriteHookParam` | `sprite.params[name] = value`. Use an array for a vector. |
