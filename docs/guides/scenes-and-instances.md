# Scenes and instances

Think of a Zorza scene as two buckets: static world geometry declared up front, and dynamic instances you spawn, move, and remove while the game runs.

For parent-child hierarchies and HTML overlay labels, see [Attachments and anchors](attachments-and-anchors.md).

## Statics vs. dynamic instances

| | Static (`SceneContent.statics`) | Dynamic (`scene.spawn()`) |
| --- | --- | --- |
| Moves after build? | No | Yes (`setTransform`, `setPosition`, `scene.transforms`) |
| Batching and culling | Single-placement meshes (≤ 16,384 verts) merge per `chunkSize` (16 m) chunk and material into render bundles. Multi-placement or larger meshes stay instanced. | Per-instance bounding-sphere cull; matching `(mesh, materials, pipeline)` state batches into one instanced draw. |
| Spawnable? | Merged meshes aren't uploaded separately; pass `keepMergedSources: true` in `SceneOptions` if you also want to spawn them. | Yes |

Where two instances of one mesh interpenetrate, the samples at exactly equal depth go to the one later in their instanced draw: the engine does not fix that order, which may change when instances of other meshes spawn, but the same calls, frame for frame, always give the same order.

Put level geometry in `statics` and anything that moves, spawns, hides, or changes materials in dynamic instances.

## Spawning and moving things

```ts
const crate = scene.spawn('crate', { tint: [1, 0.85, 0.85, 1], castShadows: true });
scene.setTransform(crate, { position: [2, 0.5, -1], scale: 1.5 });
scene.setRotation(crate, 'y', Math.PI / 2); // face a quarter turn from the starting orientation
scene.setTint(crate, 1, 1, 1, 1);
scene.setVisible(crate, false);
```

`spawn` takes a mesh index or name plus optional `SpawnOptions` (`materials`, `tint`, `lightMask`, `jointOffset`, `visible`, `castShadows`, `morphWeights`). Reusing a freed slot allocates nothing, so set `SceneOptions.dynamicCapacity` (default `1024`) near your peak live count to avoid resizing mid-game. Units are meters, `+Y` up, `-Z` forward, and quaternions are `[x, y, z, w]` ([Conventions](../start/conventions.md)).

When moving thousands of instances every frame, write straight into `scene.transforms` (8 floats per slot: `px, py, pz, scale, qx, qy, qz, qw`) and mark the range dirty. Only marked slots upload to the GPU; untouched instances upload nothing.

> [!WARNING]
> Always re-read `scene.transforms` (and `scene.stretch`) after any `scene.spawn()` call. When the dynamic buffer grows past `dynamicCapacity`, the old typed-array view points at detached storage.

```ts
const t = scene.transforms;
const slot = scene.slotOf(crate);
const o = slot * 8;
t[o] = x; t[o + 1] = y; t[o + 2] = z; t[o + 3] = 1;
t[o + 4] = 0; t[o + 5] = 0; t[o + 6] = 0; t[o + 7] = 1;
scene.markMoved(slot, 1);
```

## Handles, epochs, and removal

`spawn` returns a generation-checked integer handle (never `0`). Calling `scene.despawn(crate)` kills the handle right away and removes the instance at this frame's flush. Any later call with a dead handle is a safe no-op (`isAlive` returns `false`, `slotOf` returns `-1`, `despawn` returns `false`).

A slot's generation counter wraps after `scene.generationLimit` reuses (`16,383` at the default `maxInstances: 65535`, `8,191` at `131,071`, `1,023` at `1,048,575`). If you hold onto a handle across minutes of heavy churn, keep its epoch beside it:

```ts
const boss = scene.spawn('boss');
const epoch = scene.handleEpoch(boss);

if (scene.isAliveSince(boss, epoch)) {
  scene.setTint(boss, 1, 0.5, 0.5, 1);
}
```

## Per-axis scale and mirrors

Normal transform slots only hold one uniform scale. If a mesh needs non-uniform scaling or mirroring on dynamic instances, list it in `SceneOptions.stretch`:

```ts
const scene = await engine.createScene(content, { stretch: ['fence', 'house'] }); // or true for every mesh
const fence = scene.spawn('fence');
scene.setTransformAxes(fence, 0, 0, -4, 0, 0, 0, 1, 6, 1, 0.5);

const twin = scene.spawn('house');
scene.setScale(twin, -1, 1, 1); // mirrored copy (automatically uses CW front-face pipeline)
```

Negative axes mirror the mesh, and an odd count flips triangle winding automatically so culling, normals, normal maps, and shadows stay right. Calling `setScale` with unequal or negative axes on an unlisted mesh throws an `EngineError`.

> [!TIP]
> Only list meshes in `SceneOptions.stretch` if they actually need non-uniform scaling or mirroring; unlisted meshes pay zero extra GPU memory or shader work. Statics accept `[sx, sy, sz]` (including negatives) in `StaticInstanceDesc.scale` and `placeModel` without listing anything in `stretch`.

For bulk updates on stretched meshes, split scales with `writeScale(scene.transforms, scene.stretch, slot, sx, sy, sz)` and call both `markMoved` and `markStretched`.

## Morph targets

Meshes with `MeshDesc.morph` start at their default weights (or `SpawnOptions.morphWeights`). Update weights per frame with zero allocations:

```ts
const face = scene.spawn('face', { morphWeights: [0, 0.4] });
const weights = new Float32Array(2); // allocate once at load

// per frame:
weights[0] = 0.5 + 0.5 * Math.sin(time * 2);
weights[1] = 0.25;
scene.setMorphWeights(face, weights); // (handle, weights, offset = 0)
```

Only changed weights upload, and shadow views refresh automatically for morphed casters. To drive morph weights from clips, see [Animation](animation.md#morph-targets).

## Animated textures (sprite sheets and scrolling)

`setUvTransform(handle, scaleU, scaleV, offsetU, offsetV)` shifts UVs per dynamic instance (`uv = uv0 * scale + offset`) on top of the material's placement, keeping instancing intact and compiling no shaders:

```ts
import { spriteCell } from 'zorzajs';

const cell = new Float64Array(4); // allocate once at load

// 4x4 sprite sheet at 12 fps:
spriteCell(cell, 4, 4, Math.floor(time * 12));
scene.setUvTransform(flame, cell[0], cell[1], cell[2], cell[3]);

// Scrolling belt (wrap offset into [0, 1) so float32 stays sharp):
beltOffset = (beltOffset - 0.8 * dt) % 1;
scene.setUvTransform(belt, 1, 1, beltOffset, 0);
```

- `spriteCell(out, columns, rows, frame)` numbers cells row by row from the top-left and wraps `frame` in both directions. Leave a thin transparent border around cells so mipmaps don't bleed into neighbors.
- Mask shadows follow the animated cutout, and secondary slots (`normalUv`, `ormUv`, `emissiveUv`) move in lockstep with `baseColor`.
- Per-instance `setUvTransform` handles scale and offset only (no rotation) and skips uploads when values don't change. To animate rotation or move every static and dynamic instance of a material together, use `scene.setTextureTransform` instead ([animating a material](materials-and-textures.md#animating-a-material)).

## Swapping materials in place

`setMaterial(handle, material, submesh?)` switches a live dynamic instance to any other material in `SceneContent.materials` without despawning:

```ts
const GRASS = 0, DRY_SOIL = 1, WET_SOIL = 2;
scene.setMaterial(field, DRY_SOIL);      // all submeshes
scene.setMaterial(planter, WET_SOIL, 1); // submesh 1 only
```

The handle, transform, scale/mirror, tint, UV transform, joints, morph weights, attachments, and anchors all stay put. Any alpha mode (`opaque`, `mask`, `blend`, `additive`) swaps freely with zero shader compilation, and shadow views refresh automatically when shadow behavior changes (such as switching between `opaque` and `mask`, or to/from `blend`/`additive`). The new material must match the submesh's baked UV state. Statics can't swap materials because they're baked into chunk bundles at build time.

## Teardown

```ts
scene.destroy();  // frees all buffers, textures, lights, instances, and anchors for this scene
engine.destroy(); // stops the loop, destroys live scenes, frees shared GPU objects and the device
```

Both are idempotent. After `scene.destroy()`, dead handles become no-ops and creating calls (`spawn`, `allocateJoints`, `addAnchor`, `engine.frame(scene, ...)`) throw `EngineError`. Destroying the active scene inside `update` cleanly ends the current frame and stops `engine.start()` before the next tick.

To see all of this running live, open `examples/lifecycle/index.html` (`?mode=demo`, `churn`, `shadow`, `anchors`, `teardown`) or the viewer's `scene=stretch`, `scene=uvanim`, and `scene=swap`.

## Next steps

- Need to add, replace, or unload assets and statics while the scene draws? See [Runtime scene edits and world streaming](world-streaming-and-edits.md).
- Need split-screen, portals, or per-view temporal antialiasing? See [Camera views, portals, and temporal rendering](views-portals-and-temporal.md).
