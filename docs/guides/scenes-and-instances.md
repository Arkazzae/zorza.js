# Scenes and instances

Use `scene.add` for a moving crate and `statics` for the floor. The [Instance reference](../reference/api/scene.md#instance) lists the options and live views.

For parent-child hierarchies and HTML overlay labels, see [Attachments and anchors](attachments-and-anchors.md).

## Statics vs. dynamic instances

| | Static (`SceneContent.statics`) | Dynamic (`scene.add()`) |
| --- | --- | --- |
| Moves after build? | No | Yes (`position`, `rotation`, `scene.transforms`) |
| Batching and culling | Single-placement meshes (≤ 16,384 verts) merge per `chunkSize` (16 m) chunk and material into render bundles. Multi-placement or larger meshes stay instanced. | Per-instance bounding-sphere cull; matching `(mesh, materials, pipeline)` state batches into one instanced draw. |
| Spawnable? | Merged meshes aren't uploaded separately; pass `keepMergedSources: true` in `SceneOptions` if you also want to spawn them. | Yes |

Where two instances of one mesh interpenetrate, the samples at exactly equal depth go to the one later in their instanced draw: the engine does not fix that order, which may change when instances of other meshes spawn, but the same calls, frame for frame, always give the same order.

Put level geometry in `statics` and anything that moves, spawns, hides, or changes materials in dynamic instances.

## Spawning and moving things

Declare `pick: true` on meshes that need pointer events. Give each mesh a name in the scene description. The [quick start](../start/quick-start.md) shows the whole program.

```ts
import { addMany, geometry } from 'zorzajs';

const scene = await engine.createScene({
  meshes: {
    crate: { ...geometry.box(), pick: true },
    lid: geometry.box(1, 0.05, 1),
    grass: geometry.box(0.1, 0.3, 0.1),
  },
});
const crate = scene.add('crate', { position: [2, 0.5, -1] });
const lid = scene.add('lid', { parent: crate, position: [0, 0.5, 0] });
crate.on('click', () => { lid.rotation.x = -Math.PI / 2; });
crate.position.x += 1;
console.log(lid.worldPosition.x); // 3

const grass = addMany(scene, 'grass', 1000);
const poses = grass.transforms;
for (let i = 0; i < grass.count; i++) {
  poses[i * 8] = i % 40;
  poses[i * 8 + 2] = Math.floor(i / 40);
}
grass.changed();
```

Draw the scene to give the pointer a camera. The first call to `on` loads the event handlers. A pickable static between the camera and the crate blocks the click.

The grass shares one array. Each slot contains eight floats in order `px, py, pz, scale, qx, qy, qz, qw`. Read `grass.transforms` again after adding instances because growth can replace the array. To edit a single object's slot directly use `crate.slot * 8` in `scene.transforms`, then call `scene.markMoved(crate.slot, 1)`.

## Removal

`crate.remove()` makes `crate.alive` false immediately. The next flush releases its slot and removes the lid. Set `onParentRemoved: 'detach'` when adding the lid to leave it behind. A second removal returns false. Other reads and writes throw, including through saved views.

## Per-axis scale and mirrors

Mark meshes that need non-uniform scaling or mirroring before creating the scene.

```ts
for (const mesh of content.meshes) {
  if (mesh.name === 'fence' || mesh.name === 'house') mesh.stretch = true;
}
const scene = await engine.createScene(content);
const fence = scene.add('fence', { position: [0, 0, -4], scale: [6, 1, 0.5] });
const twin = scene.add('house');
twin.scale.set(-1, 1, 1);
```

Negative axes mirror the mesh. An odd number of negative axes flips the triangle winding automatically. Unequal or negative axes on a mesh without stretch support throw an `EngineError`. Static placements accept three axes without this flag.

For bulk updates on stretched meshes, split scales with `writeScale(scene.transforms, scene.stretch, slot, sx, sy, sz)` and call both `markMoved` and `markStretched`.

## Morph targets

Meshes with `MeshDesc.morph` start at their default weights (or `AddOptions.morphWeights`). Update weights per frame with zero allocations:

```ts
const face = scene.add('face', { morphWeights: [0, 0.4] });
const weights = new Float32Array(2); // allocate once at load

// per frame:
weights[0] = 0.5 + 0.5 * Math.sin(time * 2);
weights[1] = 0.25;
face.setMorphWeights(weights);
```

Only changed weights upload, and shadow views refresh automatically for morphed casters. To drive morph weights from clips, see [Animation](animation.md#morph-targets).

## Animated textures (sprite sheets and scrolling)

Setting `uvScale` and `uvOffset` shifts UVs per dynamic instance (`uv = uv0 * scale + offset`) on top of the material's placement, keeping instancing intact and compiling no shaders:

```ts
import { spriteCell } from 'zorzajs';

const cell = new Float64Array(4); // allocate once at load

// 4x4 sprite sheet at 12 fps:
spriteCell(cell, 4, 4, Math.floor(time * 12));
flame.uvScale.set(cell[0], cell[1]);
flame.uvOffset.set(cell[2], cell[3]);

// Scrolling belt (wrap offset into [0, 1) so float32 stays sharp):
beltOffset = (beltOffset - 0.8 * dt) % 1;
belt.uvOffset.x = beltOffset;
```

- `spriteCell(out, columns, rows, frame)` numbers cells row by row from the top-left and wraps `frame` in both directions. Leave a thin transparent border around cells so mipmaps don't bleed into neighbors.
- Mask shadows follow the animated cutout, and secondary slots (`normalUv`, `ormUv`, `emissiveUv`) move in lockstep with the `'color'` slot.
- The per-instance UV transform handles scale and offset only (no rotation) and skips uploads when values don't change. To animate rotation or move every static and dynamic instance of a material together, use `scene.materials[material].setTextureTransform` instead ([animating a material](materials.md#animating-a-material)).

## Swapping materials in place

`object.setMaterial(material, submesh)` switches a live dynamic instance to any other material in `SceneContent.materials` without despawning:

```ts
const GRASS = 0, DRY_SOIL = 1, WET_SOIL = 2;
field.material = DRY_SOIL;      // all submeshes
planter.setMaterial(WET_SOIL, 1); // submesh 1 only
```

The object, transform, scale/mirror, tint, UV transform, joints, morph weights, attachments, and labels all stay put. Any alpha mode (`opaque`, `mask`, `blend`, `additive`) swaps freely with zero shader compilation, and shadow views refresh automatically when shadow behavior changes (such as switching between `opaque` and `mask`, or to/from `blend`/`additive`). The new material must match the submesh's baked UV state. Statics can't swap materials because they're baked into chunk bundles at build time.

An imported model can declare finishes of its own with `KHR_materials_variants`. Wrap it in `withVariants` from `zorzajs/variants` before `createScene`, then call `selectVariant(object, name)`. The wrapper loads the textures and materials of every variant with the scene. The [reference](../reference/api/variants.md) lists what it refuses.

## Move the camera

`createOrbit` turns around an object. `zorzajs/controls` adds a flying camera, a map camera and an arcball.

```ts
import { createFlight, createMapControls } from 'zorzajs/controls';

const canvas = document.querySelector('canvas')!;
const camera = engine.createCamera();
const map = createMapControls(camera, canvas, { distance: 30, minPitch: 0.6, damping: 0.08 });
engine.start(scene, camera, dt => { map.update(dt); });

// Later, fly from wherever the map left the camera.
map.remove();
const flight = createFlight(camera, canvas, { keyTarget: window });
```

Remove one control before you attach the next, or both will answer the same drag. A tool that drags things in the scene takes its pointer with `claimPointer`, so the camera stays still under it. See the [control reference](../reference/api/controls.md).

## Groups and tags

Parenting one instance to another suits a turret on a tank. For a node without a mesh, such as a hinge, a cart that carries a lamp and a camera, or a room to remove as a whole, create the scene with `{ groups: true }`.

```ts
const hinge = scene.createGroup({ name: 'hinge', position: [1, 0, 0] });
hinge.add(scene.add('door', { position: [0.5, 0, 0] }));
hinge.rotation.y = -Math.PI / 2;
```

To build the same room twice, take a prefab of its group. `createPrefab(room)`, from `zorzajs/prefabs`, returns a snapshot, and each `prefab.spawn({ position })` adds a copy with its own lamp, camera, door and animation clocks, which `copy.remove()` takes out together. Meshes, materials and textures are shared. The [reference](../reference/api/prefabs.md) says what a copy holds.

Move the node, not the object you linked. Tags find objects without relying on names: `door.tags.add('interactable')`, then `scene.findByTag({ any: ['interactable'] })`. The [reference](../reference/api/scene.md#groups-and-tags) lists the rules for scale, visibility and removal.

## Teardown

```ts
scene.destroy();  // frees all buffers, textures, lights, instances, and labels for this scene
engine.destroy(); // stops the loop, destroys live scenes, frees shared GPU objects and the device
```

Both are idempotent. After `scene.destroy()`, instance access throws and creating calls (`add`, `allocateJoints`, `createLabels`, `engine.frame(scene, ...)`) throw `EngineError`. Destroying the active scene inside `update` cleanly ends the current frame and stops `engine.start()` before the next tick.

Browse interactive 3D scenes on [zorzajs.vercel.app/examples](https://zorzajs.vercel.app/examples/) or edit one live in the [Playground](https://zorzajs.vercel.app/playground/).

## Next steps

- Need to add, replace, or unload assets and statics while the scene draws? See [Runtime scene edits and world streaming](world-streaming-and-edits.md).
- Need split-screen, portals, or per-view temporal antialiasing? See [Camera views, portals, and temporal rendering](views-portals-and-temporal.md).
