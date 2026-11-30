# Assets and packs

How content gets from your art tools to the screen: the pipeline, `tools/pack.ts`, what it bakes and what it refuses, how to load a pack in the browser (whole or streamed), and how to turn a pack into a scene. For someone who has prepared GLB files and wants to ship them.

## The pipeline

```
your art pipeline ──▶ prepared GLB ──tools/pack.ts──▶ pack (.bin) ──src/asset──▶ GPU
```

The engine does not care how a GLB was made. A **prepared GLB** is plain glTF 2.0 that any viewer opens: geometry already at the triangle count you want, real-world scale in metres, +Y up, textures at their final resolution (PNG, JPEG or WebP), MikkTSpace tangents if normal maps were baked against them. Decimating, retopology and rigging belong to your game; the engine's input is standard glTF.

The packer never decodes an image. It stores the encoded bytes and the browser decodes them. It quantises vertices, builds tangents where the file has none and orders indices for the GPU's vertex cache. Loading a pack is then: read, inflate when compressed, `writeBuffer`.

## Packing

```sh
node tools/pack.ts level.glb props.glb --out build/level.bin --stats
node tools/pack.ts --inspect build/level.bin
```

One pack from several GLBs; or one pack per asset group, so a game can fetch them in priority order:

```sh
node tools/pack.ts --out-dir public/packs \
  --group room room.glb \
  --group characters hero.glb guide.glb \
  --group props crate.glb barrel.glb
```

| Flag | Meaning |
| --- | --- |
| `--out`, or `--out-dir` with `--group` | One pack, or one standalone pack per group (`<dir>/<name>.bin`). An image shared by two groups is stored in both, with a warning. |
| `--stats` | Reports each model and mesh as built: vertex and index bytes, what instancing and node animation expanded to, texture-transform placements. |
| `--order priority\|input` | Section order. `priority` (default) puts every model's geometry and skeleton first, then small images and clips, then large images smallest first. `input` is model by model. |
| `--no-node-animation` | Pack models with node animation at their rest pose, as static scenery. |
| `--inspect <file.bin>` | Print the table of contents and verify every section's length and CRC-32. |

All flags and the output are in [tools](../reference/tools.md#packts). A pack above 16 MiB draws a warning: split it with `--group`. The model's name in the pack is `asset.extras.name` (or `extras.name`, or the default scene's `extras.name`) when the file has one, else the file name without `.glb`. Two inputs may not share a model name.

### What the packer does

| Input | Result |
| --- | --- |
| Mesh primitives (triangles) | Quantised into one of the two vertex layouts, 24 bytes per vertex (static) or 32 (skinned). Static meshes are baked into model space. Non-triangle primitives and primitives without `POSITION` are skipped with a warning. |
| Vertices over 65 535 in one group | Split into several meshes that share one quantisation box, so every mesh keeps 16-bit indices and seams stay exact. Names get `/0`, `/1`, and so on. |
| Skins | A skeleton (parents-first, up to 256 joints) and the clips that animate it. A skeleton with more joints fails. |
| Animations | Joint clips, either `sampled-f32` or `reduced-q16` (keyframes reduced within a tolerance; a warning names a clip that exceeds it or is kept uncompressed). Channels that animate morph weights are kept as clip tracks ([morph targets](#morph-targets)); channels of nodes that are not joints are ignored with a warning. |
| `COLOR_0`, `KHR_materials_unlit`, `KHR_materials_specular`, `KHR_texture_transform`, samplers, `EXT_mesh_gpu_instancing`, node animation, morph targets | See the [materials guide](materials-and-textures.md) and below. |
| Materials | See [what the packer does with glTF materials](materials-and-textures.md#what-the-packer-does-with-gltf-materials). |
| External buffers or images, data URIs, Draco, meshopt, KTX2 or Basis textures | Packing fails, naming the file and the feature. |

Warnings are printed on standard error as `warning: ...`. **Read them.** A model with an ignored feature still packs; the warning is where you learn what the picture lacks.

### Instancing

`EXT_mesh_gpu_instancing` nodes are expanded when packing: each instance becomes one more placement of the node's mesh, baked into model space, exactly as if the file had one node per instance. Each is a part of its own, named `<node>[k]` (`<node>[k]#p` per primitive when the mesh has several). The pack format has no notion of instancing, so the geometry is repeated; `--stats` prints how many instances of how many nodes became how many parts and what that adds. Packing fails on a skinned node with the extension, on accessors the extension does not allow, and when one model's instances expand to more than 2^26 vertices. Custom per-instance attributes (names starting with `_`) are not packed.

### Morph targets

glTF primitive `targets` are packed and drawn. What the packer does:

- **One pack mesh per morphed node**, its primitives one submesh each, because the primitives of a mesh share the node's weights. The mesh is named for the model when it is the model's only mesh, otherwise `<model>#morph:<node>`. A glTF mesh whose primitives have different numbers of targets is refused.
- **Deltas** for POSITION, NORMAL and TANGENT are read in every form glTF allows (float, or normalised or plain byte and short; sparse accessors; accessors without a buffer view, which are zeros), baked with the node's transform, and stored as snorm16 pairs scaled per target by the largest component of each attribute: 8 bytes per vertex and target for position, 12 with normals, 20 with tangents. `--stats` prints the largest position-delta error per mesh.
- **Dropped, with a warning:** NORMAL deltas on a primitive without NORMAL, TANGENT deltas on one without TANGENT, and target attributes other than POSITION, NORMAL and TANGENT. An attribute that is zero in every target is dropped silently. A mesh with normal or tangent deltas missing keeps a valid frame at run time (the normal is renormalised and the tangent orthogonalised against it), but its shading does not follow the file's normals as the shape morphs.
- **Default weights** come from the node, else the mesh, else 0; a count that disagrees with the number of targets draws a warning. Target names come from `extras.targetNames`.
- **Bounds.** The mesh's `boundsMin` and `boundsMax` cover every shape its weights can give it: the weight range of each target is from the smaller of 0, its default and what the clips reach to the larger of 1, its default and what the clips reach. The targets are summed independently, so the box holds any combination inside those ranges. Weights you set outside them, or additive layers that push past them, can leave the box; widen it as for [skinned meshes](#culling-bounds-of-skinned-meshes).
- **Animated weights.** A glTF `weights` channel becomes a clip channel on the skeleton that carries the node's weights: the node's skin, else the node-animation skeleton, else the model's first skin, else a skeleton named `weights` with one identity joint made for it. A clip with such channels stays `sampled-f32`.

At run time (see [animation](animation.md#morph-targets)): a mesh with morph targets is never merged into static geometry. Place it with `placeModel` for fixed default weights (or give `StaticInstanceDesc.morphWeights`), or spawn it to change weights. A mesh whose weights a clip animates is spawned and bound to the animation world. `pack.toc.meshes[i].morph` gives `targets`, `names`, the default `weights`, and the `skeleton` and `firstWeight` of the clips that drive it (`skeleton` is -1 when none does). A morph mesh draws with pipelines of its own, made by the first scene whose content has one; other content is unchanged.

### Node animation

A model whose clips move plain nodes (a wheel, a loader arm) has no skin, so the packer builds a skeleton from those nodes, named `nodes`. Joint 0, `(root)`, never moves. Every animated node that has a static mesh at or below it is a joint named after the node, and each vertex follows one joint. The model is one skinned mesh and its clips are ordinary joint clips: spawn it and animate it like a character, and [attach](animation.md#attaching-to-joints) something to a wheel by the node's name. Packing fails on a skin together with animated mesh nodes in one model, on more than 256 joints, and on a joint whose matrix shears. `--no-node-animation` turns this off for scenery.

## Loading in the browser

Two modes, one `Pack` object.

```ts
import { fetchPackStream, openPack, openPackStream } from '../../src/asset/pack-reader.ts';

// Stream: sections become usable as their bytes arrive.
const pack = await fetchPackStream(new URL('./level.bin', import.meta.url).href, {
  onProgress: (loaded, total) => setBar(loaded / total),
});

// Or: the whole file in memory.
const whole = await openPack(await (await fetch(url)).arrayBuffer());

// Or: your own stream.
const streamed = await openPackStream((await fetch(url)).body!);
```

`fetchPackStream` and `openPackStream` resolve once the header and table of contents are parsed (the table is at the front on purpose). Sections are checked (CRC-32), inflated and handed out as soon as all of their bytes have arrived, in file order; only the section being received is buffered. Await `pack.done` for the end of the stream. Stream mode keeps every decoded section until you call `pack.release()` (or `release([indices])`): release what has been uploaded. Buffer mode returns zero-copy views of raw sections, and `release` does nothing.

`verify` (default `true`) checks every section's CRC-32 and every index against its vertex count. The header and the table are always checked. A corrupt, truncated or unsupported pack throws a `PackError` with a message that names what is wrong.

### No range requests

Restrictive hosts may honour HTTP `Range` only for audio and video, so every other file comes back whole with status 200, and `Content-Range` is not readable from an opaque-origin frame. The pack reader needs no ranges. Progressive loading comes from section order inside a pack and from splitting a game into several packs fetched in priority order. Keep each pack at or below 16 MiB, and never fetch the same URL twice (there is no HTTP cache reuse in such a frame; keep what you loaded in memory). See [embeds](restrictive-embeds.md).

## From a pack to a scene

```ts
const content = await pack.content();           // every model; pass names to load some: pack.content(['hero'])
content.warnings;                                // material features the renderer could not express
const scene = await engine.createScene({
  meshes: content.meshes,
  textures: content.textures,
  materials: content.materials,
  statics: placeModel(content, 'room', [0, 0, 0]),
  lights,
});
```

`PackContent` has `meshes`, `textures` and `materials` (the renderer's own records), `models` (a map from model name to `{ meshes, skeleton, clips }`, with mesh indices into `content.meshes`) and `warnings`. Indices inside it are **local to that object**.

- **Static or dynamic.** `placeModel(content, name, position, rotation?, scale?)` returns a static placement for every *static-layout* mesh of the model. Skinned meshes are skipped: spawn them. A mesh placed as a static is merged into chunk geometry and is not uploaded again, so it cannot be spawned afterwards unless `SceneOptions.keepMergedSources` is set. A mesh you want to spawn many times should not also be placed.
- **Spawning.** `scene.spawn(content.models.get('truck')!.meshes[0])` takes the index. By name, `scene.spawn('truck')` works when the model packed to a single mesh (its mesh carries the model's name). A model with static and skinned parts, or with several skins, has meshes named `<model>#static` and `<model>#<rig>`; a group split at 65 535 vertices has `/0`, `/1`, and so on. List them with `content.meshes.map((m) => m.name)`.
- **Parts.** A mesh's `parts` (in `pack.toc.meshes[i].parts`) name the source primitives inside its submeshes, so a game can find one to hide.
- **Skeletons and clips** are not part of `SceneContent`. Read them with `pack.skeleton(content.models.get(name)!.skeleton)` and `pack.clip(i)` or `pack.reducedClip(i)`; the [animation guide](animation.md) takes it from there.

### Several packs, one scene

`createScene` takes one `SceneContent`; there is no call that adds content to a built scene. A game with a priority-ordered set of packs loads them in order and builds the scene from all of them, or builds a scene per level. To merge, append each pack's content to your own arrays and offset its indices:

```ts
import type { MaterialDesc, MeshDesc, TextureDesc } from '../../src/engine.ts';
import { placeModel, type PackContent } from '../../src/asset/pack-reader.ts';

interface Parts { meshes: MeshDesc[]; textures: TextureDesc[]; materials: MaterialDesc[] }

/** Appends `from` to `into`; returns the offsets that turn the pack's local indices into the scene's. */
function append(into: Parts, from: PackContent): { mesh: number; texture: number; material: number } {
  const base = { mesh: into.meshes.length, texture: into.textures.length, material: into.materials.length };
  into.textures.push(...from.textures);
  for (const m of from.materials) {
    into.materials.push({
      ...m,
      ...(m.baseColorTexture !== undefined ? { baseColorTexture: m.baseColorTexture + base.texture } : {}),
      ...(m.normalTexture !== undefined ? { normalTexture: m.normalTexture + base.texture } : {}),
      ...(m.ormTexture !== undefined ? { ormTexture: m.ormTexture + base.texture } : {}),
      ...(m.emissiveTexture !== undefined ? { emissiveTexture: m.emissiveTexture + base.texture } : {}),
    });
  }
  for (const mesh of from.meshes) {
    into.meshes.push({ ...mesh, submeshes: mesh.submeshes.map((s) => ({ ...s, material: s.material + base.material })) });
  }
  return base;
}

const parts: Parts = { meshes: [], textures: [], materials: [] };
const roomBase = append(parts, roomContent);
const statics = placeModel(roomContent, 'room', [0, 0, 0]).map((s) => ({ ...s, mesh: s.mesh + roomBase.mesh }));
```

Put pack content before meshes of your own, as the example pages do, so the pack's indices stay as they are.

## Culling bounds of skinned meshes

A dynamic instance is culled with a sphere around its mesh's box. For a skinned mesh the packer widens that box to hold the bind pose, the rest pose and every clip played alone, sampled at 60 Hz through the runtime's own code. Joints that you move from code (IK, look-at, springs), blends and layers can leave the box, and so can morph weights outside the range the pack was measured for. Widen it before `createScene`: give both `boundsMin` and `boundsMax`, and they must contain the mesh's dequantisation box (`aabbMin` to `aabbMax`).

```ts
const grow = (v: ArrayLike<number>, d: number): number[] => [v[0] + d, v[1] + d, v[2] + d];
const meshes = content.meshes.map((m) => m.layout !== 'skinned' ? m : {
  ...m, boundsMin: grow(m.boundsMin ?? m.aabbMin, -0.5), boundsMax: grow(m.boundsMax ?? m.aabbMax, 0.5),
});
```

There is no per-instance widening.

## Checklist before shipping

- Every pack is at or below 16 MiB; `node tools/pack.ts --inspect` is clean.
- The packer's and the reader's warnings have been read, and each is either fixed or understood.
- Loading finishes without long main-thread stalls; a host may revoke access to the page's files soon after the page stops hearing from it.
- Nothing is fetched twice.
- A run under `node tools/serve.ts --mode opaque` works ([embeds](restrictive-embeds.md)).
