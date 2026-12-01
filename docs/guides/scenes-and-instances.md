# Scenes and instances

How static geometry and dynamic instances work, how handles stay safe, and how to transform, stretch, animate UVs, swap materials, morph, and tear down scenes.

For parent-child hierarchies and HTML overlay labels, see [Attachments and anchors](attachments-and-anchors.md).

## Statics vs. dynamic instances

| | Static (`SceneContent.statics`) | Dynamic (`scene.spawn()`) |
| --- | --- | --- |
| Moves after build? | No | Yes (`setTransform`, `setPosition`, `scene.transforms`) |
| Batching & culling | Single-placement meshes (≤ 16,384 verts) merge per `chunkSize` (16 m) chunk and material into render bundles. Multi-placement or large meshes stay instanced. | Per-instance bounding-sphere cull; same `(mesh, materials, pipeline)` state batches into one instanced draw. |
| Spawnable? | Merged meshes are not uploaded separately; set `SceneOptions.keepMergedSources: true` to spawn them too. | Yes |

Put level geometry in `statics` and anything that moves, spawns, hides, or swaps materials in dynamic instances.

## Spawning and transforms

```ts
const crate = scene.spawn('crate', { tint: [1, 0.85, 0.85, 1], castShadows: true });
scene.setTransform(crate, 2, 0.5, -1, 0, 0, 0, 1, 1); // px py pz, qx qy qz qw, uniform scale
scene.setPosition(crate, 2, 1.0, -1);
scene.setTint(crate, 1, 1, 1, 1);
scene.setVisible(crate, false);
```

- `spawn` accepts a mesh index or name and optional `SpawnOptions` (`materials`, `tint`, `lightMask`, `jointOffset`, `visible`, `castShadows`, `morphWeights`).
- Reusing a freed slot allocates nothing. Size `SceneOptions.dynamicCapacity` (default `1024`) to match your peak instance count so storage does not grow mid-game.
- Units are meters, `+Y` up, `-Z` forward, quaternions `[x, y, z, w]` ([Conventions](../start/conventions.md)).

### Bulk updates

When moving thousands of instances per frame, write directly into `scene.transforms` (8 floats per slot: `px, py, pz, scale, qx, qy, qz, qw`) and mark the dirty range:

```ts
// Always read scene.transforms after spawning (buffer growth replaces the view).
const t = scene.transforms;
const slot = scene.slotOf(crate);
const o = slot * 8;
t[o] = x; t[o + 1] = y; t[o + 2] = z; t[o + 3] = 1;
t[o + 4] = 0; t[o + 5] = 0; t[o + 6] = 0; t[o + 7] = 1;
scene.markMoved(slot, 1);
```

Only marked slots upload to the GPU. Unmoved instances cost zero upload bandwidth.

## Handles, epochs, and removal

`spawn` returns a generation-checked integer handle (never `0`).

```ts
scene.despawn(crate); // handle dies immediately; removed at this frame's flush
```

- Calls with a dead handle are safe no-ops (`isAlive` → `false`, `slotOf` → `-1`, `despawn` → `false`).
- A slot's generation counter wraps after `scene.generationLimit` reuses (`16,383` at default `maxInstances: 65535`; `8,191` at `131,071`; `1,023` at `1,048,575`).
- For long-lived references across heavy churn, store the epoch alongside the handle:

```ts
const boss = scene.spawn('boss');
const epoch = scene.handleEpoch(boss);

if (scene.isAliveSince(boss, epoch)) {
  scene.setTint(boss, 1, 0.5, 0.5, 1);
}
```

## Per-axis scale and mirrors

Default instance slots store a single uniform scale. To stretch or mirror dynamic instances, opt in their meshes via `SceneOptions.stretch`:

```ts
const scene = await engine.createScene(content, { stretch: ['fence', 'house'] }); // or true for all meshes
const fence = scene.spawn('fence');
scene.setTransformAxes(fence, 0, 0, -4, 0, 0, 0, 1, 6, 1, 0.5);

const twin = scene.spawn('house');
scene.setScale(twin, -1, 1, 1); // mirrored copy (uses CW front-face twin pipeline)
```

- Negative components mirror the mesh; an odd count flips triangle winding automatically so culling, normals, normal maps, and shadows stay correct.
- Calling `setScale` with unequal or negative values on an unlisted mesh throws an `EngineError`.
- **Bulk stretch:** Use `writeScale(scene.transforms, scene.stretch, slot, sx, sy, sz)`, then call both `markMoved` and `markStretched`.
- **Statics:** `StaticInstanceDesc.scale` (and `placeModel`) accept `[sx, sy, sz]` (including negatives) without listing the mesh in `stretch`. Merged statics bake the transform into vertices at build time.
- Only list meshes that need non-uniform scale or mirrors; unlisted meshes pay zero extra GPU memory or shader work.

## Morph targets

Meshes with `MeshDesc.morph` initialize to their default weights or `SpawnOptions.morphWeights`. Update weights per frame with zero allocations:

```ts
const face = scene.spawn('face', { morphWeights: [0, 0.4] });
const weights = new Float32Array(2); // allocate once at load

// per frame:
weights[0] = 0.5 + 0.5 * Math.sin(time * 2);
weights[1] = 0.25;
scene.setMorphWeights(face, weights); // (handle, weights, offset = 0)
```

Only changed weights upload to the GPU, and shadow views update automatically for morphed casters. To drive morph weights from animation clips, see [Animation: Morph targets](animation.md#morph-targets).

## Animated textures (sprite sheets and scrolling)

`setUvTransform(handle, scaleU, scaleV, offsetU, offsetV)` shifts UVs per dynamic instance (`uv = uv0 * scale + offset`) on top of the material's own placement, without breaking instancing or compiling new shaders:

```ts
import { spriteCell } from 'zorzajs';

const cell = new Float64Array(4); // allocate once at load

// 4x4 sprite sheet at 12 fps:
spriteCell(cell, 4, 4, Math.floor(time * 12));
scene.setUvTransform(flame, cell[0], cell[1], cell[2], cell[3]);

// Conveyor belt scroll (keep offset in [0, 1) to preserve float32 precision):
beltOffset = (beltOffset - 0.8 * dt) % 1;
scene.setUvTransform(belt, 1, 1, beltOffset, 0);
```

- `spriteCell(out, columns, rows, frame)` numbers cells row-by-row from top-left and wraps `frame` in both directions. Leave a transparent border around cells to avoid mip bleeding.
- Mask shadows follow the scrolled/animated cutout automatically.
- Per-slot transforms (`normalUv`, `ormUv`, `emissiveUv`) move in sync with base color. Rotation is not supported per instance (scale and offset only).
- Unchanged calls do nothing and upload zero bytes.

## Swapping materials in place

`setMaterial(handle, material, submesh?)` switches a dynamic instance to any other material in `SceneContent.materials` without despawning:

```ts
const GRASS = 0, DRY_SOIL = 1, WET_SOIL = 2;
scene.setMaterial(field, DRY_SOIL);      // all submeshes
scene.setMaterial(planter, WET_SOIL, 1); // submesh 1 only
```

- Preserves handle, transform, scale/mirror, tint, UV transform, joints, morph weights, attachments, and anchors.
- Any alpha mode (`opaque`, `mask`, `blend`, `additive`) can swap to any other with zero shader compilation.
- Shadow views refresh automatically when shadow-casting behavior changes (`opaque ↔ mask`, `mask ↔ mask`, or to/from `blend`/`additive`).
- The new material must match the submesh's baked UV state (a material whose transform was baked into another mesh's vertices cannot be swapped onto unrelated geometry).
- Statics cannot swap materials.

## Teardown

```ts
scene.destroy();  // release all buffers, textures, lights, instances, and anchors for this scene
engine.destroy(); // stop loop, destroy all live scenes, release shared GPU resources and device
```

- Both methods are idempotent.
- After `scene.destroy()`, dead handles become no-ops and creating calls (`spawn`, `allocateJoints`, `addAnchor`, `engine.frame(scene, ...)`) throw `EngineError`.
- Calling `scene.destroy()` inside `update` cleanly aborts the current frame and stops `engine.start()` before the next tick.

## Worked example

Open `examples/lifecycle/index.html` (`?mode=demo`, `churn`, `shadow`, `anchors`, `teardown`) or the viewer's `scene=stretch`, `scene=uvanim`, and `scene=swap`.
