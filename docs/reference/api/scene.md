# Scene API

The `Scene` that `engine.createScene` returns: its instances, mesh picking, scene edits, points and lines, and the helpers that move instances with physics bodies, exported from `zorzajs`.

## Scene

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `spawn` | `(mesh: number \| string, options?: SpawnOptions) => number` | Spawns dynamic instance, returns handle |
| `despawn`, `isAlive`, `slotOf` | `(h) => boolean \| number` | Kill handle (flushed end of update); liveness check; transform slot (`-1` if dead) |
| `handleEpoch`, `isAliveSince` | `(h) => number`, `(h, epoch) => boolean` | Wrap-safe handle liveness check |
| `instancesAlive`, `maxInstances`, `generationLimit` | `number` | Live count, handle split cap, reuses before wrap |
| `setTransform` | `(h, { position?, euler?, quaternion?, scale? }) => void` | Updates the supplied fields. Supply Euler angles in radians (optional fourth element for order, default XYZ) or a unit quaternion in xyzw order. A scalar scale preserves axis ratios and follows the rules of the overload below. A three-component scale follows `setScale` rules. A refused scale leaves the instance as it was. |
| `syncBody` | `(instance, world, body, interpolate = true) => boolean` | Copies a 3D physics body's origin and orientation and preserves mesh scale. Returns false if either handle is dead. Pass false for the current fixed-step pose. |
| `setTransform` | `(h, px, py, pz, qx, qy, qz, qw, scale) => void` | Pose + uniform scale (preserves proportions on stretched meshes). A negative scale mirrors an instance of a mesh `stretch` lists. For any other mesh it throws an `EngineError` naming the mesh, as `setScale` does, and nothing is written |
| `setRotation` | `(h, axis, radians) => void` | Sets absolute orientation around the given axis (`'x'`, `'y'`, or `'z'`), preserving position and scale |
| `setPosition`, `setScale`, `setTransformAxes` | `(h, ...)` | Position only; per-axis/mirror scale (requires `stretch`); full pose + per-axis scale |
| `transforms`, `markMoved` | `Float32Array`, `(first, count) => void` | Bulk 8-float slots (`px, py, pz, s, qx, qy, qz, qw`); re-read after spawns |
| `stretch`, `markStretched` | `Float32Array`, `(first, count) => void` | Bulk 4-float ratio slots (`rx, ry, rz, 0`); pair with `writeScale()` |
| `setTint`, `setVisible` | `(h, r, g, b, a)`, `(h, visible)` | Linear RGBA tint; visibility toggle |
| `setUser` | `(h, a, b, c)` | Three values [portable shader hooks](shaders-and-hooks.md#portable-shader-hooks) read as `user`; the shadows the instance casts follow a change |
| `setField` | `(h, name, x, y?, z?, w?)` | Sets an instance field (`SceneOptions.instanceFields`): `x` for an `f32` up to `x, y, z, w` for a `vec4f`. Uploaded once when a float changed; allocation-free; a stale handle does nothing. `EngineError` on an undeclared name or a missing or non-finite number |
| `fields`, `fieldStride`, `fieldOffset(name)`, `markFields` | `Float32Array`, `number`, `(name) => number`, `(first, count) => void` | Bulk instance fields: `fieldStride` floats per slot, field `name` at `fields[slot * fieldStride + fieldOffset(name)]` (`-1` for an undeclared name). Write, then `markFields`; re-read `fields` after spawns. Empty in a scene without fields |
| `setUvTransform` | `(h, su, sv, ou, ov) => void` | Per-instance UV scale/offset (use with `spriteCell()`); applies after the material's placement, before it on a material whose first textured slot is animated |
| `setHookParam` | `(material, name, x, y?, z?, w?) => void` | Sets a parameter of the material's [hook](shaders-and-hooks.md#portable-shader-hooks) (`HookDesc.params`) for everything drawn with the material, its shadow included; an unchanged value writes nothing; allocation-free. Throws `EngineError` on an undeclared name or a missing or non-finite number |
| `setScreenParam` | `(name, x, y?, z?, w?) => void` | Sets a parameter of the scene's [screen hook](shaders-and-hooks.md#screen-hooks) (`ScreenHookDesc.params`) for the next frame; an unchanged value writes nothing; allocation-free. Throws `EngineError` when the scene has no screen hook, on an undeclared name or a missing or non-finite number |
| `setTextureTransform` | `(material, slot, offsetU, offsetV, rotation, scaleU, scaleV) => void` | Moves a material's texture slot (`TextureSlot`: `'baseColor' \| 'normal' \| 'orm' \| 'emissive' \| 'specular' \| 'transmission' \| 'thickness'`) for every instance and static drawn with it: its whole `KHR_texture_transform` from the mesh UVs. The slot must be in `MaterialDesc.animatedUv`, else `EngineError`; one upload of the changed parameter blocks per frame; unchanged values write nothing; allocation-free. [Animating a material](../../guides/materials.md#animating-a-material) |
| `setMaterial` | `(h, material, submesh?) => void` | Swap material in place (zero shader compile) |
| `setMorphWeights` | `(h, weights, offset = 0) => void` | Update morph target weights (uploads changed blocks only) |
| `setLight`, `setLightPosition`, `setLightDirection`, `setLayerIntensity` | `(index, ...)` | Runtime light updates (`layer` 0–7) |
| `allocateJoints`, `freeJoints`, `joints`, `markJoints` | joint buffer management | 12 floats (3×4 row-major) per joint |
| `attach`, `detach`, `setAttachmentOffset`, `parentOf` | hierarchy management | `offset` accepts `{ position?, euler?, quaternion?, scale? }` or a packed array. `setAttachmentOffset` replaces the local transform. When `stretch` does not list the child's mesh, offset factors per axis or a negative offset scale throw, as `setScale` does; a dead or unattached child still returns `false`. Max depth `MAX_ATTACH_DEPTH` (`8`) |
| `addAnchor`, `addInstanceAnchor`, `setAnchorPosition`, `removeAnchor`, `anchors` | HTML anchor management | See [Anchors](camera-and-views.md#anchors) |
| `pick`, `pickBytes` | `(ray, hit: MeshHit) => boolean`, `number` | Nearest triangle of a mesh in `SceneOptions.pick` along a ray; CPU bytes held for it. See [Mesh picking](#mesh-picking) |
| `createLines` | `(desc: LinesDesc, options?: LineSetOptions) => LineSet` | World-space points, segments or a strip drawn at sizes in output pixels (`SceneOptions.lines`). See [Points and lines](#points-and-lines) |
| `pickLines` | `(camera, viewport, cx, cy, hit: PrimitiveHit, slop?) => boolean` | The point or segment of a pickable set under a cursor in output pixels. See [Points and lines](#points-and-lines) |
| `lightCulling`, `exposure`, `envIntensity`, `clearColor`, `fog`, `particles` | scene state | Writable runtime fields (`clearColor` & `fog.color` are `Float64Array(3)`; a [transparent](engine.md#transparent-canvas) engine does not use `clearColor`) |
| `ambient` | `Ambient` `{ sky, ground, intensity, direction }` | Hemisphere ambient light (three.js `HemisphereLight`: `intensity × mix(ground, sky, ½(n·direction) + ½)`, diffuse only, added to the environment's diffuse light, not on lightmapped statics). Always present; `sky`, `ground`, `direction` are `Float64Array(3)`. A write applies next frame (one 16² cube remake, `stats.gpuMs.ambient`); the arrays cannot be replaced; a bad value (a negative or non-finite one, a zero direction) never throws in a frame: the scene keeps its last valid ambient light and the problem, naming the field and value, goes once to `EngineOptions.onError` (else the console) until the value is corrected. See [ambient light](../../guides/lights-and-shadows.md#ambient-light-hemisphere) |
| `edit` | `() => SceneEdit` | Opens an edit of an editable scene (`SceneOptions.editable`): stage what to add, replace, write and release, then `commit()`. See [Scene edits](#scene-edits) |
| `meshIndex(name)`, `destroy()`, `destroyed` | utilities | Look up mesh index; release scene scope. Related exports: `DEFAULT_MAX_INSTANCES` (`65535`), `parseRgbe(buf)` (decodes Radiance `.hdr` into an `RgbeImage` for `engine.createEnvironment`), and `nodeWorldPose(scene, handle, animSource, joint, out, offset?)` (writes a skeleton joint's world pose `[px, py, pz, scale, qx, qy, qz, qw]` into `out`) |

`SpawnOptions` accepts the same pose fields as `setTransform`, with its scale rules: a refused scale spawns nothing. For example, `scene.spawn('crate', { position: [0, 2, 0], euler: [0, 1, 0] })` creates an oriented crate two units above the origin. Appearance and rendering options are `{ materials?, tint?, user?, fields?, lightMask?, jointOffset?, visible?, castShadows?, morphWeights? }`, where `user` gives the three values hooks read (default 0, 0, 0) and `fields` the instance fields by name (the others take their defaults; a reused slot starts from them too). `AttachOptions` accepts `{ offset?, keepWorld?, joint?: { source, index }, onParentRemoved?: 'remove' | 'detach' }`. Two bulk helpers ship alongside `Scene`: `writeScale(transforms, stretch, slot, sx, sy, sz)` returns the mirror parity (`0 | 1`), and `spriteCell(out, cols, rows, frame)` writes UV scale/offset for a sprite sheet frame and returns `out`.

Instance setters reject components that cannot be stored as finite float32 values. Writes through the bulk arrays are unchecked.

## Mesh picking

`SceneOptions.pick` opts meshes into triangle picking. `scene.pick(ray, hit)` then finds the nearest triangle along a ray among the static placements and the live, visible dynamic instances of those meshes.

```ts
import { createMeshHit } from 'zorzajs';
import { rayFromCss } from 'zorzajs/input';

const scene = await engine.createScene(content, { pick: { meshes: ['tile', 'piece'] } });
const ray = new Float32Array(6), hit = createMeshHit();

canvas.addEventListener('pointerdown', (e) => {
  rayFromCss(ray, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, camera.invViewProj);
  if (scene.pick(ray, hit)) select(hit.handle, hit.uv[0], hit.uv[1]);
});
```

- The scene copies only the listed meshes, while it loads: positions (12 B per vertex), uv0 (4 B per vertex), indices (2 B each, 4 B above 65,536 vertices), a bounding volume hierarchy over the triangles (about 12 B per triangle) and 40 B per static placement that uses them. `scene.pickBytes` reports the total. A scene without the option holds nothing, and its `pick` throws `EngineError`.
- A listed mesh must use the static vertex layout and have no morph targets: the copy would hold only the bind pose of a skinned or morphed mesh. Others fail `createScene` with `EngineError`, as does an unknown name.
- `MeshHit` (`createMeshHit()`, cleared manually with `resetMeshHit(hit)`) holds `handle` (the dynamic instance, or `0`), `staticIndex` (its index in `SceneContent.statics`, or `-1`), `mesh`, `submesh`, `triangle` (its indices start at `firstIndex + 3 × triangle` of the submesh), `t` (distance along the ray), `point`, `normal` (unit, the front side of the triangle in the world, mirrors included) and `uv` (uv0 at the hit, before the instance's UV transform). A miss resets it to `t = Infinity` and `mesh = -1`.
- Instances are placed as they are drawn, with per-axis scale and mirrors (`SceneOptions.stretch`). A pick reads the transforms as they are now, so it sees `setTransform`, `setVisible` and `despawn` at once. Attached children are where the last frame put them.
- Both sides of every triangle count, whatever the material culls. Hidden instances and hits behind the ray origin do not.
- The test runs on the CPU, so it gives the same answer on every backend, and allocates nothing. It visits every instance of the listed meshes, and walks each one's hierarchy, nearest boxes first, so it tests only the few triangles near the ray even on a large mesh.

## Scene edits

A scene created with `SceneOptions.editable` changes while it draws. `scene.edit()` opens a `SceneEdit`. You stage changes on it, and `commit()` queues the edit. The edit's uploads and program compiles run while frames go on, and the edit publishes whole between two frames. `commit()` resolves then, with an `EditReport` (`revision`, `removedStatics`, `released`, `retained`, `uploadBytes`, `slices`, `longestSliceMs`). Edits of a scene publish one after another, in the order committed. Both backends apply every field, and an edit not yet published leaves every frame drawing the scene as it was.

A prepared edit publishes at the next frame's publish point, before the frame's removals and draws. An application that draws on demand (an editor, a configurator) need not draw frames to get there. When no frame comes within 50 ms of the edit's prepare, the edit publishes by itself, still between two frames. `await edit.commit()` then resolves, and the next `engine.frame` draws the change. A game that draws at least every 50 ms publishes each edit at a frame, one edit a frame.

```ts
const scene = await engine.createScene(content, { editable: true });
const edit = scene.edit();
const texture = edit.addTextures([crateTexture], { group: 1 });
const material = edit.addMaterials([{ name: 'crate', baseColorTexture: texture }], { group: 1 });
const mesh = edit.addMeshes([crateMesh(material)], { group: 1 });
edit.addStatics([{ mesh, position: [4, 0, 2], group: 1 }]);
const report = await edit.commit();
// Later: the group's statics go, and what only it owned is freed.
const out = scene.edit();
out.releaseGroup(1);
await out.commit();
```

| `SceneEdit` member | Meaning |
| --- | --- |
| `addTextures`, `addMaterials`, `addMeshes` | `(descs, { group? }) => number`: the index of the first. Descriptions get `createScene`'s checks when staged; a material names textures, a mesh names materials, by the indices these return. A material an edit adds cannot use a hook or glass yet, and a mesh it adds cannot have morph targets, a secondary UV set or vertex attributes of its own |
| `addStatics(descs)` | Static placements (`EditStaticDesc`: `StaticInstanceDesc` with `group?` and `merge?`), each in its group (default 0). `merge: false` keeps a placement instanced, so its mesh's vertices can be updated |
| `removeStatics(group)` | Removes a group's statics; its assets stay |
| `replaceTexture(index, desc)`, `replaceMesh(index, desc)` | A new texture or mesh at the same index. A texture keeps its usage; a mesh keeps its name, layout, submesh count, materials and geometry features |
| `updateMesh(index, desc)` | New vertices for a mesh built with `buildMesh`'s `mutable: true`, built again with the mesh as its `ranges`: only the vertices whose bytes changed go up. Refused while a merged static places the mesh |
| `writeTextureRegion(index, region, data, layout?)` | Writes a rectangle of RGBA8 texels to an editable texture (`editable: true` on its description: RGBA8 at its image's size on every tier). The texels are copied when staged; writes apply in staging order |
| `claim(group, refs)`, `release(refs)`, `releaseGroup(group)` | Ownership: `claim` makes a group one more owner of existing assets (a texture two levels share); `release` frees assets nothing refers to; `releaseGroup` removes the group's statics and frees what only it owned and nothing uses (the rest becomes the scene's: `EditReport.retained`) |
| `commit(options?)`, `abort()`, `state` | `commit({ budgetMs? })` queues the edit or retries a failed one with the same indices; `abort()` gives it up unless it has published. On WebGPU the prepare's CPU work (the static chunks it plans and records, and those it records again when the material set grows) runs in slices of `budgetMs` (default 4), the task yielding between them so frames go on; a chunk is never cut, so one longer than the budget makes a longer slice. The report gives `slices` and `longestSliceMs`, timed from the end of the prepare's loading: decoding and uploading textures, compiling pipelines and writing materials and added meshes await the GPU and are not counted. On WebGL 2 statics are instances spawned at the publish point, so the prepare runs as one slice |

Indices are never reused: a released index stays dead, so a handle a game holds always names what it named. Assets a dynamic instance uses cannot be released until it is despawned. The release is refused, naming the instance count. The backend's limits are listed in [RFC 22](../../design/22-scene-editing.md#open-items), and every limit is refused by name when the edit is prepared.

## Points and lines

`SceneOptions.lines` lets a scene draw world-space points, independent segments and connected strips. `scene.createLines(desc, options)` adds a set and returns it live:

```ts
const scene = await engine.createScene(content, { lines: true });
const route = scene.createLines({ kind: 'strip', positions: [0, 0, 0, 4, 0, 0, 4, 0, 3], color: [1, 0.8, 0.2, 1], size: 3 });
const marks = scene.createLines({ kind: 'points', positions: waypoints, size: 8, round: false });
route.update({ kind: 'strip', positions: next, size: 3 }); // a new path
marks.visible = false;
```

| `LinesDesc` field | Default | Meaning |
| --- | --- | --- |
| `kind` | required | `'points'` (each vertex of the range), `'segments'` (pairs of them) or `'strip'` (each vertex joined to the next) |
| `positions` | required | `x, y, z` per vertex, in the set's model space |
| `indices` | none | Vertex indices of the draw; without them the vertices are taken in order |
| `first`, `count` | `0`, the rest | The draw range: entries of `indices`, or vertices |
| `colors` | none | Linear RGBA per vertex, multiplied by `color` |
| `color` | `[1, 1, 1, 1]` | Linear RGBA of the whole set |
| `size` | `1` | Point size or line width in output pixels, at any render scale |
| `round` | `true` | Points: round dots, or squares when false |
| `joins` | `true` | Strips: a round join at each inner vertex, so a wide strip has no notch where it turns |

`LineSetOptions` takes `world` (a column-major 4 × 4 model-to-world matrix, default identity), `label`, `fog` (`false` keeps the set clear of the scene's fog) and `pickable` (default `false`). A `LineSet` has `update(desc)`, `setWorld(matrix)`, `visible` and `destroy()`, and reports `pointCount` and `segmentCount` (a strip's joins count as points), a `handle` unique in the scene, `desc`, `world` and a `version` that each update bumps. Destroying the scene frees its sets.

- Sizes are in output pixels whatever the render scale, and an edge keeps the share of each pixel it covers, so a thin line keeps its weight.
- Sets test depth against the scene's surfaces. A set whose `color` and `colors` alphas are all 1 is opaque: it draws after the opaque and alpha-tested surfaces and writes depth. Any lower alpha makes it translucent: it draws premultiplied after the opaque sets, without writing depth, and before the blended surfaces. Turn `joins` off on a translucent strip, whose joins would blend twice.
- A segment that crosses the near plane draws only its part in front of the camera.
- `stats.drawCalls` counts a draw per visible set and shape.
- A pack's `lines(model)` gives each set of a glTF model's points and lines in the same description (see [Packs](pack-reader.md)).
- Both backends draw the same marks, fog included. On WebGL 2's 8-bit profile the colors are written in the target's compressed range, as surfaces are.
- A bad description throws an `EngineError` that names the set and what is wrong, and an update that throws leaves the set as it was. `createLines` throws in a scene created without `SceneOptions.lines`.

A set created with `pickable: true` can be picked under a cursor:

```ts
const hit = createPrimitiveHit(); // clear manually with resetPrimitiveHit(hit)
const view = { x: 0, y: 0, width: canvas.width, height: canvas.height };
const x = (event.offsetX * canvas.width) / canvas.clientWidth, y = (event.offsetY * canvas.height) / canvas.clientHeight;
if (scene.pickLines(camera, view, x, y, hit, 2)) select(hit.handle, hit.kind, hit.ordinal);
```

- The cursor and the viewport are in output pixels from the top left of what the camera draws into; convert pointer positions with the drawing buffer's size over the element's, so a DPR change keeps picks right. The camera must have been updated with the viewport's aspect.
- A point is hit within half its `size` of its center (a square for `round: false`), a segment or strip within half its width of its center line, plus `slop` output pixels. The render scale changes nothing. Of several within reach, the nearest to the camera wins.
- Only visible sets created pickable take part, as they are drawn now: an `update` or `setWorld` is picked at once, a destroyed set never. The hit gives the set's `handle`, `kind` (`'point'` or `'segment'`), the `ordinal` of the point or segment in the draw range, the world `point` and its `depth` and pixel `distance`. Picking allocates nothing while no set changes.
- `pickLines` throws in a scene created without `SceneOptions.lines` and returns false once the scene is destroyed.

## Simulation helpers

Exported from `zorzajs` (`src/scene/body-bindings.ts`, `src/scene/simulation-update.ts`). Both build on `scene.syncBody` and `world.writePose`. They run the frame of the [manual loop](../../start/first-game.md#5-the-frame-loop) in fewer lines. A game that owns its loop can call each piece itself instead.

### Body bindings

`createBodyBindings(capacity = 64) => BodyBindings` records which body moves which dynamic instance. The table grows past `capacity` when needed.

| Member | Signature | Meaning |
| --- | --- | --- |
| `bind` | `(instance, body) => void` | Binds an instance to a body. Binding an instance again replaces its body. |
| `unbind` | `(instance) => boolean` | Removes the instance's binding; false when it had none |
| `bodyOf` | `(instance) => number` | The bound body, or 0 |
| `sync` | `(scene, world, interpolate = true) => number` | Copies every bound body's pose to its instance through `scene.syncBody` and returns the number copied. Drops each binding whose instance or body handle is dead, so a stale binding never moves a recycled slot. Allocation-free. |
| `count`, `clear` | `number`, `() => void` | Bindings held; remove them all |

### `createSimulationUpdate`

`createSimulationUpdate(options) => (dt, time) => void` returns an update callback for `engine.start` or `engine.frame`. Each frame it calls, in order:

1. `input.beginFrame()`
2. `update(dt, time)`, the game's logic before the step
3. `world.step(dt)`, which advances the fixed-step accumulator once
4. `bindings.sync(scene, world, interpolate)`
5. `afterStep(dt, time)`, where `world.events` holds this frame's events
6. `updateFollowCamera` for `follow`

The engine then draws. The callback allocates nothing per frame.

| Option | Type | Meaning |
| --- | --- | --- |
| `scene`, `world` | `Scene`, `World` from `zorzajs/physics` | Required |
| `input` | `Input` from `zorzajs/input` | Snapshotted first |
| `bindings` | `BodyBindings` | Bodies to copy after the step |
| `interpolate` | `boolean` (`true`) | Copy poses interpolated between fixed steps, or as of the last step |
| `update`, `afterStep` | `(dt, time) => void` | Game logic before and after the step. A body bound in `afterStep` is copied from the next frame on, so spawn its instance at the body's pose. |
| `follow` | `{ rig, camera, target, obstruction? }` | A follow camera moved last; `camera` is the one passed to `engine.start`. `target` is a body handle, or a function `(out: Float64Array) => boolean` that writes the target's pose; returning false leaves the camera where it is this frame. |
