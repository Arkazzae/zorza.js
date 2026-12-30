# Migrating to 0.8.0

0.8.0 changes the public API. Things you make are objects you can read and change, and keys, buttons and options are names instead of numbers. This page has one table for each module: on the left the call of 0.7.2, on the right the call that replaces it. A name that is not on the page works as it did in 0.7.2.

Change your code module by module. TypeScript points at every line that needs a change.

## `zorzajs`

### Scene objects

Store the [Instance](../reference/api/scene.md#instance) returned by `scene.add`. Use `Instance[]` for a collection and `Instance | null` for an optional object. A removed object throws on access. Its slot can be reused without reviving the object.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `PackContent.models` | Existing mesh and material lookups still work. From 0.8.2, an entry may also carry [authored scene data](../reference/api/pack-reader.md#authored-scenes). |
| `buildMesh`, `geometry.buildMesh` | A numeric material index still returns `MeshDesc`. A material name now returns `NamedMesh`. |
| `Scene.spawn(mesh, options)`, `SpawnOptions` | `const crate = scene.add(mesh, options)`, `AddOptions`. Rename `euler` to `rotation` and `fields` to `params`. |
| `Scene.despawn(h)` | `crate.remove()` |
| `Scene.isAlive(h)`, `Scene.handleEpoch(h)`, `Scene.isAliveSince(h, epoch)` | `crate.alive`. Drop the saved epoch. |
| `Scene.slotOf(h)` | `crate.slot` while alive |
| `Scene.setPosition(h, x, y, z)` | `crate.position.set(x, y, z)` |
| `Scene.setRotation(h, 'y', angle)` | `crate.rotation.set(0, angle, 0)` |
| `Scene.setTransform(h, pose)` | Set the supplied components with `crate.position.set(x, y, z)`, `crate.rotation.set(x, y, z, order)` or `crate.quaternion.set(x, y, z, w)`, and `crate.scale = s`. |
| `Scene.setTransformAxes`, `Scene.setScale` | Set the pose as above and call `crate.scale.set(sx, sy, sz)`. |
| `Scene.setTint`, `Scene.setVisible` | `crate.tint = [r, g, b, a]`, `crate.visible = true` |
| `Scene.setMaterial` | `crate.material = m` for all parts or `crate.setMaterial(m, submesh)` for one |
| `Scene.setUvTransform` | `crate.uvScale.set(su, sv)` and `crate.uvOffset.set(ou, ov)` |
| `Scene.setField`, `Scene.setUser` | `crate.params.wind = [x, y]`, `crate.user.set(a, b, c)` |
| `Scene.setMorphWeights` | `crate.setMorphWeights(weights, offset)` |
| `Scene.attach`, `Scene.setAttachmentOffset` | Set the child's local pose and assign `child.parent = crate`. Pass `onParentRemoved` at creation. There is no `keepWorld` option. |
| `Scene.parentOf`, `Scene.detach` | Read `child.parent` or assign `child.parent = null`. |
| `Scene.syncBody` | Call `crate.follow(body)` once. To resume moving it yourself call `crate.follow(null)`. |
| `MeshHit.handle` | `hit.object`, null for a static, bulk instance or miss |
| `SceneOptions.pick`, `PickOptions`, `SceneOptions.stretch` lists | Mark each participating mesh with `pick: true` or `stretch: true`. |
| `Scene.pick` | Calls stay as they are. From 0.9.0 it also takes `maxDistance` after the mask and meets statics that scene edits add. See [mesh picking](../reference/api/scene.md#mesh-picking). |
| `Scene.meshIndex(name)` | Pass the mesh name directly to `scene.add(name)`. |
| `InstanceTransform` | Pass `position`, `rotation` or `quaternion`, and `scale` in `AddOptions`. |
| `AttachOptions` | Set `parent` and `onParentRemoved` in `AddOptions`. Use `parent: actor.joint(name)` for a joint of a loaded model. |
| `Engine.createScene(content, options)` | Arrays still work. You can also give meshes, materials and lights as records keyed by name, and pass loaded models in `content.models`. |
| `BodyBindings.bind`, `BodyBindings.unbind`, `BodyBindings.bodyOf` | Pass the instance itself as the first argument. `bind` accepts a body or its ID. |
| `BodyPoseTarget.syncBody` | Pass the scene to `bindings.sync(scene, world)`. A custom target now supplies the scene's transform array. |
| `nodeWorldPose`, `NodePlacementSource.slotOf` | Pass the instance as the second argument. The function reads its slot and checks whether it is still alive. |

### Lights

With a list of lights, use the same index as before. With a record such as `lights: { sun: daylight }`, use `scene.lights.sun`.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `LightDesc` | the same declaration, and point and spot lights may also give a `radius`, which caps their near field in a volume |
| `Scene.setLight(i, desc)` | `scene.lights[i].set(desc)` updates the fields you supply. |
| `Scene.setLightPosition(i, x, y, z)` | `scene.lights[i].position.set(x, y, z)` |
| `Scene.setLightDirection(i, x, y, z)` | `scene.lights[i].direction.set(x, y, z)` |

### Materials

Split the four numbers in `baseColorFactor` into three linear RGB channels and a separate `alpha`. Keep the same `alphaMode`. Alpha defaults to 1 and ranges from 0 to 1.

```ts
// 0.7.2
const oldPaint = {
  baseColorFactor: [1, 0, 0, 0.6], alphaMode: 'blend' as const,
  roughnessFactor: 0.3, metallicFactor: 0.2,
};

// 0.8.0
const paint = {
  color: [1, 0, 0], alpha: 0.6, alphaMode: 'blend' as const,
  roughness: 0.3, metallic: 0.2,
};
```

You can also write `color: '#f00'` for the same red. The renderer converts `'#rgb'` and `'#rrggbb'` from sRGB to linear RGB. Keep numeric triples for linear values, including values above 1. The same formats work for `emissive`, `specular.color` and `glass.attenuationColor`.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `TextureDesc` | From 0.9.0 it also describes 3D and 2D-array textures, made by `texelTexture` of `zorzajs/texels` with usage `'data'`. Other descriptions are unchanged. |
| `IrradianceGridSource`, `IrradianceGridChange` | Grids and grid sets work as before. From 0.9.0 both unions also take [probe boxes](../reference/api/probe-boxes.md), so handle them where code reads either type. |
| `LightDesc` | Existing lights work as before. From 0.9.0 a point or spot light may also have a [`radius`](../reference/api/volumes-and-atmosphere.md#lights-with-a-size), which volumes read. |
| `SceneContent.textures` | Existing lists work as before. From 0.9.0 the type also names `editable: true`, for textures that scene edits write to. |
| `AlphaMode` | The four old values work as before. From 0.9.0 it may also be `'multiply'` or `'premultiplied'`, so handle them where code reads a material's [alpha mode](materials.md#multiply-and-premultiplied). |
| `MaterialDesc.baseColorFactor` | `color` and `alpha`. Move the fourth component to `alpha` even for masked materials. |
| `MaterialDesc.emissiveFactor` | `emissive` |
| `MaterialDesc.roughnessFactor` | `roughness` |
| `MaterialDesc.metallicFactor` | `metallic` |
| `MaterialDesc.baseColorTexture`, `MaterialDesc.baseColorUv` | `colorTexture`, `colorUv` |
| `MaterialSpecular.factor`, `MaterialSpecular.texture` | `specular.strength`, `specular.strengthTexture` |
| `MaterialSpecular.colorFactor` | `specular.color`. Keep `specular.colorTexture` as it is. |
| `MaterialClearcoat.factor`, `MaterialClearcoat.texture` | `clearcoat.strength`, `clearcoat.strengthTexture` |
| `MaterialClearcoat.roughnessFactor` | `clearcoat.roughness` |
| `MaterialGlass.transmissionFactor`, `MaterialGlass.thicknessFactor` | `glass.transmission`, `glass.thickness` |
| `MaterialGlass.attenuationColor` | `glass.attenuationColor` now also accepts a hex string. |
| `TextureOptions.usage` set to `'baseColor'` | Use `usage: 'color'` when creating a colour texture. |
| `TextureSlot` value `'baseColor'` | Use `'color'` wherever a slot is expected, including `animatedUv: ['color']` and `ClipTarget.slot`. |
| `SecondaryUvSlot` | Still excludes the base colour slot, now called `'color'`. Keep the colour texture on the primary UV set. |

Development builds report unknown material fields, including old names inside `specular`, `clearcoat` and `glass`. Leave glTF files and existing packs alone. The pack reader translates the names when it loads a 0.7.2 pack.

### Scene edits

The new description types add optional flags. Existing mesh and texture descriptions still work after the colour usage change.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `SceneEdit.addMeshes(descs, options?)` | Mesh descriptions also accept material names. Set `mutable: true` on meshes you plan to update in place. |
| `SceneEdit.replaceMesh(index, desc)`, `SceneEdit.updateMesh(index, desc)` | The first argument can be an index, a mesh name or a live instance. The mesh description accepts material names. |
| `SceneEdit.addStatics` | Refer to a mesh by index, name or live instance. Materials can be names or indices. |
| `SceneEdit.addTextures(descs, options?)` | Pass a readonly array of `EditTextureDesc`. Set `editable: true` for RGBA8 textures you plan to update with `writeTextureRegion`. |
| `SceneEdit.replaceTexture(index, desc)` | Pass an `EditTextureDesc` with the same usage as the texture it replaces. |

From 0.9.0, edits add and replace meshes that have vertex attributes. In a scene with hooks, statics of such meshes also merge into static geometry, like other statics. So `scene.add` of a mesh whose every placement was merged needs `SceneOptions.keepMergedSources`.

### Orbit camera

The orbit is an object that holds its camera and its canvas: `createOrbit(camera, canvas, options)` replaces six functions, and `orbit.update(dt)` eases the pose and writes the camera.

```ts
// 0.7.2
const orbit = createOrbit(0.6, 0.35, 12, { damping: 0.08 });
attachOrbit(orbit, canvas);
engine.start(scene, camera, dt => { updateOrbit(orbit, dt); applyOrbit(orbit, camera); });

// 0.8.0
const orbit = createOrbit(camera, canvas, { yaw: 0.6, pitch: 0.35, distance: 12, damping: 0.08 });
engine.start(scene, camera, dt => { orbit.update(dt); });
```

| 0.7.2 | 0.8.0 |
| --- | --- |
| `createOrbit(yaw, pitch, distance, options)` | `createOrbit(camera, canvas, { yaw, pitch, distance, …options })`. It writes the camera at once. The old arguments throw in the development build |
| `attachOrbit(orbit, element, keyTarget)` | The canvas of `createOrbit`, and `keyTarget` in its options. `null` for the canvas adds no listener. The function `attachOrbit` returned is `orbit.remove()` |
| `updateOrbit(orbit, dt)`, `applyOrbit(orbit, camera)` | `orbit.update(dt)`. With `dt` 0 it only writes the camera |
| `focusOrbit(orbit, x, y, z, distance, time)` | `orbit.focus([x, y, z], { distance, time })` |
| `stopOrbit(orbit)` | `orbit.stop()` |
| `OrbitOptions` | Also takes `yaw`, `pitch`, `distance` and `keyTarget`. `fovY` is gone |
| `Orbit.fovY` | Removed. The orbit reads `camera.fovY` |
| `Orbit.motion` | Removed from the type |

### Canvas size

With `ResizeObserver`, a page canvas without width or height attributes follows its CSS size and pixel ratio. The engine measures it at creation and applies later changes just before drawing. Set both dimensions in CSS for a responsive canvas. The engine pins an intrinsic dimension in CSS pixels to prevent a resize loop.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Engine.resize(width, height, dpr)` in a resize observer | Remove the observer for automatic sizing. Calling `resize` switches to manual sizing for good. Keep it for an offscreen canvas or a browser without `ResizeObserver`. |
| `viewAt(views, plan, x, y)` | Works as before. From 0.9.0 it also takes the game's own list, `viewAt(list.views, list, x, y)`, where a view without a `destination` is the canvas. |

### Water

| 0.7.2 | 0.8.0 |
| --- | --- |
| `createWaterScreen(options)` | From 0.9.0, `await createWaters(scene, [options])` from `zorzajs/water`, after `createScene`; `list[0]` has the live fields. |
| `WaterScreenOptions`, `WaterScreenOptions.slope` | From 0.9.0, `WaterDesc` of `zorzajs/water`, and `waves`. Change a field directly, for example `lake.height += 0.01`. |

In 0.9.0 `sky` defaults to `null`, which reflects the scene's environment, and `scatter` sets the light of the water itself. Version 0.8 reflected and tinted with `[0.32, 0.51, 0.74]`. A water is drawn in the views whose camera mask admits its `visibility`, 1 by default, and it writes depth, so an outline counts what lies under it as hidden.

### Screen hooks

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Scene.setScreenParam(name, x, y, z)` | `scene.screen!.params[name] = [x, y, z]`. Assign a number for an `f32`. Without a custom hook, `scene.screen` is null. |
| `HookDesc.attributes` | Types such as `bend: 'f32'` work as before. From 0.9.0 an entry may also name [how its stream stores the values](../reference/api/shaders-and-hooks.md). |
| `SceneOptions.screen` | One hook works as before. From 0.9.0 it also takes a [list of screen passes](../reference/api/shaders-and-hooks.md#screen-pass-lists). |

### Statistics

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Stats.gpuMs`, `Stats.gpuPassMean` | Read the same names as before. From 0.9.0 both are records keyed by the pass timer's name. |

### HTML labels

| 0.7.2 | 0.8.0 |
| --- | --- |
| `createAnchorElements(scene.anchors)`, `bindAnchorElement` | `const labels = createLabels(scene)`, then `labels.add(element, options)` |
| `Scene.addAnchor(x, y, z)` | `const tag = labels.add(element, { position: [x, y, z] })` |
| `Scene.addInstanceAnchor(handle, x, y, z)` | `labels.add(element, { follow: crate, offset: [x, y, z] })` with the instance returned by `scene.add` |
| `Scene.setAnchorPosition`, `Scene.removeAnchor` | `tag.position.set(x, y, z)`, `tag.remove()` |
| `applyAnchorElements`, `rebindAnchorElement` | The engine moves labels after drawing. To reuse an element, remove its label and add it again. |
| `Scene.anchors`, `anchorOffset`, `isAnchorAlive`, `A_X`, `A_Y`, `A_VISIBLE` | Read `tag.x`, `tag.y`, `tag.visible` and `tag.removed`. |
| `Anchors`, `AnchorElement`, `AnchorElements` | Use `Labels` for the set and `Label` for one element. |
| `ANCHOR_FIELDS`, `A_DEPTH` | Removed. The label reports its CSS position and visibility. |
| `createAnchors`, `addWorldAnchor`, `removeAnchor`, `setAnchorPosition`, `projectAnchors2D`, `AnchorCamera2D` | Use `createLabels` in 3D or `createLabels2D` in 2D and update `label.position`. Projection runs after rendering. |

### Particle emitters

Use the kind name when adding an emitter. Keep the returned object and check `e.alive` if the kind can reach its limit.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `SceneOptions.particles` | Pass a list of kinds as before or a record keyed by kind name. |
| `Particles.kindIndex(name)` | Pass `name` directly to `scene.addEmitter`. For the index use `scene.particles.kinds.indexOf(name)`, which returns -1 for an unknown name. |
| `Particles.addEmitter(kind, options)` returned a handle or 0 | `const e = scene.addEmitter(name, options)` returns an emitter, inactive when the kind is full |
| `EmitterOptions.rotation` | `quaternion` for four numbers. `rotation` now takes Euler angles in radians. |
| `EmitterOptions.attach`, `EmitterOptions.offset` | `parent` and `position`. Move the last four numbers of a rotated offset to `quaternion`. |
| `Particles.setEmitterPosition(e, x, y, z)` | `e.position.set(x, y, z)` |
| `Particles.setEmitterTransform(e, x, y, z, qx, qy, qz, qw)` | `e.position.set(x, y, z)` and `e.quaternion.set(qx, qy, qz, qw)` |
| `Particles.setEmitterRate(e, rate)`, `Particles.stopEmitter(e)` | `e.rate = rate`, `e.rate = 0` |
| `Particles.burst(e, count)` | `e.burst(count)` |
| `Particles.attachEmitter(e, instance, offset)` | `e.parent = instance` and `e.position.copy(offset)` |
| `Particles.detachEmitter(e)` | `e.parent = null`. Set the world pose explicitly to keep the emitter in place. |
| `Particles.isEmitterAlive(e)` | `e.alive` |
| `Particles.removeEmitter(e, immediate)` | `e.remove({ now: immediate })` |

### Shared materials, volumes and line sets

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Scene.setHookParam(m, 'glow', x)` | `Scene.materials[m].params.glow = x` |
| `Scene.setHookParam(m, 'wind', x, y, z)` | `Scene.materials[m].params.wind = [x, y, z]` |
| `Scene.setTextureTransform(m, slot, u, v, r, su, sv)` | `Scene.materials[m].setTextureTransform(slot, u, v, r, su, sv)` |
| `SceneOptions.volumes` | Use a list as before or a record keyed by volume name. |
| `Scene.setVolumePose(i, pose)` | `Scene.volumes[i].set(pose)` keeps omitted components. Pass `rotation: [0, 0, 0, 1]` to reset the rotation. |
| `Scene.setVolumeMedium(i, medium)` | `Scene.volumes[i].medium = medium` |
| `Scene.writeVolume(i, bytes)` | `Scene.volumes[i].write(bytes)` |
| `Scene.writeVolumeRegion(i, bytes, region)` | `Scene.volumes[i].write(bytes, region)` |
| `LineSet.destroy()` | `lines.remove()` makes `lines.alive` false. Destroying the scene removes all its line sets. |

## `zorzajs/2d`

Keep the object returned by each add call. Change its properties before rendering. For example, `const hero = scene.addSprite({ texture, anchor: 0.5 })` creates a sprite that turns about its center. Set `hero.rotation = Math.PI / 2` to turn it clockwise by a quarter turn.

### Scenes and drawing

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Engine2D.resize` | Set both canvas dimensions in CSS. The engine follows the canvas size until you call `resize`. |
| `Engine2D.screenToWorld`, `TextEngine2D.screenToWorld` | Keep passing an output point. You can omit it from 0.8.1. |
| `Engine2D.worldToScreen`, `TextEngine2D.worldToScreen` | Keep passing an output point. You can omit it from 0.8.1. |
| `Engine2D.fitCamera`, `TextEngine2D.fitCamera` | Import `fitCamera(engine, camera, bounds, options)`. |
| `Engine2D.createChunkedSurface`, `TextEngine2D.createChunkedSurface` | Import `createChunkedSurface(scene, options)`. |
| `Scene2D.addSprite`, `TextScene2D.addSprite` | Returns a `Sprite2D`. |
| `SpriteOptions2D.angle` | `rotation` in clockwise radians |
| `SpriteOptions2D.pivotX` | `anchorX` from 0 to 1 |
| `SpriteOptions2D.pivotY` | `anchorY` or a single `anchor` for both axes |
| `SpriteOptions2D.tint` | Split RGBA into `tint: [r, g, b]` and `alpha: a`. |
| `Scene2D.setSpritePose`, `TextScene2D.setSpritePose` | `sprite.x = x; sprite.y = y; sprite.rotation = angle` |
| `Scene2D.setSpriteTransform`, `TextScene2D.setSpriteTransform` | Set `sprite.width` and `sprite.height` as well as the pose. |
| `Scene2D.setSpritePoseYUp`, `TextScene2D.setSpritePoseYUp` | Set `sprite.x = x * k + ox`, `sprite.y = oy - y * k` and `sprite.rotation = -angle`. To keep following a body, use `sprite.follow(body, { originX: ox, originY: oy, pixelsPerMeter: k })`. |
| `Scene2D.setSpritePosesYUp`, `TextScene2D.setSpritePosesYUp` | Write `[x * k + ox, oy - y * k, -angle]` for each sprite in the block’s `poses` array. Call `changed()` after the loop. |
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
| `loadSpriteTools2D` | Use `scene.addGroup()`. Import `nineSlice`, `tile` and `createMask2D` directly. |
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
| `SceneOptions2D.clearColor`, `TextSceneOptions2D.clearColor` | RGB still clears to an opaque color. With `transparent: true`, pass linear RGBA to set coverage. |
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

## `zorzajs/audio`

`audio.play()` returns a `Sound`, the one play it started: you read and write `door.volume` instead of calling `audio.setVolume(h, …)` with a number. A `Sound` that has ended reads as ended and ignores writes, and a refused play returns an ended `Sound` instead of 0. Music and dialogue are asked for by name, `createMusic(audio)` and `createDialogue(audio)`, so a game that only plays sounds does not download them. The event queue's codes moved to the new entry `zorzajs/audio/raw`.

```ts
// 0.7.2
const h = audio.play('engine');
audio.setVolume(h, 0.5);
audio.setPosition(h, car.x, car.y, car.z);
if (audio.isPlaying(h)) audio.stop(h, 0.3);
audio.music.play('theme');
audio.dialogue.say('hello');

// 0.8.0
import { createAudio, createDialogue, createMusic } from 'zorzajs/audio';
const engine = audio.play('engine');
engine.volume = 0.5;
engine.position.set(car.x, car.y, car.z);
if (engine.playing) engine.stop({ fade: 0.3 });
createMusic(audio).play('theme');
createDialogue(audio).say('hello');
```

Ducking of music and ambience under the `voice` bus comes with `createDialogue(audio)`: a game that plays lines on `voice` without it adds the rule itself with `audio.addDucking()`. Loudness envelopes (`envelope` in a sound definition, `sound.envelope`, `dialogue.mouth()`) are made once `createDialogue(audio)` has run.

### Playing and controlling sounds

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ZorzaAudio.play(name, options)` returns a number, 0 when refused | Returns a `Sound`; a refused play returns a `Sound` with `playing` false |
| `ZorzaAudio.playInto(…)` | Returns a `Sound` (for music and dialogue) |
| `ZorzaAudio.isValid(h)`, `ZorzaAudio.isPlaying(h)` | `sound.playing` |
| `ZorzaAudio.state(h)` | `sound.state`; `'free'` is now `'ended'` |
| `ZorzaAudio.stop(h, fade)` | `sound.stop({ fade })` |
| `ZorzaAudio.pause(h)`, `ZorzaAudio.resume(h)` | `sound.pause()`, `sound.resume()` |
| `ZorzaAudio.setVolume(h, v, time, curve)` | `sound.volume = v`; with a ramp, `sound.fade(v, time, curve)` |
| `ZorzaAudio.getVolume(h)` | `sound.volume` |
| `ZorzaAudio.fade(h, to, time, curve, from)` | `sound.fade(to, time, curve, from)` |
| `ZorzaAudio.setRate(h, rate)` | `sound.pitch = rate` |
| `ZorzaAudio.setDetune(h, cents)` | `sound.detune = cents` |
| `ZorzaAudio.setPan(h, pan, time)` | `sound.pan = pan`; with a ramp there is no replacement |
| `ZorzaAudio.setMutedVoice(h, muted)` | `sound.muted = muted` |
| `ZorzaAudio.setLoop(h, loop)` | `sound.loop = loop` |
| `ZorzaAudio.seek(h, seconds)` | `sound.time = seconds` |
| `ZorzaAudio.position(h)` | `sound.time` (`sound.position` is now the place in the world) |
| `ZorzaAudio.duration(h)` | `sound.duration` |
| `ZorzaAudio.endTime(h)` | `sound.endTime` |
| `ZorzaAudio.setPosition(h, x, y, z)` | `sound.position.set(x, y, z)` |
| `ZorzaAudio.setOrientation(h, x, y, z)` | `sound.setOrientation(x, y, z)` |
| `ZorzaAudio.setDistance(h, ref, max, rolloff)` | `sound.setDistance(ref, max, rolloff)` |
| `ZorzaAudio.envelopeValue(h)` | `sound.envelope` (after `createDialogue(audio)`) |
| `ZorzaAudio.voice(h)` | Removed |
| `ZorzaAudio.addUpdater(fn)` | Internal to music and dialogue |
| `ZorzaAudio`, `AudioEngine` | `AudioEngine`: `createAudio()` returns it. `ZorzaAudio` is gone, and the rows above apply to `AudioEngine` too |
| `createAudio(options)`, `CreateAudioOptions` | `createAudio(options)` takes `AudioOptions`, without `music` and `dialogue`, and returns `AudioEngine` |
| `AudioOptions.fetch` | In the current engine the loader passes `(url, { signal })`. Existing one-argument callbacks still work. Forward the signal to `fetch` to cancel unused downloads. |
| `PlayOptions.rate`, `SoundDef.rate` | `pitch`: `audio.play('step', { pitch: 1.2 })`, `audio.define('step', { src, pitch: 0.9 })` |
| `PlayOptions.onEnd(handle, code)` | `onEnd(sound, reason)`; `reason` is `'ended'`, `'stopped'`, `'stolen'`, `'expired'` or `'error'` |

### Music and dialogue

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ZorzaAudio.music` | `createMusic(audio)`; the same player on every call |
| `ZorzaAudio.dialogue` | `createDialogue(audio)`; the same system on every call |
| `CreateAudioOptions.music`, `CreateAudioOptions.dialogue` | `createMusic(audio, options)`, `createDialogue(audio, options)`; the first call's options count |
| `MusicPlayer.handles(out)` | `music.sounds` |
| `DialogueSystem.handle` | `dialogue.sound` (`null` when no line plays) |
| `SubtitleEvent.handle` | `e.sound` (`null` for a line dropped before it played) |

### Events

| 0.7.2 | 0.8.0 |
| --- | --- |
| `AudioEvents`, `EVENT_NAMES` | `import { AudioEvents, EVENT_NAMES } from 'zorzajs/audio/raw'`; `zorzajs/audio` keeps the type `AudioEvents` |
| `EV_ENDED`, `EV_STOPPED`, `EV_STOLEN`, `EV_VIRTUAL`, `EV_REAL`, `EV_REFUSED`, `EV_EXPIRED`, `EV_STALLED`, `EV_ERROR`, `EV_UNLOCKED`, `EV_STATE` | Import them from `zorzajs/audio/raw`; `sound.id` is the number the queue reports |

## `zorzajs/input`

An action is an object: `map.action()` returns it, and you read `jump.pressed` instead of `map.pressed(jump)`. A context is an object too: `menu.enabled = true`. Keys, mouse buttons, gamepad controls and devices are names (`'KeyW'`, `'left'`, `'A'`, `'keyboard'`); a name that does not exist throws. The integer ids and the event queue moved to the new entry `zorzajs/input/raw`.

```ts
// 0.7.2
import { createActionMap, createInput, Key } from 'zorzajs/input';
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space'] });
if (map.pressed(jump)) player.jump();
if (input.keyboard.held(Key.ShiftLeft)) player.run();

// 0.8.0
import { createActionMap, createInput } from 'zorzajs/input';
const map = createActionMap(input);
const jump = map.action('jump', { bindings: ['Space'] });
if (jump.pressed) player.jump();
if (input.keyboard.held('ShiftLeft')) player.run();
```

### Actions and contexts

| 0.7.2 | 0.8.0 |
| --- | --- |
| `ActionMap.action(name, options)` returned a number | Returns the `Action`: `const jump = map.action('jump', …)` |
| `ActionMap.context(name, options)` returned a number | Returns the `ActionContext`: `const menu = map.context('menu', …)` |
| `ActionMap.pressed(action)`, `ActionMap.released(action)` | `jump.pressed`, `jump.released` |
| `ActionMap.active(action)` | `jump.held` |
| `ActionMap.value(action)`, `ActionMap.x(action)`, `ActionMap.y(action)` | `zoom.value`, `move.x`, `move.y` |
| `ActionMap.tapped(action)`, `ActionMap.doubleTapped(action)`, `ActionMap.longPressed(action)`, `ActionMap.heldTime(action)` | `use.tapped`, `use.doubleTapped`, `use.longPressed`, `use.heldTime` |
| `ActionMap.edges(action)`, `EDGE_PRESSED`, `EDGE_RELEASED`, `EDGE_TAP`, `EDGE_DOUBLE_TAP`, `EDGE_LONG_PRESS` | `jump.pressed`, `jump.released`, `jump.tapped`, `jump.doubleTapped`, `jump.longPressed` |
| `ActionMap.bind(action, spec, options)` | `jump.bind(spec, options)` |
| `ActionMap.bindingCount(action)`, `ActionMap.bindingSpec(action, slot)`, `ActionMap.bindingOptions(action, slot)` | `jump.bindings`: a list of specs, or `{ s: spec, …options }` for a binding with options |
| `ActionMap.setBinding(action, slot, spec, options)`, `ActionMap.removeBinding(action, slot)` | `jump.setBinding(slot, spec, options)`, `jump.removeBinding(slot)` |
| `ActionMap.conflicts(action, slot)`, `ActionMap.capture(action, slot, options)` | `jump.conflicts(slot)`, `jump.capture(slot, options)` |
| `ActionMap.resetBindings(action)` | `jump.resetBindings()`; `map.resetBindings()` without an argument resets every action |
| `ActionMap.enable(context, on)`, `ActionMap.enabled(context)` | `menu.enabled = on`, `menu.enabled` |
| `ActionMap.setPriority(context, priority)` | `menu.priority = priority` |
| `ActionMap.handle(name)`, `ActionMap.contextHandle(name)` | `map.get(name)`, `map.getContext(name)`; both throw for a name the map does not have |
| `ActionMap.actionName(action)` | `jump.name` |
| `ActionMap.actionCount` | Removed. Keep the actions you make in your own list |
| `ACTION_BUTTON`, `ACTION_AXIS`, `ACTION_AXIS2` | `'button'`, `'axis'`, `'axis2'`, as in `kind` of the options and `jump.kind` |
| `ActionOptions.context` took a number | Takes the context object. Without it the action goes to the context `'default'`, no longer to the first context made |
| `ContextOptions.block` took `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_GAMEPAD` or `CLASS_TOUCH` bits | Takes names: `block: ['keyboard']` |
| `CaptureOptions.devices` took device bits, `CaptureOptions.cancelKey` a key id | `devices: ['keyboard', 'gamepad']`, `cancelKey: 'Escape'` or `null` for none |
| `Conflict.action` was a number, `Conflict.actionName` its name | `conflict.action` is the action, `conflict.action.name` its name |

### Devices

| 0.7.2 | 0.8.0 |
| --- | --- |
| `KeyboardView.held(Key.KeyW)`, `KeyboardView.pressed`, `KeyboardView.released`, `KeyboardView.repeated`, `KeyboardView.rawHeld`, `KeyboardView.heldFor`, `KeyboardView.pressTime` | `input.keyboard.held('KeyW')` and the others take the `KeyboardEvent.code` name |
| `MouseView.held(0)`, `MouseView.pressed`, `MouseView.released` | `input.mouse.held('left')`: `'left'`, `'middle'`, `'right'`, `'back'`, `'forward'` |
| `PadView.held(pad, PAD_A)`, `PadView.pressed`, `PadView.released`, `PadView.button` | `input.pads.held('A', pad)`; without `pad` (it was `-1`) any gamepad |
| `PadView.axis(pad, PAD_LX)` | `input.pads.axis('LX', pad)`; without `pad` the axis furthest from rest over all gamepads (`axis(-1, …)` gave 0) |
| `PadView.stickX(pad, 0)`, `PadView.stickY(pad, 1)` | `input.pads.stickX('left', pad)`, `input.pads.stickY('right', pad)`; without `pad` the stick pushed furthest |
| `PadView.rumble(pad, strong, weak, ms)` | `input.pads.rumble(strong, weak, ms, pad)`; without `pad` every connected gamepad, `true` when one of them took it |
| `Input.claim(CLAIM_KEYBOARD)`, `Input.release`, `Input.claimed`, `CLAIM_KEYBOARD`, `CLAIM_POINTER`, `CLAIM_GAMEPAD`, `CLAIM_ALL` | `input.claim('keyboard')`: `'keyboard'`, `'pointer'`, `'gamepad'`, `'all'` |
| `Input.lockError` was a code (`LOCK_ERR_BLOCKED` and the others) | `''`, `'blocked'`, `'security'`, `'not-supported'`, `'unavailable'` or `'other'` |
| `Input.onGesture(hook)`, `GestureHook`, `GESTURE_POINTER_DOWN`, `GESTURE_POINTER_UP`, `GESTURE_KEY_DOWN` | The hook gets names: `(kind: 'pointerdown' \| 'pointerup' \| 'keydown', pointerType: 'mouse' \| 'pen' \| 'touch' \| '', key: 'KeyW' \| '')` |
| `InputScript.lockError(code)` | `script.lockError('blocked')`, with the names of `input.lockError` |

### Look, touch and picking

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Look.source` held bits: `LOOK_MOUSE`, `LOOK_DRAG`, `LOOK_STICK`, `LOOK_TOUCH` | `look.source` is the source that moved the view last in the frame: `'mouse'`, `'drag'`, `'stick'`, `'touch'` or `''` |
| `LookOptions.stick`: `0`, `1` or `-1` | `'left'`, `'right'` or `null` for none |
| `LookOptions.dragButtons`, `GestureOptions.mouseButtons` took bits (bit b for button b) | Take names: `dragButtons: ['left', 'right']`, `mouseButtons: ['left']` |
| `Gestures.pointerType` held a code (`POINTER_MOUSE` and the others) | `'mouse'`, `'pen'`, `'touch'`, or `''` before the first gesture |
| `LookOptions.dragPointerTypes`, `GestureOptions.pointerTypes`, `TouchControlsOptions.pointerTypes`, `DragOptions.pointerTypes` took bits (`MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`) | Take names: `['mouse', 'pen']` |
| `DragOptions.button` took `0`, `DragOptions.cancelKey` a key id | `button: 'left'`, `cancelKey: 'Escape'` or `null` for none |
| `Hit.kind` held a number (`PICK_SHAPE_SPHERE` and the others) | `hit.kind` is `'sphere'`, `'box'`, `'obb'`, `'plane'` or `''` |
| `Drag.state`, `DRAG_IDLE`, `DRAG_PRESSED`, `DRAG_DRAGGING` | `drag.state` is `'idle'`, `'pressed'` or `'dragging'` |

### Moved to `zorzajs/input/raw`

These names work as before; import them from `zorzajs/input/raw`. They are for code that reads `input.controls` by id, writes records into `input.queue` or decodes a recording.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `Key`, `KEY_ALT`, `KEY_CAPACITY`, `KEY_CONTROL`, `KEY_META`, `KEY_SHIFT`, `keyIndex`, `keyIndexOrRegister`, `keyName`, `isModifierKey`, `virtualModifierOf` | `import { Key } from 'zorzajs/input/raw'`; `KEY_CODES` stays in `zorzajs/input` too |
| `CONTROL_COUNT`, `CONTROL_PRESSED`, `CONTROL_RELEASED`, `CTRL_KEY_BASE`, `CTRL_MOUSE_BASE`, `CTRL_MOUSE_X`, `CTRL_MOUSE_Y`, `CTRL_PAD_BASE`, `CTRL_POINTER`, `CTRL_TOUCH_BASE` | `zorzajs/input/raw` |
| `CTRL_WHEEL_DOWN`, `CTRL_WHEEL_LEFT`, `CTRL_WHEEL_RIGHT`, `CTRL_WHEEL_UP`, `CTRL_WHEEL_X`, `CTRL_WHEEL_Y`, `controlClass` | `zorzajs/input/raw` |
| `CLASS_GAMEPAD`, `CLASS_KEYBOARD`, `CLASS_POINTER`, `CLASS_TOUCH` | `zorzajs/input/raw`; options take device names |
| `MOUSE_BACK`, `MOUSE_BUTTONS`, `MOUSE_FORWARD`, `MOUSE_LEFT`, `MOUSE_MIDDLE`, `MOUSE_RIGHT`, `buttonsToMask` | `zorzajs/input/raw` |
| `MAX_PADS`, `PAD_A`, `PAD_B`, `PAD_X`, `PAD_Y`, `PAD_LB`, `PAD_RB`, `PAD_LT`, `PAD_RT`, `PAD_SELECT`, `PAD_START`, `PAD_LS`, `PAD_RS`, `PAD_UP`, `PAD_DOWN`, `PAD_LEFT`, `PAD_RIGHT` | `zorzajs/input/raw` |
| `PAD_HOME`, `PAD_TOUCHPAD`, `PAD_LX`, `PAD_LY`, `PAD_RX`, `PAD_RY`, `PAD_AXIS_NAMES`, `PAD_AXIS_SLOTS`, `PAD_BUTTON_NAMES`, `PAD_BUTTON_SLOTS`, `PAD_CONTROL_STRIDE`, `padAxisControl` | `zorzajs/input/raw` |
| `padButtonControl` | `zorzajs/input/raw` |
| `MASK_ALL_POINTERS`, `MASK_MOUSE`, `MASK_PEN`, `MASK_TOUCH`, `POINTER_MOUSE`, `POINTER_PEN`, `POINTER_TOUCH` | `zorzajs/input/raw` |
| `OWNER_NONE`, `OWNER_LOOK`, `OWNER_TOUCH_CONTROLS`, `OWNER_GESTURES`, `OWNER_DRAG`, `OWNER_USER`, `TOUCH_CONTROL_SLOTS`, `TOUCH_BUTTON`, `TOUCH_STICK` | `zorzajs/input/raw` |
| `pushInputEvent`, `InputEventQueue`, `PAYLOAD`, `POINTER_FIELDS` | `zorzajs/input/raw`, with the members of `InputEventQueue` |
| `EV_BLUR`, `EV_CONTEXT_MENU`, `EV_FOCUS`, `EV_KEY_DOWN`, `EV_KEY_UP`, `EV_LOCK_CHANGE`, `EV_LOCK_ERROR`, `EV_PTR_CANCEL`, `EV_PTR_DOWN`, `EV_PTR_LEAVE`, `EV_PTR_MOVE`, `EV_PTR_SAMPLE` | `zorzajs/input/raw` |
| `EV_PTR_UP`, `EV_RESIZE`, `EV_TEXT_FOCUS`, `EV_VISIBILITY`, `EV_WHEEL` | `zorzajs/input/raw` |
| `P_BUTTON`, `P_BUTTONS`, `P_HEIGHT`, `P_MODIFIERS`, `P_MOVE_X`, `P_MOVE_Y`, `P_PRESSURE`, `P_PRIMARY`, `P_TILT_X`, `P_TILT_Y`, `P_TWIST`, `P_TYPE`, `P_WIDTH`, `P_X`, `P_Y` | `zorzajs/input/raw` |
| `MOD_ALT`, `MOD_CTRL`, `MOD_KNOWN`, `MOD_META`, `MOD_SHIFT` | `zorzajs/input/raw` |
| `LOCK_ERR_NONE`, `LOCK_ERR_BLOCKED`, `LOCK_ERR_NOT_SUPPORTED`, `LOCK_ERR_OTHER`, `LOCK_ERR_SECURITY`, `LOCK_ERR_UNAVAILABLE` | `zorzajs/input/raw`; `input.lockError` is a name now |
| `WHEEL_LINE_PX`, `WHEEL_NOTCH_PX` | `zorzajs/input/raw` |
| `PICK_SHAPE_BOX`, `PICK_SHAPE_OBB`, `PICK_SHAPE_PLANE`, `PICK_SHAPE_SPHERE`, `SHAPE_STRIDE` | `zorzajs/input/raw`; `hit.kind` is a name now |
| `parseBinding`, `parseControl`, `ControlRef`, `DimsResolver`, `NamedResolver`, `ParsedBinding` | `zorzajs/input/raw`, with the members of `ControlRef` and `ParsedBinding` |

## `zorzajs/physics`

A body is an object. `world.createBody()` returns a `Body`, and you read `crate.position.y` instead of calling `world.getPosition(crate, out)`. A joint and a water volume are objects too, made by the functions `createJoint(world, …)` and `createWaterVolume(world, …)`. A game without joints or water does not download their code.

```ts
// 0.7.2
const crate = world.createBody({ shape: boxShape(1, 1, 1), position: [0, 4, 0], rotation: [0, 0, 0, 1] });
const p = new Float64Array(3);
world.getPosition(crate, p);
world.applyImpulse(crate, 0, 5, 0);
const door = world.createJoint({ type: 'hinge', bodyA: world.staticBody(), bodyB: crate, anchor: [0.5, 4, 0], axis: [0, 1, 0] });
const angle = world.getJointValue(door);

// 0.8.0
import { World, boxShape, createJoint } from 'zorzajs/physics';
const crate = world.createBody({ shape: boxShape(1, 1, 1), position: [0, 4, 0], quaternion: [0, 0, 0, 1] });
const y = crate.position.y;
crate.applyImpulse(0, 5, 0);
const door = createJoint(world, { type: 'hinge', bodyA: world.staticBody(), bodyB: crate, anchor: [0.5, 4, 0], axis: [0, 1, 0] });
const angle = door.value;
```

A removed body, joint or volume reads zeros and ignores writes; `alive` tells you whether it is still in the world. `body.id` is the handle that `world.events`, `writeTransforms` and the stores still use, and `world.body(id)` gives the object back.

### Bodies

| 0.7.2 | 0.8.0 |
| --- | --- |
| `World.createBody` | Returns a `Body`. Read `body.id` for its numeric handle. |
| `World.getPosition(body, out)` | `body.position.x`, `.y`, `.z`, or `body.position.toArray(out)` |
| `World.getRotation(body, out)` | `body.quaternion.x`, `.y`, `.z`, `.w`, or `body.quaternion.toArray(out)` |
| `World.setTransform(body, position, rotation)` | `body.position.set(x, y, z)` and `body.quaternion.set(x, y, z, w)`; `body.rotation.set(x, y, z)` takes angles in radians |
| `World.getLinearVelocity(body, out)` | `body.velocity.x`, `.y`, `.z`, or `body.velocity.toArray(out)` |
| `World.setLinearVelocity(body, x, y, z)` | `body.velocity.set(x, y, z)` |
| `World.getAngularVelocity(body, out)` | `body.angularVelocity.toArray(out)` |
| `World.setAngularVelocity(body, x, y, z)` | `body.angularVelocity.set(x, y, z)` |
| `World.getCenterOfMass(body, out)` | `world.bodies.pos`, three numbers from `3 * world.slotOf(body.id)` |
| `World.getMass(body)` | `body.mass` |
| `World.isAwake(body)` | `body.awake` |
| `World.wakeBody(body)` | `body.awake = true` |
| `World.sleepBody(body)` | `body.awake = false` |
| `World.applyForce(body, fx, fy, fz, point)` | `body.applyForce(x, y, z, point)` |
| `World.applyImpulse(body, jx, jy, jz, point)` | `body.applyImpulse(x, y, z, point)` |
| `World.applyTorque(body, tx, ty, tz)` | `body.applyTorque(x, y, z)` |
| `World.applyAngularImpulse(body, jx, jy, jz)` | `body.applyAngularImpulse(x, y, z)` |
| `World.moveKinematic(body, position, rotation, dt)` | `body.moveKinematic(position, quaternion, dt)` |
| `World.setGravityScale(body, s)` | `body.gravityScale = s` |
| `World.setDamping(body, linear, angular)` | `body.linearDamping = linear` and `body.angularDamping = angular` |
| `World.setLocks(body, locks)` | `body.locks = LOCK_RX \| LOCK_RZ` |
| `World.setBullet(body, on)` | `body.ccd = on` |
| `World.isValid(body)` | `body.alive` |
| `World.destroyBody(body)` | `body.remove()` |
| `World.staticBody()` | Returns the shared static `Body` |
| `BodyDef.linearVelocity` | `velocity: [x, y, z]`; the old name throws in the development copy |
| `BodyDef.rotation` took a quaternion | `quaternion: [x, y, z, w]`; `rotation: [x, y, z, order?]` takes angles in radians. Four numbers in `rotation` throw |
| `BodyDef.shapeRotation` | `shapeQuaternion`; the old name throws in the development copy |
| `BodyDef.bodyUserData` | `body.userData`: any value of yours, kept on the object and not in snapshots; the old name throws in the development copy |
| `CompoundChild.rotation` | `quaternion: [x, y, z, w]`; a child with `rotation` throws in the development copy |

`world.createBody()` returns the `Body`. A number where a body is expected throws, with a message that names the new form.

### Colliders

A collider stays a number: there is no collider object.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `World.addCollider(body, shape, def)` | `body.addCollider({ shape, …def })`, which returns the collider id |
| `World.shapes` | Keep the shape object you passed to the body. The current engine reuses empty slots unless a snapshot needs them. |
| `World.removeCollider(collider)` | `body.removeCollider(id)` |
| `World.isColliderValid(collider)` | `body.hasCollider(id)`, or `world.colliderBody(id) !== null` |
| `World.getColliderBody(collider)` | `world.colliderBody(id)` gives the `Body` or null |
| `ColliderDef.rotation` | `quaternion`; the old name throws in the development copy |

### Queries

| 0.7.2 | 0.8.0 |
| --- | --- |
| `RayHit.body` was a handle | The `Body` hit, or null; `collider` stays an id |
| `ShapeHit.body` was a handle | The `Body` hit, or null |
| `PointHit.body` was a handle | The `Body` hit, or null |
| `QueryFilter.excludeBody` took a handle | Takes a `Body` |
| `QueryFilter.excludeBody2` took a handle | Takes a `Body` |
| `QueryFilter.mask` was a plain field | An accessor with the same values: a copy made with `{ ...filter }` leaves it out, so set it again on the copy |
| `World.overlapShape(options)` gave collider ids | Gives each `Body` once; `out` is a `Body[]` |
| `World.overlapAabb(options)` gave collider ids | Gives each `Body` once; `out` is a `Body[]` |
| `OverlapShapeOptions.out` | A `Body[]`, replaced in place |
| `OverlapAabbOptions.out` | A `Body[]`, replaced in place |
| `OverlapShapeOptions.rotation` | `quaternion`; the old name throws in the development copy |
| `ShapeCastOptions.rotation` | `quaternion`; the old name throws in the development copy |

The forms with plain numbers and an `Int32Array`, such as `world.overlapAabb(minX, …, out)`, are unchanged. They give collider ids and allocate nothing.

### Joints

`createJoint(world, def)` returns a `Joint`. `bodyA` and `bodyB` take `Body` objects.

| 0.7.2 | 0.8.0 |
| --- | --- |
| `World.createJoint(def)` | `createJoint(world, def)` |
| `JointDef.bodyA` took a handle | Takes a `Body`; `world.staticBody()` attaches the joint to the world |
| `JointDef.bodyB` took a handle | Takes a `Body` |
| `World.destroyJoint(joint)` | `joint.remove()` |
| `World.isJointValid(joint)` | `joint.alive` |
| `World.isJointBroken(joint)` | `joint.broken` |
| `World.getJointValue(joint)` | `joint.value` |
| `World.getJointForce(joint)` | `joint.force` |
| `World.getJointTorque(joint)` | `joint.torque` |
| `World.getJointAnchors(joint, out)` | `joint.anchors(out)` |
| `World.setJointMotor(joint, speed, maxForce, enable)` | `joint.setMotor(speed, maxForce, enable)` |
| `World.setJointLimits(joint, lower, upper, enable)` | `joint.setLimits(lower, upper, enable)` |
| `World.setJointSpring(joint, hertz, dampingRatio, length)` | `joint.setSpring(hertz, dampingRatio, length)` |
| `World.jointSlotOf(joint)` | Removed. Keep the `Joint` object |
| `World.joints` | Null until the first `createJoint(world, …)` or `prepareJoints(world)` |

### Water

| 0.7.2 | 0.8.0 |
| --- | --- |
| `World.createWater(def)` | `createWaterVolume(world, def)` returns a `WaterVolume` |
| `World.destroyWater(handle)` | `volume.remove()` |
| `World.isWaterValid(handle)` | `volume.alive` |

`world.waters` is null until the first `createWaterVolume(world, …)` or `prepareWater(world)`.

### Snapshots

`world.snapshotSize` grows with the first joint and with the first water volume, because their state joins the snapshot then. Take the size again after you add the first one. A snapshot from 0.7.2 does not restore in 0.8.0: `restore` refuses a snapshot of another layout before it changes anything.

A snapshot with joints or water restores only into a world that has them. Call `prepareJoints(world)` or `prepareWater(world)` first when you restore it into a fresh world.

### Builders and the character

| 0.7.2 | 0.8.0 |
| --- | --- |
| `stack` returned handles | Returns `Body[]` |
| `pyramid` returned handles | Returns `Body[]` |
| `chain` returned handles | Returns `{ bodies: Body[], joints: Joint[] }` |
| `ChainOptions.anchor` took a handle | Takes a `Body` |
| `Ragdoll.bodies` held handles | Holds `Body` objects: `ragdoll.bodies.head.position.y` |
| `Ragdoll.joints` held handles | Holds `Joint` objects |
| `CharacterController.body` was a handle | The character's `Body` |
| `CharacterController.position` was a Float64Array | `character.position.x`, `.y`, `.z` |
| `CharacterController.setPosition(x, y, z)` | `character.position.set(x, y, z)` teleports |
| `CharacterController.velocity` was a Float64Array | `character.velocity.x`, `.y`, `.z` |
| `CharacterController.groundNormal` was a Float64Array | `character.groundNormal.x`, `.y`, `.z` |

## `zorzajs/physics2d`

A 2D body is a `Body2D`, made with its first shape in one call. Positions and angles are `x`, `y` and `rotation`, as on a sprite.

```ts
// 0.7.2
const ball = world.createBody({ position: [0, 4], linearVelocity: [1, 0] });
world.createCollider(ball, { shape: circleShape2D(0.5), restitution: 0.4 });
world.setVelocity(ball, 2, 0);

// 0.8.0
const ball = world.createBody({ x: 0, y: 4, velocity: [1, 0], shape: circleShape2D(0.5), restitution: 0.4 });
ball.velocity.set(2, 0);
const height = ball.y;
ball.on('contact', hit => { if (hit.speed > 3) playThud(); });
```

| 0.7.2 | 0.8.0 |
| --- | --- |
| `World2D.createBody` | Returns a `Body2D`. Read `body.id` for its numeric handle. |
| `World2D.snapshot` | Pass a `Uint8Array` to reuse its storage. The output parameter is now explicitly optional. |
| `BodyDef2D.position` | `x` and `y` |
| `BodyDef2D.angle` | `rotation`, in radians |
| `BodyDef2D.linearVelocity` | `velocity: [x, y]` |
| `ColliderDef2D.position` | `x` and `y` |
| `ColliderDef2D.angle` | `rotation`, in radians |
| `World2D.createCollider(body, def)` | `shape` and the material in `createBody`; `body.addCollider(def)` for more shapes |
| `World2D.destroyCollider(collider)` | `body.removeCollider(id)` |
| `World2D.isColliderValid(collider)` | `body.hasCollider(id)` |
| `World2D.setColliderFilter(collider, category, mask)` | `body.setColliderFilter(id, category, mask)` |
| `World2D.destroyBody(body)` | `body.remove()` |
| `World2D.isBodyValid(body)` | `body.alive` |
| `World2D.setPose(body, x, y, angle)` | `body.setPose(x, y, rotation)`, or `body.x`, `body.y`, `body.rotation` |
| `World2D.setVelocity(body, x, y, angular)` | `body.velocity.set(x, y)` and `body.angularVelocity = angular`; the first leaves the spin as it is |
| `World2D.applyForce(body, x, y, px, py)` | `body.applyForce(x, y, px, py)` |
| `World2D.applyImpulse(body, x, y, px, py)` | `body.applyImpulse(x, y, px, py)` |
| `World2D.getMass(body)` | `body.mass` |
| `World2D.getInertia(body)` | `body.inertia` |
| `World2D.isSleeping(body)` | `!body.awake` |
| `World2D.queryPoint(options)` | `world.overlapPoint(options)` gives each `Body2D` once |
| `World2D.queryAabb(options)` | `world.overlapAabb(options)` gives each `Body2D` once |
| `PointQueryOptions2D.out` | A `Body2D[]`, replaced in place |
| `AabbQueryOptions2D.out` | A `Body2D[]`, replaced in place |
| `RayHit2D.body` was a handle | The `Body2D` hit, or null |
| `World2D.writeDebugLines(out)` | The function `debugDraw2D(world, out)`, so a game without it does not download it |
| `Events2D.push(type, pairs, offset)` | Takes the approach speed as a fourth number; the world calls it, a game does not |

`world.createBody()` returns the `Body2D`, and `body.id` is the handle in `world.events`. In the development copy the old names `position`, `angle` and `linearVelocity` throw, with a message that names the new ones.

## `zorzajs/gi`

| 0.7.2 | 0.8.0 |
| --- | --- |
| `DiffuseGiLight` | Handle `kind: 'spot'` as well as point and directional lights. Its direction points out of the cone. Both half-angles are radians. |
| `DiffuseGi.setSky` | A linear RGB triple still works. For a directional sky supply 18 values in +X, −X, +Y, −Y, +Z, −Z order. Set an initially dark sky explicitly if it will light up later. |
| Worker module | Deploy the main bundle and `zorzajs/gi/worker` together. The protocol now carries sky lobes and spotlight changes. |

For meshes made with `buildClusterMesh`, pass the producer's `raysPerProbe` to `diffuseGiMeshes(content, options)`. Set `clusterProxy: false` for full-detail tracing. Other meshes keep their original geometry.

Use [Cluster LOD](../reference/api/cluster-lod.md) on selected meshes. Existing meshes need no conversion. [Baked lighting](../reference/api/gi.md#baking-lightmaps) uses the existing lightmap format. Leave `addToLightmaps` off for a probe grid baked from the same lights.

## `zorzajs/geometry`

| 0.7.2 | 0.8.0 |
| --- | --- |
| `buildMesh` | A numeric material index still returns `MeshDesc`. A material name now returns `NamedMesh`. |

## `zorzajs/asset`

When passing `pack.content()` to `createScene`, select `meshes`, `textures` and `materials` as in the [pack reader example](../reference/api/pack-reader.md). Keep `content.models` for looking up indices. The scene’s `models` field takes [loaded models](../reference/api/scene.md#packed-models).

| 0.7.2 | 0.8.0 |
| --- | --- |
| `PackContent.models` | Existing mesh and material lookups still work. From 0.8.2, an entry may also carry [authored scene data](../reference/api/pack-reader.md#authored-scenes). |
| `ClipTarget.slot` | A base colour track read from a pack now has `slot === 'color'`. Change comparisons against `'baseColor'` in your clip code. |

## `zorzajs/anim`

| 0.7.2 | 0.8.0 |
| --- | --- |
| `MaterialTracks.targetSlot` | Look for `'color'` where you used to look for `'baseColor'`. |
| `TextureTransformSink.setTextureTransform` | If you implement this method, handle `'color'` in its second argument for the base colour texture. |
| `AnimWorld.bindMorph(inst, handle, firstWeight)` | Pass the instance from `scene.add` as the second argument. |
| `AnimInstance.morphTargets` | Each binding holds `target` and `firstWeight`. Use `bindMorph` to add one. |
| `JointSink.setMorphWeights` | The animation world writes the weights to each live bound instance. A joint sink only handles joints. |
| `MotionDesc` | Existing motions still work. From 0.9.0, it may also be a [directional 2D blend](animation.md#blend-movement-from-two-axes), so handle `blend2d` if your code reads descriptions. |
| `createClip` | From 0.9.0, takes an optional `{ additive: true }` for [keys that are differences](animation.md#graphs-layers-and-events). Existing calls still work. |
| `createSampledClip`, `createReducedClip` | The same optional argument as `createClip`. |
| `ClipMotionDesc.reference` | From 0.9.0, may also be `'none'`, for an additive clip. Handle it if your code reads descriptions. |
