# Scene API

The `Scene` that `engine.createScene` returns: its instances, mesh picking, scene edits, points and lines, and the helpers that move instances with physics bodies, exported from `zorzajs`.

## Scene

| Member | Signature / Type | Meaning |
| --- | --- | --- |
| `add(key, options?)` | `Instance` or `ModelInstance` | Use a mesh name or index, or the key of a loaded model. A model shares its pose, tint and visibility across meshes. |
| `instancesAlive`, `maxInstances` | `number` | Live instances and the limit for this scene. |
| `generationLimit` | `number` | Slot reuses before its internal handle repeats. Instances check the full generation. |
| `transforms`, `markMoved` | `Float32Array`, `(first, count) => void` | Bulk 8-float slots (`px, py, pz, s, qx, qy, qz, qw`); re-read after spawns |
| `stretch`, `markStretched` | `Float32Array`, `(first, count) => void` | Bulk 4-float ratio slots (`rx, ry, rz, 0`); pair with `writeScale()` |
| `fields`, `fieldStride`, `fieldOffset(name)`, `markFields` | `Float32Array`, `number`, `(name) => number`, `(first, count) => void` | Bulk instance fields: `fieldStride` floats per slot, field `name` at `fields[slot * fieldStride + fieldOffset(name)]` (`-1` for an undeclared name). Write, then `markFields`; re-read `fields` after spawns. Empty in a scene without fields |
| `materials` | `NamedObjects<Material>` | Read by name or index. `scene.materials.flag.params.wind = [1, 0, 0]` changes a [hook parameter](shaders-and-hooks.md#portable-shader-hooks) for every draw of the material. [Material](#material) lists the values you can change. |
| `screen` | `{ params } ∣ null` | The custom [screen hook](shaders-and-hooks.md#screen-hooks). Null without a hook, with water or after destruction. Assign a number or an array of the declared width. Vector reads return copies. Only changed values upload on the next frame. |
| `volumes` | `NamedObjects<Volume>` | Move a density box with `scene.volumes.smoke.position.set(x, y, z)` or upload density with `scene.volumes.smoke.write(bytes, region?)`. See [Volumetric media](volumes-and-atmosphere.md#volumetric-media). |
| `lights`, `addLight(desc)`, `setLayerIntensity(layer, value)` | `scene.lights.sun.intensity = 2` | [Light updates](../../guides/lights-and-shadows.md) by name or list index. `addLight` returns a `Light`. Call `light.remove()` to free its slot. Layers range from 0 to 7. |
| `allocateJoints`, `freeJoints`, `joints`, `markJoints` | joint buffer management | 12 floats (3×4 row-major) per joint |
| `pick`, `pickBytes` | `(ray, hit: MeshHit, mask?, maxDistance?) => boolean`, `number` | Nearest triangle of a mesh with `pick` along a ray; CPU bytes held for it. See [Mesh picking](#mesh-picking) |
| `pickAll` | `(ray, hits: MeshHit[], mask?, maxDistance?) => number` | From 0.9.0: every such triangle, nearest first. See [Mesh picking](#mesh-picking) |
| `createLines` | `(desc: LinesDesc, options?: LineSetOptions) => LineSet` | World-space points, segments or a strip drawn at sizes in output pixels (`SceneOptions.lines`). See [Points and lines](#points-and-lines) |
| `createGuides` | `(options?: GuidesOptions) => Promise<Guides>` | Grid, axes, bounds, frusta, light shapes, skeletons and normals (`SceneOptions.lines`). See [Guides](#guides) |
| `pickLines` | `(camera, viewport, cx, cy, hit: PrimitiveHit, slop?) => boolean` | The point or segment of a pickable set under a cursor in output pixels. See [Points and lines](#points-and-lines) |
| `lightCulling`, `exposure`, `envIntensity`, `clearColor`, `fog`, `particles` | scene state | Writable runtime fields (`clearColor` & `fog.color` are `Float64Array(3)`; a [transparent](engine.md#transparent-canvas) engine does not use `clearColor`) |
| `ambient` | `Ambient` `{ sky, ground, intensity, direction }` | Hemisphere ambient light (three.js `HemisphereLight`: `intensity × mix(ground, sky, ½(n·direction) + ½)`, diffuse only, added to the environment's diffuse light, not on lightmapped statics). Always present; `sky`, `ground`, `direction` are `Float64Array(3)`. A write applies next frame (one 16² cube remake, `stats.gpuMs.ambient`); the arrays cannot be replaced; a bad value (a negative or non-finite one, a zero direction) never throws in a frame: the scene keeps its last valid ambient light and the problem, naming the field and value, goes once to `EngineOptions.onError` (else the console) until the value is corrected. See [ambient light](../../guides/lights-and-shadows.md#ambient-light-hemisphere) |
| `createGroup`, `findByName`, `findAllByName`, `findById` | `(options?) => SceneNode`, `(name) => SceneNode ∣ null`, ... | Groups, with `SceneOptions.groups`. See [Groups and tags](#groups-and-tags) |
| `findByTag`, `tags` | `({ any?, all? }) => Taggable[]`, `(object) => Tags` | Tags of groups, instances, lights and cameras. See [Groups and tags](#groups-and-tags) |
| `edit` | `() => SceneEdit` | Opens an edit of an editable scene (`SceneOptions.editable`): stage what to add, replace, write and release, then `commit()`. See [Scene edits](#scene-edits) |
| `destroy()`, `destroyed` | utilities | Release scene scope. Related exports: `DEFAULT_MAX_INSTANCES` (`65535`), `parseRgbe(buf)` (decodes Radiance `.hdr` into an `RgbeImage` for `engine.createEnvironment`), and `nodeWorldPose(scene, object, animSource, joint, out, offset?)` (writes a skeleton joint's world pose `[px, py, pz, scale, qx, qy, qz, qw]` into `out`) |

Two bulk helpers ship alongside `Scene`: `writeScale(transforms, stretch, slot, sx, sy, sz)` returns the mirror parity (`0 | 1`), and `spriteCell(out, cols, rows, frame)` writes UV scale/offset for a sprite sheet frame and returns `out`.

Instance setters reject components that cannot be stored as finite float32 values. Writes through the bulk arrays are unchecked.

## Instance

`const crate = scene.add('crate', { position: [0, 2, 0] })` puts a crate two metres above the origin. Its views read and write the scene directly. After removal, even a view you kept throws on access. Check `crate.alive` if another part of the game can remove it.

<!-- members: zorzajs Instance -->

| Member | Meaning |
| --- | --- |
| `tags` | Its tags, in a scene with `SceneOptions.groups`. See [Groups and tags](#groups-and-tags). |
| `position` | Local Position in metres. Defaults to the origin. |
| `rotation` | Local Rotation in radians. Starts at zero in XYZ order unless supplied. |
| `quaternion` | The same rotation as a unit Quaternion, initially [0, 0, 0, 1]. |
| `scale` | Read a Scale or assign a number or three axis factors. Defaults to 1. |
| `worldPosition` | Read the current world coordinates including parent transforms before the next frame. An object in a group, or attached to one that is, reads the last frame's: ask its group node. |
| `parent` | Assign another Instance or model joint in the scene to use the current pose as a local offset. Assign null to detach in place. Reading `parent` returns the owning instance for a joint. Maximum depth 8. A parent moves its children and does not hide them: `visible` is each object's own. |
| `follow` | Call `follow(body, { interpolate: true, offset: [0, 0, 0] })` to copy a physics pose before child transforms each frame. The offset is in body-local metres. Detach first. Call `follow(null)` before writing position or orientation. Removing the body leaves the last pose. |
| `tint` | Multiplies the material’s base color. Read linear channels. Assign a hex sRGB color or linear RGB or RGBA. |
| `visible` | Set false to hide the object and skip it in picks. |
| `castShadows` | Whether it casts shadows, default true. From 0.9.0. |
| `visibility` | Nonzero bits tested against the camera's, each view's and pick's mask, default 1. Shadows ignore them: what a view leaves out still casts. From 0.9.0. |
| `lightMask` | Its light channels, default all. A light reaches it when the two masks share a bit. From 0.9.0. |
| `material` | Read the first submesh's material index. Assign to replace all submesh materials. |
| `setMaterial` | Call `setMaterial(material, submesh)` for a single submesh, numbered from zero. |
| `uvScale` | UvPair of texture scale factors, initially [1, 1]. |
| `uvOffset` | UvPair of texture offsets, initially [0, 0]. |
| `user` | UserValues for shader hooks. |
| `params` | Read or write a declared instance field by name, e.g. `crate.params.glow = 1`. |
| `setMorphWeights` | Call `setMorphWeights(weights, offset = 0)` with one number per morph target starting at offset. |
| `on` | Call `on(type, listener)` on a pickable mesh. Returns the instance. |
| `off` | Call `off(type, listener)` with the same function to unsubscribe. |
| `slot` | Current slot in the scene's bulk arrays. Re-read the arrays after adding objects. |
| `alive` | False after removal or scene destruction, even if another instance reuses this slot. |
| `remove` | Call once to release the slot at the next flush. Returns false on subsequent calls. |

## AddOptions

Supply either rotation or quaternion. Set `pick` and `stretch` on the mesh before creating the scene.

<!-- members: zorzajs AddOptions -->

| Member | Meaning |
| --- | --- |
| `position` | [x, y, z] in metres, default [0, 0, 0]. |
| `rotation` | [x, y, z, order?] in radians, default [0, 0, 0, 'XYZ']. |
| `quaternion` | Unit [x, y, z, w], default [0, 0, 0, 1]. |
| `scale` | One factor or three, default 1. Unequal or negative factors need `stretch: true`. |
| `parent` | Instance or model joint in this scene, default null. |
| `onParentRemoved` | Default 'remove' removes the child. 'detach' keeps it in place. |
| `tint` | Hex sRGB or linear RGB or RGBA, default [1, 1, 1, 1]. |
| `visible` | Draw the object, default true. |
| `material` | Override all parts with one material, default the mesh's own. |
| `materials` | Override each submesh in order, default the mesh's own. |
| `castShadows` | Default true. A blended material needs a hook with positive [`shadowOpacity`](shaders-and-hooks.md#partial-shadows) to cast a shadow. |
| `visibility` | Nonzero bits tested against the camera's or view's mask, default 1. Shadows ignore them. |
| `lightMask` | Light channel bits, default all. A light reaches the object when the two masks share a bit. |
| `user` | Three numbers for hooks, default [0, 0, 0]. |
| `params` | Named fields from SceneOptions.instanceFields, each with its declared default. |
| `morphWeights` | One weight per target, default MorphDesc.weights. |
| `jointOffset` | First joint in the scene buffer, default 0. |

From 0.9.0 `castShadows`, `visibility` and `lightMask` are properties of the object too, as `visible` and `tint` are. A write
takes effect in the next frame, picking and shadows included, and allocates nothing. A pooled bullet mark takes the
lamps of the room it lies in with `mark.lightMask = bits`.

## Pose and shader views

After a quaternion write, physics update or external rotation change, set all angles together before editing one angle. To recover a triple in a chosen order use `quat.toEuler(out, crate.quaternion, 'YXZ')` from `zorzajs/core`.

### Position

<!-- members: zorzajs Position -->

| Member | Meaning |
| --- | --- |
| `x` | Writable metres x. |
| `y` | Writable metres y. |
| `z` | Writable metres z. |
| `set` | `set(x, y, z)` writes all components and returns this view. |

### WorldPosition

<!-- members: zorzajs WorldPosition -->

| Member | Meaning |
| --- | --- |
| `x` | World metres x. |
| `y` | World metres y. |
| `z` | World metres z. |

### Rotation

<!-- members: zorzajs Rotation -->

| Member | Meaning |
| --- | --- |
| `x` | Writable radians x. |
| `y` | Writable radians y. |
| `z` | Writable radians z. |
| `order` | Euler order retained by set when omitted. |
| `set` | `set(x, y, z, order?)` writes all components and returns this view. |

### Quaternion

<!-- members: zorzajs Quaternion -->

| Member | Meaning |
| --- | --- |
| `x` | Unit quaternion component x. |
| `y` | Unit quaternion component y. |
| `z` | Unit quaternion component z. |
| `w` | Unit quaternion component w. |
| `set` | `set(x, y, z, w)` writes all components and returns this view. |

### Scale

<!-- members: zorzajs Scale -->

| Member | Meaning |
| --- | --- |
| `x` | Scale factor x. |
| `y` | Scale factor y. |
| `z` | Scale factor z. |
| `set` | `set(x, y, z)` writes all components and returns this view. |

### Tint

<!-- members: zorzajs Tint -->

| Member | Meaning |
| --- | --- |
| `r` | Linear channel r. |
| `g` | Linear channel g. |
| `b` | Linear channel b. |
| `a` | Linear channel a. |

### UserValues

<!-- members: zorzajs UserValues -->

| Member | Meaning |
| --- | --- |
| `x` | Shader value x. |
| `y` | Shader value y. |
| `z` | Shader value z. |
| `set` | `set(x, y, z)` writes all components and returns this view. |

### UvPair

<!-- members: zorzajs UvPair -->

| Member | Meaning |
| --- | --- |
| `x` | Writable texture coordinate component x. |
| `y` | Writable texture coordinate component y. |
| `set` | `set(u, v)` writes all components and returns this view. |

## InstancePointerEvent

The first listener loads pointer handling. The last canvas frame determines the nearest hit. With `frameViews`, each hit uses the displayed rectangle, visibility mask and camera projection at that point. A texture-only pass leaves canvas picking unchanged. A pickable static in front blocks the event. Events never bubble to a parent. You may keep the event. A touch enters only while pressed.

<!-- members: zorzajs InstancePointerEvent -->

| Member | Meaning |
| --- | --- |
| `type` | pointerdown, pointerup, pointermove, pointerover, pointerout or click. A click needs a press and release on the same object. |
| `object` | The Instance receiving the event. |
| `point` | World [x, y, z] in metres. For pointerout this describes the new hit, or NaN components on a miss. |
| `normal` | Front-facing unit normal in world space, NaN components on a miss. |
| `distance` | Metres along the ray from the near plane, Infinity on a miss. |
| `x` | CSS pixels from the left of the canvas. |
| `y` | CSS pixels from the top of the canvas. |
| `button` | DOM button number, −1 for movement without a button change. |

## Many

Import `addMany` from `zorzajs`. `addMany(scene, mesh, count)` reserves a positive whole number of consecutive slots. Each starts at the origin with scale 1. Individual slots have no Instance, parent or listeners. A [pick](#mesh-picking) names one by `hit.block` and `hit.blockIndex`.

<!-- members: zorzajs Many -->

| Member | Meaning |
| --- | --- |
| `capacity` | Number of slots reserved. |
| `count` | Number drawn from the start, initially capacity. Set from 0 to capacity. |
| `transforms` | Read this Float32Array each frame. Each group of eight holds x, y, z in metres, uniform scale and quaternion x, y, z, w. |
| `changed` | Call `changed(first = 0, count = this.count - first)` after writing poses. The range must fit the block. |
| `alive` | False once removed or the scene is destroyed. |
| `remove` | Remove the entire block. Returns false if already removed. |

## Material

An entry of `scene.materials`, shared by every draw that uses the material. A write applies from the next frame in every view.

```ts
scene.materials.painted.roughness = 0.3;
```

A bad value throws an `EngineError` that names the material and the field. A write that changes nothing uploads nothing. A read of `color` or `emissive` allocates an array; writes do not allocate.

<!-- members: zorzajs Material -->
| Member | Type | What it does |
| --- | --- | --- |
| `color` | read `readonly number[]`, write `string \| ArrayLike<number>` | Base color: `'#rrggbb'`, `'#rgb'` (sRGB) or three linear numbers. |
| `alpha` | `number` | Opacity, 0 to 1. An `'opaque'` material refuses a new value. |
| `emissive` | read `readonly number[]`, write `string \| ArrayLike<number>` | Emitted color, linear RGB, may exceed 1. Lit materials only. |
| `metallic` | `number` | 0 dielectric to 1 metal. Lit materials only. |
| `roughness` | `number` | 0 to 1. Lit materials only. |
| `normalScale` | `number` | Normal map strength, any finite number. Refused on unlit and impostor materials. |
| `occlusionStrength` | `number` | 0 to 1. Refused on unlit and impostor materials. |
| `params` | `Params` | Values of the material's [hook parameters](shaders-and-hooks.md#portable-shader-hooks). |
| `setTextureTransform` | `(slot, offsetU, offsetV, rotation, scaleU, scaleV) => void` | Moves a slot listed in [animatedUv](../../guides/materials.md#animating-a-material). Rotation in radians, offsets in tiles. |

## Mesh picking

`MeshDesc.pick: true` opts meshes into triangle picking. `scene.pick(ray, hit)` then finds the nearest triangle along a ray among the static placements and the live, visible dynamic instances of those meshes.

```ts
import { createMeshHit } from 'zorzajs';
import { rayFromCss } from 'zorzajs/input';

for (const mesh of content.meshes) {
  if (mesh.name === 'tile' || mesh.name === 'piece') mesh.pick = true;
}
const scene = await engine.createScene(content);
const ray = new Float32Array(6), hit = createMeshHit();

canvas.addEventListener('pointerdown', (e) => {
  rayFromCss(ray, e.offsetX, e.offsetY, canvas.clientWidth, canvas.clientHeight, camera.invViewProj);
  if (scene.pick(ray, hit) && hit.object) select(hit.object, hit.uv[0], hit.uv[1]);
});
```

- The scene copies only the pickable meshes, while it loads. A scene without pickable meshes holds nothing, and its `pick` throws `EngineError`.
- A copy holds positions (6 B per vertex, the mesh's own 16-bit ones), uv0 (4 B per vertex), indices (2 B each, 4 B above 65,536 vertices) and a hierarchy over the triangles (about 12 B per triangle). A mesh that deforms under `'posed'` keeps positions of 12 B.
- Each static placement of a pickable mesh takes 40 B, and about 40 B more in the hierarchy over the placements. `scene.pickBytes` reports the total.
- A pickable mesh is static, or rigid parts stored as joints: a skinned mesh in which every vertex of a triangle follows one joint at full weight, which is how the packer stores animated and selected (`--node`) nodes. The ray meets each part where its joint puts it, at the instance's `jointOffset`. A mesh that deforms or has morph targets needs `pick: 'posed'`, else `createScene` fails with `EngineError`, as it does for an invalid index buffer.
- From 0.9.0, `pick: 'posed'` hits a mesh where skinning and morph targets put it now: morph weights first, then the blend of the joint matrices. The picker also keeps rest positions, joints, weights and position deltas (6 B per vertex and target).
- With `'posed'`, a ray that misses the bounds of the pose poses nothing. Otherwise the pick poses every vertex of that instance on the CPU and tests every triangle. One instance of 10,000 vertices and 20,000 triangles took about 0.5 ms on a desktop CPU under load, a preliminary figure. Meshes that are static or rigid parts keep their hierarchy, also with `'posed'`.
- From 0.9.0, uv0 is kept only for a mesh whose uv0 varies. With `SceneOptions.pickUv: false` none is kept, and `hit.uv` is 0, 0.
- From 0.9.0, `pick(ray, hit, mask, maxDistance)` and `pickAll(ray, hits, mask, maxDistance)` take only hits with `t` below `maxDistance`. Pass `0xffffffff` as `mask` to see everything. A short ray also costs less.
- `scene.pickAll(ray, hits, mask?)` writes every hit into `hits`, records made by `createMeshHit`, nearest first, and returns how many there are. A number above `hits.length` means that only the nearest `hits.length` were kept.
- For `pickAll` a triangle is one hit, so a ray through a shared edge can hit two. The entries of the array are reordered, and those past the count are reset. It allocates only for an array longer than any before.
- An edit may add a mesh with `pick: true` that deforms: it commits, and the refusal is thrown once, by the next `engine.frame`.
- Scene edits are followed: an added mesh with `pick: true` can be picked once its edit publishes, and a released one no longer. The scene must have had at least one pickable mesh in `createScene`. From 0.9.0 static placements that an edit adds are picked too, with the number `addStatics` gave as `hit.staticIndex`, until an edit removes them.
- From 0.9.0 an edit makes these copies and their hierarchies while it is prepared, in slices of its `budgetMs`, and publishing only installs them. That covers added and replaced meshes and the hierarchy over the placements, on both backends. `EditReport.slices` and `longestSliceMs` count the work.
- From 0.9.0, a model of `createScene({ models })` takes `pick` on its entry, for every mesh of it: `{ ...hero, pick: 'posed' }`. A hit names the object that `scene.add` returned.
- `MeshHit` (`createMeshHit()`, cleared manually with `resetMeshHit(hit)`) says what was hit:
  - `object` is the Instance, or null for a static, a bulk instance or a miss.
  - `block` and `blockIndex` are the [`addMany`](#many) block and the instance in it, below its `count`; else null and `-1`.
  - `sourceNode` and `sourceInstance` name a copy made from an `EXT_mesh_gpu_instancing` node: the glTF node and the instance in its accessors' order. For a [shared](packer.md#shared-geometry) copy of a repeated node, that node and `-1`. Else `-1`, as in packs made before 0.9.0.
  - `staticIndex` is its index in `SceneContent.statics`, or `-1`.
  - `mesh`, `submesh` and `triangle`; the triangle's indices start at `firstIndex + 3 × triangle` of the submesh.
  - `t` is the distance along the ray and `point` the place.
  - `normal` is the unit front side of the triangle in the world, mirrors included.
  - `uv` is uv0 at the hit, before the instance's UV transform.
  - A miss resets it to `t = Infinity` and `mesh = -1`.
- Instances are placed as they are drawn, with per-axis scale and mirrors (`MeshDesc.stretch`). A pick reads the transforms as they are now, so it sees pose changes, visibility changes and removal at once. Attached children are where the last frame put them.
- Both sides of every triangle count, whatever the material culls. Hidden instances and hits behind the ray origin do not.
- The test runs on the CPU, so it gives the same answer on every backend, and allocates nothing. From 0.9.0 it finds static placements through a hierarchy over them, so their number matters little. It visits every dynamic instance of the pickable meshes and rejects most by a sphere. Each instance left walks its mesh's hierarchy, nearest boxes first.
- From 0.9.0, publishing an edit that adds many placements, or removes many, builds the hierarchy over them again. That is work of that frame, a few milliseconds for 10,000 placements.

## Groups and tags

A scene created with `{ groups: true }` has groups: nodes without a mesh that instances, lights, cameras, packed scene nodes and other groups hang from. Without the option their code is not downloaded and every member of this section throws.

```ts
const scene = await engine.createScene(content, { groups: true });
const cart = scene.createGroup({ name: 'cart', position: [2, 0, 0] });
cart.add(scene.add('crate', { position: [0, 1, 0] }));
cart.add(scene.addLight({ kind: 'point', position: [0, 2, 0], range: 6 }), { name: 'lamp' });
cart.rotation.y = Math.PI / 2;

const door = scene.add('door');
door.tags.add('interactable', 'door');
scene.findByTag({ all: ['interactable', 'door'] }); // [door]
```

<!-- members: zorzajs SceneNode -->

| Member | Meaning |
| --- | --- |
| `id` | Unique in the scene: yours (`options.id`), else `node-1`, `node-2` and so on. A taken id is refused. |
| `name` | A display name or null. Names may repeat: `findByName` returns the first in creation order, `findAllByName` all. |
| `data` | Your own value. The engine does not read it. |
| `object` | The linked instance, light, camera or packed node, or null for a group. |
| `parent`, `children` | The group above, and the children in the order they were added. |
| `position`, `rotation`, `quaternion`, `scale` | The pose in the parent's space. |
| `worldPosition` | The composed position, read-only. |
| `visible` | The node's own flag. A hidden node hides its subtree, and each child keeps its own flag. Cameras are not affected. |
| `tags` | The node's tags. A node that links an instance, light or camera shows that object's tags. |
| `add(child, options?)` | Appends a group or an object and returns its node. `options` (`LinkOptions`: `name`, `id`, `data`) are for objects. |
| `detach({ keep? })` | Leaves the parent. `'world'` (the default) keeps the place, `'local'` keeps the numbers. A group becomes a root. A linked object is free again and its node is gone. |
| `remove({ releaseChildren? })` | Removes the node and its subtree: instances, lights and packed nodes leave the scene, cameras are only unlinked. With `releaseChildren`, the children stay in place under this node's parent. |
| `traverse(fn)` | This node and everything under it, parents first. |
| `alive` | False once the node, its object or the scene is gone. Other members then throw. |

- `add` keeps an object's numbers and reads them in the group's space, as `parent` does for instances. A packed node is the exception: it stays where it is, because its vertices already hold its place. Link it with `group.add(model.node(source))`; the node carries its whole subtree. A part or a subtree that was moved through another packed node before stays where that left it.
- `detach` leaves a packed node shown or hidden as its group node's own flag was. One hidden that way is shown with the placement's `setVisible(source, true)`. `remove` ends the handles of the whole subtree (`alive` is false).
- A linked object is posed by its node. Setters of its position, rotation, scale and parent throw for an instance. Writes to a linked light's or camera's pose, and bulk writes to a linked instance's slot, are overwritten the next time the node moves. `visible` of a linked instance or light is its own flag. Hiding a group hides what is in it.
- An object attached with `parent` to one in a group is not in the group. It keeps following and stays drawn, as under `parent.visible = false`. Set its own `visible`, or link a group that holds both.
- The poses are written once a frame, after your update and followed bodies and before animation and attachments, and only for subtrees that changed. `worldPosition` of a node is current at once. A linked object reads its new pose after the frame.
- A group's scale is one number. Unequal axes are accepted only on a group without children, and a negative scale is refused, because an instance slot cannot hold shear. A linked instance of a `stretch: true` mesh keeps its own scale per axis and mirror.
- A chain holds at most 64 nodes, and a cycle is refused before anything changes. An instance that has a `parent`, or follows a body, cannot be linked.
- `object.tags` (instances, lights, nodes) and `scene.tags(object)` (also cameras) have `add`, `remove` and `has`. `findByTag({ any, all })` returns the live objects with one of `any` and every one of `all`, in the order each got its first tag. Removed objects drop out, and a new object in a reused slot has no tags.

## Scene edits

A scene created with `SceneOptions.editable` changes while it draws. `scene.edit()` opens a `SceneEdit`. You stage changes on it, and `commit()` queues the edit. The edit's uploads and program compiles run while frames go on, and the whole edit takes effect between two frames.

At that point `commit()` resolves with an `EditReport` (`revision`, `removedStatics`, `released`, `retained`, `uploadBytes`, `slices`, `longestSliceMs`). Edits of a scene publish one after another, in the order committed. Both backends apply every field, and an edit not yet published leaves every frame drawing the scene as it was.

A prepared edit publishes at the next frame's publish point, before the frame's removals and draws. Since 0.9.0 it publishes at once when no frame came for 50 ms (a loading screen, a stopped loop, a hidden tab). If the frames stop later, it waits at most 50 ms. `await edit.commit()` then resolves, and the next `engine.frame` draws the change. A game that draws at least every 50 ms publishes each edit at a frame, one edit a frame.

```ts
const scene = await engine.createScene(content, { editable: true });
const edit = scene.edit();
const texture = edit.addTextures([crateTexture], { group: 1 });
const material = edit.addMaterials([{ name: 'crate', colorTexture: texture }], { group: 1 });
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
| `addTextures`, `addMaterials`, `addMeshes` | `(descs, EditAddOptions?) => number`, where `group` owns what is added (default: the scene): the index of the first. Descriptions get `createScene`'s checks when staged; a material names textures, a mesh names materials, by the indices these return. A material an edit adds cannot be glass or name a shader definition; from 0.9.0 it may be the scene's first with a coat, a sheen or another extension. A mesh it adds cannot have morph targets, a secondary UV set or, from 0.9.0, `stretch: true`. Its vertex attributes come with it, from 0.9.0 |
| `addStatics(descs)` | Static placements (`EditStaticDesc`: `StaticInstanceDesc` with `group?`), each in its group (default 0). `merge: false` keeps a placement instanced, so its mesh's vertices can be updated |
| `materialPairs(pairs)` | In a scene with a list of [`materialPairs`](scene-options.md#programs-per-material), asks for more `[mesh, material]` pairs than the edit's meshes and statics show. With `'all'` it does nothing |
| `removeStatics(group)` | Removes a group's statics; its assets stay |
| `replaceTexture(index, desc)`, `replaceMesh(index, desc)` | A new texture or mesh at the same index. A texture keeps its usage; a mesh keeps its name, layout, submesh count, materials and geometry features |
| `updateMesh(index, desc)` | New vertices for a mesh built with `buildMesh`'s `mutable: true`, built again with the mesh as its `ranges`: only the vertices whose bytes changed go up. Refused while a merged static places the mesh |
| `writeTextureRegion(index, region, data, layout?)` | Writes a rectangle of RGBA8 texels to an editable texture (`editable: true` on its description: RGBA8 at its image's size on every tier). The texels are copied when staged; writes apply in staging order |
| `claim(group, refs)`, `release(refs)`, `releaseGroup(group)` | Ownership: `claim` makes a group one more owner of existing assets (a texture two levels share); `release` frees assets nothing refers to; `releaseGroup` removes the group's statics and frees what only it owned and nothing uses (the rest becomes the scene's: `EditReport.retained`) |
| `commit(options?)`, `abort()`, `state` | `commit({ budgetMs? })` queues the edit or retries a failed one with the same indices; `abort()` gives it up unless it has published. On WebGPU the prepare's CPU work (the static chunks it plans and records, and those it records again when the material set grows) runs in slices of `budgetMs` (default 4), one slice a frame while the engine draws. Since 0.9.0, with no frame for 100 ms (no loop, a hidden tab) the slices follow each other. Since 0.9.0 the merge of one chunk is cut too, between statics and runs of vertices; no frame draws a half-built chunk. A step that alone runs longer makes a longer slice. The report gives `slices` and `longestSliceMs`, timed from the end of the prepare's loading: decoding and uploading textures, compiling pipelines and writing materials and added meshes await the GPU and are not counted. On WebGL 2 statics are instances spawned at the publish point; the pages of added meshes are made and filled in slices, each megabyte counted as 0.7 ms. Picking copies are sliced on both backends, and their slices follow each other in tasks ([Mesh picking](#mesh-picking)) |

An edit takes `EditMeshDesc`, a `MeshDesc` with `mutable` (vertices may be updated), and `EditTextureDesc`, a `TextureDesc` with `editable` (rectangles may be written; RGBA8 usages, not normal maps).

A material an edit adds may name any hook in the scene's `SceneOptions.hooks`, with its own `hookParams` and `hookTextures`. The hook may be one that no material used when the scene was created:

```ts
const scene = await engine.createScene(content, { editable: true, hooks: [sway] });
const edit = scene.edit();
const cloth = edit.addMaterials([{ name: 'cloth', hook: 'sway', hookParams: { amount: 0.2 } }]);
const flag = edit.addMeshes([flagMesh(cloth)]);
edit.addStatics([{ mesh: flag, position: [0, 2, 0] }]);
await edit.commit();
scene.materials[cloth].params.amount = 0.4;
```

The hook's programs, shadow programs included, compile while the edit is prepared. `addMaterials` throws `EngineError` when the scene did not register the hook, and for a parameter or texture the hook does not declare. The commit fails when a mesh lacks an attribute the hook reads, and when the hook's textures do not fit the device.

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

`LineSetOptions` takes `world` (a column-major 4 × 4 model-to-world matrix, default identity), `label`, `fog` (`false` keeps the set clear of the scene's fog) and `pickable` (default `false`). A `LineSet` has `update(desc)`, `setWorld(matrix)`, `visible`, `alive` and `remove()`, and reports `pointCount` and `segmentCount` (a strip's joins count as points), a `handle` unique in the scene, `desc`, `world` and a `version` that each update bumps. Destroying the scene frees its sets.

Two options choose where and how a set is drawn:

- `mask`: a non-zero 32-bit integer of visibility bits. A camera draws the set only when its mask overlaps it, as with instances: a view's `mask`, or `camera.mask` without views. The default is every bit. `pickLines` ignores it.
- `onTop` (default `false`): draws the set last in the view's scene pass, without a depth test and without writing depth.

`set.mask` and `set.onTop` may be changed.

Three more options, `hook`, `hookParams` and `user`, let a [vertex hook move the set](shaders-and-hooks.md#point-and-line-hooks) on the GPU.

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

## Guides

`scene.createGuides(options?)` returns a `Promise<Guides>`: helpers made of line sets, for a scene with `SceneOptions.lines`. The first call loads their code. Guides are not picked, cast no shadow and take no fog.

```ts
const guides = await scene.createGuides({ mask: 2 });
const box = guides.bounds(crate, { oriented: true });
crate.position.x += 1;
box.update();
box.remove();
```

`GuidesOptions` is `mask` (visibility bits, as `LineSetOptions.mask`; default every view) and `onTop` (default `false`). `guides.mask` may be written to move every guide to other views. `guides.remove()` removes them all.

| Method | Draws | Options |
| --- | --- | --- |
| `grid(options?)` | A square grid in the XZ plane | `spacing` 1 m, `extent` 10 m (half the side), `major` 10 (every tenth line in `majorColor`), `position`, `color`, `majorColor`, `width` |
| `axes(options?)` | X red, Y green, Z blue | `size` 1 m, `width` 2 px, `object` to follow, or `position` and `quaternion` |
| `bounds(object, options?)` | The mesh box of an instance, or of every part of a model instance | `oriented` (default `false`: world axis-aligned), `color`, `width` |
| `frustum(camera, options?)` | The 12 edges of a camera's view volume | `length` 10 m: view depth of the far rectangle; an orthographic camera stops at its `far`. `color`, `width` |
| `light(light, options?)` | A spot light's cones, a point light's three range circles, a directional light's arrow | `position` and `length` (1 m) for a directional light, `color`, `width` |
| `skeleton(model, options?)` | Joints and bones of a model instance with a skeleton | `color`, `width` |
| `normals(object, options?)` | One line per vertex of a mesh with `pick: true` | `length` 0.1 m, `mesh`, `color`, `width` |

The option types are `GridOptions`, `AxesOptions`, `BoundsOptions`, `FrustumOptions`, `LightGuideOptions` and `NormalsOptions`; `skeleton` takes the `color` and `width` that the others share.

Each returns a `Guide` with `update()`, `visible`, `remove()` and `alive`. `update()` reads the source again and allocates nothing. It throws after `remove()` and when the object or light was removed. A second `remove()` does nothing.

- A frustum reads the camera as last updated (`updateCamera`, or a frame that drew it). `length` must be beyond `near`.
- Bounds and normals use the mesh at rest: skinning and morph targets do not change them.
- `normals` computes area-weighted normals from the triangles. Pass the object's `MeshDesc` as `mesh` to draw its stored normals.
- A skeleton shows the pose of the last frame's animation update, so call `update()` after `engine.frame`.
- The colours are linear RGBA. `width` is in output pixels.


## Simulation helpers

Exported from `zorzajs` (`src/scene/body-bindings.ts`, `src/scene/simulation-update.ts`). Choose `Instance.follow` for automatic updates or use bindings to copy poses at a specific point in your loop. They run the frame of the [manual loop](../../start/first-game.md#5-the-frame-loop) in fewer lines. A game that owns its loop can call each piece itself instead.

### Body bindings

`createBodyBindings(capacity = 64) => BodyBindings` records which body moves which dynamic instance. The table grows past `capacity` when needed.

| Member | Signature | Meaning |
| --- | --- | --- |
| `bind` | `(instance, body) => void` | Bind an Instance to a Body or body ID. Binding an instance again replaces its body. |
| `unbind` | `(instance) => boolean` | Removes the instance's binding; false when it had none |
| `bodyOf` | `(instance) => number` | The bound body ID, or 0 |
| `sync` | `(scene, world, interpolate = true) => number` | Copies every bound body's pose to its Instance and returns the number copied. Drops each binding whose instance or body handle is dead, so a stale binding never moves a recycled slot. Allocation-free. |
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

## Packed models

```ts
import { loadModel } from 'zorzajs';

const hero = await loadModel('hero.zpack');
hero.events.push({ clip: 'walk', time: 0.3, name: 'step' });
const scene = await engine.createScene({ models: { hero } });
const actor = scene.add('hero', { position: [0, 0, 2] });
actor.play('walk', { fade: 0.3 });
```

For a pack with multiple models, pass `{ name }` to `loadModel` (`LoadModelOptions`); `init` goes to `fetch`, with headers or a signal. The scene reads textures for the current device. Material names start with the model key, for example `hero/skin`. Reusing the same loaded model under another key shares the first key's content. Edit shared materials through `scene.materials['hero/skin']`. A model rejects the `material` and `materials` options, access to `actor.material` and calls to `actor.setMaterial`. Use `statics: [{ model: 'room' }]` for fixed, unanimated scenery.

The engine advances animation after the game update and before it resolves attachments. `actor.clips` lists clip names. `play` takes `PlayOptions`: `fade` in seconds (0.2), `loop` (true), `speed` (1) and `restart` (false). `stop` takes `StopOptions`, whose `fade` (0.2) returns to the rest pose. Listen with `actor.on('step', fn)` and unsubscribe with `actor.off('step', fn)`.

With `actor.play('walk', { loop: false })`, the clip holds its final pose and sends `end` once. Starting another clip inside a listener defers its first update until the next frame, including a zero-duration clip. Changing the graph preserves the names of markers already queued. The player reuses the event object. Copy any values you need after the callback returns.

To drive the same actor with a state machine, supply a graph. This example assumes the model also has an idle clip.

```ts
actor.setGraph({
  params: { speed: 'float' },
  layers: [{
    states: { idle: 'idle', moving: { motion: 'walk', speed: 'speed' } },
    transitions: [
      { from: 'idle', to: 'moving', when: ['speed > 0'] },
      { from: 'moving', to: 'idle', when: ['speed <= 0'] },
    ],
  }],
});
actor.params.speed = 1;
```

With a graph, `actor.play('moving')` selects a state in the first layer. Set `loop` on the state. Passing it to `play` throws. Graph states do not emit the clip player's automatic `end`. Use a clip marker or an exit-time transition. Call `actor.trigger(name)` for a declared trigger, or `actor.setGraph(null)` to return to direct clip playback at rest.

With a graph, `'*'` stands for the graph's own states, so a stopped actor stays stopped until `play()` or `setGraph()`. A trigger given while it is stopped waits, and can fire after the next `play()`.

Add clip markers to `hero.events` before creating the scene. The player rejects `end` as a marker name. On model instances, `on` and `off` always route `click`, `pointerdown`, `pointerup`, `pointermove`, `pointerover` and `pointerout` to pointer handling. Use a distinct marker name such as `button-click` for a click in a clip.

A joint such as `actor.joint('hand_R')` exposes `worldPosition` and `worldQuaternion`. Assign the joint to a prop's `parent` to follow the hand. Set `onParentRemoved: 'detach'` when adding the prop to keep it when the actor is removed.
