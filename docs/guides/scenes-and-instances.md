# Scenes and instances

How a scene holds things, how to add and remove them while the game runs, how one thing follows another, how to pin an HTML label to something in the world, and how to release it all. For someone who has the [quick start](../start/quick-start.md) running.

## Statics and dynamic instances

A scene has two kinds of content.

| | Static | Dynamic instance |
| --- | --- | --- |
| Declared in | `SceneContent.statics` | `scene.spawn(...)` at any time |
| Moves | Never, after `createScene` | Yes: `setTransform`, `setPosition`, the `transforms` array |
| Cost model | Meshes placed once are merged per chunk and material and drawn from render bundles; chunks outside the view are skipped as units. A mesh placed several times, or of more than 16 384 vertices, is instanced instead. | Culled per instance by bounding sphere; instances of one mesh and material state are drawn together. |
| Can be spawned? | A mesh whose placements were all merged is not uploaded again, so spawning it fails. Set `SceneOptions.keepMergedSources` to keep it spawnable. | Yes |

Use statics for the level and dynamic instances for everything that moves, appears or disappears. The size of a chunk is `SceneOptions.chunkSize` (16 m). See [ARCHITECTURE.md §7](../../ARCHITECTURE.md#7-rendering-srcrender).

## Spawning

```ts
const crate = scene.spawn('crate', { tint: [1, 0.85, 0.85, 1], castShadows: true });
scene.setTransform(crate, 2, 0.5, -1,  0, 0, 0, 1,  1);  // px py pz, qx qy qz qw, uniform scale
scene.setTint(crate, 1, 1, 1, 1);
scene.setVisible(crate, false);
```

`spawn` takes a mesh index or a mesh name and optional `SpawnOptions` (`materials`, `tint`, `lightMask`, `jointOffset`, `visible`, `castShadows`; see the [reference](../reference/api-reference.md#scene)). It reuses the slot of a removed instance when one is free, which allocates nothing; storage grows only when none is. Size `SceneOptions.dynamicCapacity` (default 1024) for the number of instances you expect so that growth stays a load-time event.

Mesh names come from the content. For a pack, a model that is a single mesh has the model's name; a model with several meshes has `<model>#static`, `<model>#<rig>`, `<model>#morph:<node>` for a node with morph targets, or `<mesh>/<k>` for a group split at 65 535 vertices. Spawning by index (`content.models.get('truck')!.meshes[i]`) always works.

Units are metres, +Y is up, -Z is forward, quaternions are `[x, y, z, w]` ([conventions](../../ARCHITECTURE.md#2-conventions)).

## Handles and their limit

`spawn` returns a handle: a non-negative integer below 2^30 with a slot in the low bits and a generation above them. `0` is never a live handle. Every call that takes a handle compares it with its slot's current handle in constant time, and a dead handle makes the call a no-op: `isAlive` is false, `slotOf` is -1, `despawn` is false.

A slot's handles repeat after `scene.generationLimit` reuses of that slot: 16 383 by default, 8 191 when `maxInstances` is 131 071, 1 023 at 1 048 575. Free slots are reused oldest first within each kind of mesh, so at the default a slot reused every frame comes round after about 4.5 minutes at 60 Hz. A handle kept across that many reuses can name a newer instance, and `isAlive` cannot tell. Three ways to be safe, in order of effort:

- drop a handle when you remove the thing it names;
- check kept handles with `isAlive` more often than the wrap period;
- keep the epoch next to a handle you keep for long:

```ts
const boss = scene.spawn('boss');
const bossEpoch = scene.handleEpoch(boss);
// ... much later, possibly after the slot's handles wrapped:
if (scene.isAliveSince(boss, bossEpoch)) scene.setTint(boss, 1, 0.5, 0.5, 1);
```

`stats.instanceGenerationWraps` counts the wraps since the scene started.

## Moving many instances

`setTransform` is cheap. For thousands of movers, write the floats yourself:

```ts
// 8 floats per slot: px, py, pz, scale, qx, qy, qz, qw
const t = scene.transforms;           // read it after spawning: it is replaced when storage grows
const o = scene.slotOf(handle) * 8;
t[o] = x; t[o + 1] = y; t[o + 2] = z; t[o + 3] = 1;
t[o + 4] = 0; t[o + 5] = 0; t[o + 6] = 0; t[o + 7] = 1;
scene.markMoved(scene.slotOf(handle), 1);   // slots [first, first + count)
```

In a fresh scene consecutive spawns get consecutive slots starting at 1, so one `markMoved(firstSlot, count)` can cover a run; after removals there is no such guarantee. Only marked slots are uploaded, so a frame in which nothing moved uploads no transforms. An attached child is written by the attachment resolver; move it through its offset.

## Per-axis scale and mirrors

A transform slot holds one scale. For instances that need three (a fence stretched to a length, a plant that grows taller than wide, a mirrored copy of a building), list their mesh in `SceneOptions.stretch`:

```ts
const scene = await engine.createScene(content, { stretch: ['fence', 'house'] });   // or true: every mesh
const fence = scene.spawn('fence');
scene.setTransformAxes(fence, 0, 0, -4,  0, 0, 0, 1,  6, 1, 0.5);    // px py pz, qx qy qz qw, sx sy sz
const twin = scene.spawn('house');
scene.setScale(twin, -1, 1, 1);                                      // a mirror image
```

- **Every instance of a listed mesh** can take one; its proportions start at 1, so until `setScale` it looks as it would unlisted. `setScale` with unequal or negative components on an instance of an unlisted mesh throws, naming the mesh and pointing to `SceneOptions.stretch`; equal non-negative ones write the uniform scale.
- **Negative components mirror.** An odd number of them reverses the winding; the instance then draws with pipelines whose front faces are clockwise, so back-face culling, double-sided materials, normals, normal maps and shadows all stay right. Two negative components are a rotation by 180°. A change of mirror state moves the instance's items in the draw order once; changing the scale otherwise costs what moving it does, plus 16 bytes of upload.
- **`setTransform` on an instance of a listed mesh** sets its largest axis and keeps the proportions; a negative scale mirrors it through its origin. On an instance of an unlisted mesh a negative `setTransform` scale is not supported.
- **What it costs.** Listing a mesh compiles its stretch and mirror pipelines (one each per material and vertex layout) while the scene loads, and the scene's dynamic instances take 16 more bytes each on the GPU. Every instance of a listed mesh, stretched or not, draws through them: 12 more multiplies and one more load per vertex than an instance of an unlisted mesh. Instances of unlisted meshes draw exactly as before, and a scene without `SceneOptions.stretch` is exactly what it was. So list the meshes that need it, not every mesh.
- **Bulk.** `scene.stretch` holds 4 floats per slot, `rx, ry, rz, 0`: each axis scale divided by the slot's word 3 (`transforms[slot * 8 + 3]`), which must be the largest absolute axis scale. `writeScale(scene.transforms, scene.stretch, slot, sx, sy, sz)` (exported by the engine) splits a scale; then mark both, `markMoved` and `markStretched(firstSlot, count)`. Like `transforms` this is unchecked: a ratio beyond 1 can let the cull drop a visible part.
- **Skinned and morphed instances** take the scale after their joints and morph targets (glTF's order: morph, skin, then the node). Joint matrices are still assumed uniformly scaled.
- **Statics** take three numbers in `StaticInstanceDesc.scale` (and `placeModel`'s `scale`), negative ones too, without being listed. A placement that is merged bakes the scale into its vertices exactly (normals, tangent handedness and the winding of a mirror redone, as the packer bakes node transforms), at no cost per frame; one that stays instanced draws with the stretch pipelines of its mesh.
- **Attachments.** A child of an instance of a listed mesh must be of a listed mesh too (`attach` fails, naming both meshes), because its world can be stretched. Offsets take three more numbers, factors per axis. The child's position is exact. Its rotation and axis lengths are exact when the true product is a rotation times a per-axis scale: always under a mirrored parent whose axes have equal length, under any parent for offset rotations by multiples of 90°, and for a turn about an axis across which the parent's proportions are equal. Otherwise the shear is dropped (the child keeps the right axis lengths, at right angles), and `stats.attachmentsSheared` counts those rows. Mirrors propagate: a child is mirrored when exactly one of its parent and its offset is.
- **Anchors** on a stretched instance follow its stretched surface.

The viewer's `scene=stretch` shows each case. Details: [ARCHITECTURE.md §5](../../ARCHITECTURE.md#instance-data).

## Morph targets

A mesh with morph targets (`MeshDesc.morph`, from a pack or built by hand) has one weight per target. Weights start from the mesh's defaults, or from `SpawnOptions.morphWeights` (`StaticInstanceDesc.morphWeights` for a static, which is fixed). Change them on a dynamic instance with `setMorphWeights`:

```ts
const face = scene.spawn('face', { morphWeights: [0, 0.4] });      // one per target; a wrong length fails
const weights = new Float32Array(2);                              // allocated once, at load
// every frame:
weights[0] = 0.5 + 0.5 * Math.sin(time * 2);
weights[1] = 0.25;
scene.setMorphWeights(face, weights);                             // (handle, weights, offset = 0)
```

`setMorphWeights(handle, weights, offset?)` reads `weights[offset ...]`, one per target; when the array ends sooner the rest keep theirs. It does nothing for a dead handle or a mesh without targets, and allocates nothing. It compares the weights with the ones last written and rewrites only a changed block, which is uploaded at the frame's upload point, so an instance whose weights did not change costs no upload. Spawning with `morphWeights` on a mesh without targets fails. A static placement of a morphed mesh is never merged and keeps its weights for the scene's life. A morphed shadow caster whose weights change refreshes the shadow views that hold it, like a caster that moved. To drive weights from clips, [bind the instance](animation.md#morph-targets).

Limits: a morph mesh draws with the pipeline its material would have, with the morph bit of its feature word set; one engine can number 2 880 such words (materials on morphed meshes, and the material features still to come) over its life, and a scene build past that fails naming the material. The vertex stage of a morph variant reads 7 of the 8 storage buffers WebGPU guarantees by default, so the planned custom shaders written in full do not fit a mesh with morph targets as the limits stand ([ARCHITECTURE.md §20, Limits](../../ARCHITECTURE.md#20-custom-shaders-srcrender-shaders)). Tangent deltas, and normal deltas the file lacks, are covered in the [assets guide](assets-and-packs.md#morph-targets).

## Animated textures: sprite sheets and scrolling

A dynamic instance can move its material's textures on its own with `setUvTransform(handle, scaleU, scaleV, offsetU, offsetV)`: `uv = uv0 × scale + offset`, applied after the material's own placement (`uvScaleOffset`, or the texture transform the file gave), on every submesh. Every instance of one material can show another frame or scroll at its own speed and still draw with the others in one instanced draw.

```ts
import { spriteCell } from 'zorzajs';

const cell = new Float64Array(4);                                     // allocated once, at load
// every frame: a 4 × 4 sheet, cell 0 at the top left, 12 frames a second, each flame starting at its own frame
for (let i = 0; i < flames.length; i++) {
  spriteCell(cell, 4, 4, first[i] + Math.floor(time * 12));            // (out, columns, rows, frame) → [su, sv, ou, ov]
  scene.setUvTransform(flames[i], cell[0], cell[1], cell[2], cell[3]);
}
// a conveyor belt: offset += speed × dt, kept within one tile
beltOffset = (beltOffset - 0.8 * dt) % 1;
scene.setUvTransform(belt, 1, 1, beltOffset, 0);
```

- **`spriteCell(out, columns, rows, frame)`** writes the transform that shows cell `frame` of a sheet of equal cells, numbered row by row from the top left (glTF's UV origin, V down), into `out[0 … 3]` and returns `out`. `frame` wraps both ways, so a running counter is fine, and a fraction is rounded down. Pure and allocation-free. Leave a transparent margin around each cell: filtering at a cell's edge, and smaller mip levels, sample its neighbours.
- **Scrolling.** Add speed × dt to the offset each frame and keep it within one tile (`% 1`): with a repeating sampler (the default) that is the same picture, and a small offset keeps float32's resolution, which an offset that only grows loses (at 4 096 tiles a 1 024-texel texture is placed to the nearest half texel).
- **On top of the material.** The transform acts in the texture space the material places its base colour in: a material that tiles ×6 (`uvScaleOffset: [6, 1, 0, 0]`) scrolled by an offset of 0.5 moves half a tile. A texture the material places on its own (`normalUv`, `ormUv`, `emissiveUv`, or a glTF file whose normal map is tiled differently) keeps its placement relative to the base colour, so the material moves as one: under a scroll a normal map tiled ×2 moves as far on the surface as the base colour does. In formulas: a slot sampled through uv0 samples P ∘ T, and a slot placed on its own samples T_slot ∘ T⁻¹ ∘ P ∘ T, where T is the base colour's placement, T_slot the slot's own and P the instance's transform ([ARCHITECTURE.md §8](../../ARCHITECTURE.md#8-assets)).
- **Shadows follow.** An alpha-tested (`mask`) material's cutout moves in the instance's shadow too, and the shadow views that hold it are refreshed in that frame.
- **What it costs.** Nothing for an instance that never calls it, and nothing at all in a scene that never does: no shader, pipeline or buffer changes. A call that changes a value writes 16 bytes of each of the instance's records and uploads the records (112 bytes per submesh) once at the next frame, like `setTint`; a call with the values the instance already has writes and uploads nothing, so calling it every frame for a sprite that changes frame ten times a second costs ten uploads a second. Measured under Node (i7-12700K): 25–26 ns a call for a one-submesh instance (`setTint` 7 ns), 10 000 instances changed every frame 0.26 ms of CPU and 1.07 MiB of upload.
- **Limits.** Scale and offset only: there is no rotation, because the instance record holds a scale and an offset for uv0 and rotating would change every shader. A negative scale mirrors the texture, but a normal map's tangent frame does not follow the mirror (it is lit as if unmirrored), and a non-uniform scale under a material that turns its normal map on its own turns that frame slightly wrong. Statics have no per-instance transform: spawn whatever must animate its texture.
- **Lifecycle.** A spawn starts at `(1, 1, 0, 0)`, also in a slot reused from an instance that had a transform; a dead handle is a no-op; non-finite values throw.

The viewer's `scene=uvanim` shows sprite sheets at different frames and rates, scrolling belts, a scrolling grille whose shadow moves with its holes, and a placed normal map moving with its base colour.

## Changing an instance's material

`setMaterial(handle, material, submesh?)` gives a live dynamic instance another of the scene's materials in place, without a despawn and a spawn:

```ts
const GRASS = 0, DRY_SOIL = 1, WET_SOIL = 2;                 // indices into SceneContent.materials
const field = scene.spawn('field');
// later, when the field is ploughed and watered:
scene.setMaterial(field, DRY_SOIL);                          // every submesh
scene.setMaterial(planter, WET_SOIL, 1);                     // submesh 1 only (the soil of a two-part planter)
```

- **Which submeshes.** Without `submesh` every submesh of the instance takes `material`, as `spawn(mesh, { materials: [m, m, …] })` would give them. A mesh usually has one submesh per material it was modelled with, so for a mesh of several parts pass the part's index (its place in `MeshDesc.submeshes`, the order `spawn`'s `materials` use).
- **What stays.** The handle and everything set on the instance: transform, per-axis scale and mirror, tint, UV transform (it now moves the new material's textures), joints, morph weights, light mask, visibility, `castShadows`, attachments and anchors.
- **Which materials.** Any of the scene's materials (an index into `SceneContent.materials`), with any alpha mode in place of any other: opaque, `mask`, `blend` and `additive` swap freely, and so do textured, placed, unlit, specular and fogged ones. Like `SpawnOptions.materials`, the material must fit the UVs the submesh was packed with: a material whose texture transform the packer wrote into its own mesh's UVs (one that rotates or mirrors, or reads `TEXCOORD_1`) cannot go on other geometry, and the reverse. Materials cannot be added after `createScene`.
- **No compiling.** A scene compiles, while it loads, the pipeline of every one of its materials on every kind of mesh it has, because `spawn` can already put any material on any mesh; so a swap creates nothing and costs no frame time on the GPU side. If a material ever had no pipeline on a mesh, `setMaterial` would throw an `EngineError` naming the material, saying that pipelines are compiled when a scene is built, rather than compile one in a frame.
- **Errors.** A material or submesh index out of range, a material that does not fit, or one without a pipeline throws before anything changes (on any submesh). A dead handle is ignored, as for `setTint`.
- **Shadows follow.** When what the instance casts changes, the shadow views that hold it are refreshed in that frame: a mask's cutout (another alpha-tested material, or a switch between opaque and `mask`), and a switch to or from `blend` or `additive`, which never cast. A swap between two opaque materials, or between two blended ones, refreshes nothing, as their shadows are the same.
- **What it costs.** Only a submesh whose material changes is written and uploaded (its record, 112 bytes, once at the next frame, with anything else that changed); a call with the material the instance already has does nothing, so calling it every frame with the material of the moment is fine. A swap that changes the draw state moves the instance's items in the draw order once, as a spawn does. Measured under Node (i7-12700K): about 85 ns a call for a one-submesh instance whose draw state changes, 50 ns when it does not, 10 ns for an unchanged one (`setTint` 7 ns).
- **Statics** cannot change material: they are merged by material and recorded into render bundles at build. Spawn whatever must change.

The viewer's `scene=swap` steps a grid of tiles through grass, two soils, a grille, glass, a glow and a metal, the soil of two-part planters through three materials, and a stretched and a mirrored post, under a shadowed light.

## Removing

```ts
scene.despawn(crate);   // dead at once; gone from the picture at this frame's flush
```

`despawn` kills the handle immediately and queues the slot (constant time, no allocation). The frame's one removal point, the flush, runs after your update and before anything is uploaded: it applies the attachment policies of the instance's children, takes its items out of the cull loops and puts the slot into the free pool. Spawning and removing a few thousand instances every frame is measured and supported ([ARCHITECTURE.md §15](../../ARCHITECTURE.md#15-instance-lifecycle-and-attachments-srccorehandlets-srcrenderdynamic-drawsts-srcscene-srcanim), the "Measured" section).

## Attachments

An attachment makes one instance follow another. The child's transform is the parent's transform composed with an offset in the parent's space.

```ts
const cart = scene.spawn('cart');
const stack = scene.spawn('crate');
// offset: px py pz scale qx qy qz qw
scene.attach(stack, cart, { offset: [0.3, 0.42, 0, 1, 0, 0.17, 0, 0.985] });
scene.setPosition(cart, 4, 0, 1);       // the crate follows, with no further call
scene.setAttachmentOffset(stack, [0.3, 0.6, 0, 1, 0, 0, 0, 1]);
scene.detach(stack);                    // stays where it is
```

| Option | Meaning |
| --- | --- |
| `offset` | Offset in the parent's space; default identity. Three more numbers give per-axis factors for a child of a listed mesh ([per-axis scale](#per-axis-scale-and-mirrors)). |
| `keepWorld` | Compute the offset so the child stays where it is now. Overrides `offset`. |
| `joint` | `{ source, index }`: follow joint `index` of an animated instance (an `AnimInstance` from the [animation world](animation.md#attaching-to-joints)). The parent is still the scene instance that is skinned by it. |
| `onParentRemoved` | `'remove'` (default) despawns the child with its parent, so chains cascade within the flush; `'detach'` leaves the child where it is. |

`attach` returns `false` and does nothing when either handle is dead. It fails on a cycle or on a chain deeper than `MAX_ATTACH_DEPTH` (8). Attaching again replaces the child's row. `parentOf(child)` returns the parent handle or 0.

The resolver runs once per frame after the flush, so after your update, your animation update and your physics. When no parent moved it returns without visiting a row (`stats.attachmentsVisited` is 0). Chains compose in double precision, so rounding to float happens once.

## Anchors for HTML interfaces

Build the interface in HTML over the canvas; the engine tells you where things are on screen. An anchor is a world position, or an instance with an offset in the instance's local space (so it turns and scales with it).

With `scene`, `camera`, `crate` and `update` as in the quick start, and a `<div id="labels">` placed over the canvas:

```ts
import { applyAnchorElements, bindAnchorElement, createAnchorElements } from '../../src/engine.ts';

const overlay = document.getElementById('labels')!;
const anchor = scene.addInstanceAnchor(crate, 0, 0.8, 0);   // 0.8 m above the crate's origin
const labels = createAnchorElements(scene.anchors, 16);
const el = document.createElement('div');
el.style.cssText = 'position:absolute; left:0; top:0; will-change:transform';
el.textContent = 'crate';
overlay.append(el);                       // an absolutely positioned layer at the canvas's top-left corner
bindAnchorElement(labels, anchor, el);

engine.start(scene, camera, update, () => { applyAnchorElements(labels); });
```

Every frame the engine projects all anchors in one loop into `scene.anchors.out` (CSS pixels from the canvas's top-left corner, view depth, a visibility flag), allocating nothing and touching no DOM. `applyAnchorElements` puts each element's top-left corner on its point with `transform: translate3d(...)` and writes only when a position moved by more than the threshold (0.1 CSS px by default) or visibility changed, so a still frame makes no style writes. Centre an element with an inner wrapper or a CSS translate of its own.

Positions are in the CSS size you passed to `engine.resize`, whatever the device pixel ratio or internal render scale. The elements are drawn by the browser over the canvas, so scene geometry does not hide them; test occlusion yourself, for example with `pick` from the [input module](input.md#picking) against shapes that stand for the occluders. An anchor on a removed instance is invisible from the next projection on. When a label's target is removed, bind its element to another anchor with `rebindAnchorElement(labels, index, anchor)`, and free the anchor with `scene.removeAnchor`.

To read the numbers yourself: `const o = anchorOffset(scene.anchors, anchor)`, then `scene.anchors.out[o + A_X]`, `A_Y`, `A_DEPTH` and `A_VISIBLE`.

## Teardown

```ts
scene.destroy();    // a level ends
engine.destroy();   // the page drops the canvas
```

`scene.destroy()` releases everything the scene owns: buffers, textures, instances, lights, joints, attachments and anchors. What the engine shares between scenes (pipelines, layouts, the environment) stays. The memory counters in `stats` return to their values before `createScene`, to the byte, unless the engine allocated objects of its own in between (render targets on the first frame and on resize; the bloom and depth-of-field chains when switched on).

After `destroy()`, every handle of the scene is dead: queries and writes are no-ops with the dead-handle answer, and calls that create something (`spawn`, `allocateJoints`, `addAnchor`, `addInstanceAnchor`, `meshIndex`), `internal`, `attachments`, and `engine.frame` or `engine.start` with that scene throw an `EngineError`. Destroying a scene inside the `update` of the frame that renders it is allowed: the frame ends when `update` returns and the canvas keeps the previous image. The loop started with `engine.start` stops before its next frame when its scene is destroyed; call `start` again with another scene. `engine.destroy()` stops the loop, destroys the scenes still alive, releases the engine's own objects and the device. A second call of either does nothing. The engine holds every scene it created until one of the two calls, so a scene you forget stays in the counters.

## The lifecycle page

`examples/lifecycle/index.html` exercises all of this and checks it. Build, serve and open it with `?mode=demo` (the default): things appear and disappear continuously, a cart carries a stack of crates, a walking figure holds a lamp on its hand joint, and HTML labels follow some of them. Other modes: `churn` (steady spawn and despawn of tens of thousands of instances), `shadow`, `anchors`, `teardown` (scenes built, drawn and destroyed again and again). The page's header lists the parameters; `node tools/shot.ts --page examples/lifecycle/index.html` runs its checks and fails when one fails ([GPU testing](../development/gpu-testing.md)).
