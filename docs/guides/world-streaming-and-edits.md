# Runtime scene edits and world streaming

`engine.createScene` builds a scene's static chunks and assets once. A scene built with `{ editable: true }` can also add, replace and release assets and statics later, while it keeps drawing. Use it to load new areas, swap levels of detail, reshape geometry or paint textures. A world streamer builds on it to load and release regions by camera distance.

```ts
const scene = await engine.createScene(baseContent, { editable: true });

const edit = scene.edit();
const tex = edit.addTextures([crateTexture], { group: 1 });
const mat = edit.addMaterials([{ name: 'crate', colorTexture: tex }], { group: 1 });
const mesh = edit.addMeshes([crateMesh(mat)], { group: 1 });
edit.addStatics([{ mesh, position: [4, 0, 2], group: 1 }]);

const report = await edit.commit({ budgetMs: 4 });
// report: { revision, removedStatics, released, retained, uploadBytes, slices, longestSliceMs }
```

## Staged runtime edits with `scene.edit()`

Open an edit with `scene.edit()`, stage changes on it, then `commit()`. The uploads, chunk rebuilds and pipeline compiles run while frames keep drawing. The whole edit publishes at once, between two frames.

`budgetMs` is the CPU time in milliseconds the edit may take of each frame, default `4`. While the engine draws, the work runs one slice a frame, so a small budget publishes later: divide the work by the budget to count the frames. Each `add*` call returns the index of the first item it added.

Since 0.9.0, when no frame comes for 100 ms (a loading screen, a stopped loop) the slices follow each other, and a hidden tab does the same. A loading screen that draws frames waits for them like the game does, so give it a larger budget there.

An app that draws on demand, such as an editor, may draw no frame after the edit is prepared. The edit then publishes by itself, so `await edit.commit()` still resolves. Since 0.9.0 it publishes at once when no frame came for 50 ms.

An editable scene keeps the meshes of `createScene` in buffers of their exact size. Since 0.9.0 the meshes that edits add go into further buffers, called pages, on both backends, and nothing is moved. An empty page is freed.

On WebGL 2 the first page is at least 256 KB, and later ones up to 4 MB more than asked when the scene is large. Pages are made and filled within `budgetMs`, counted at 0.7 ms a megabyte.

Behind a loading screen, put what is ready into one edit. Each edit prepares its shaders and textures after the one before it, so many small edits load one after another.

### Materials a level streams in

A new shader program costs time when the graphics driver links it. On one desktop driver a lit program took about 200 ms whatever its features, an unlit one about 30, and a shadow one about 10. On WebGL 2 with ANGLE on OpenGL the page stands still for each link.

An edit therefore links its new programs one after another, with frames between them, and publishes after the last. On Direct3D 11, Metal and Vulkan, ANGLE links on threads of its own, and the edit hands over four at a time.

To make none while the game runs, give `createScene` every material that a level will stream in, placed or not. Its programs are linked behind the loading screen, for every kind of mesh the scene has.

```ts
import { createEngine, type MeshDesc, type MaterialDesc } from 'zorzajs';

declare const canvas: HTMLCanvasElement;
declare const base: { meshes: MeshDesc[]; materials: MaterialDesc[] };
declare const streamed: MaterialDesc[];
declare const door: MeshDesc;

const engine = await createEngine(canvas);
// The streamed materials ride along, on no mesh yet.
const scene = await engine.createScene({ meshes: base.meshes, materials: [...base.materials, ...streamed] }, { editable: true });

// Later: a mesh that names one of them by index. No program is made.
const edit = scene.edit();
const mesh = edit.addMeshes([{ ...door, submeshes: door.submeshes.map((part) => ({ ...part, material: base.materials.length })) }]);
edit.addStatics([{ mesh, position: [4, 0, 2] }]);
await edit.commit();
```

The scene's first content must already have a mesh of each kind the level brings: skinned or not, with or without vertex colours. Else the programs of the new kind are linked by the edit.

With [`materialPairs`](../reference/api/scene-options.md#programs-per-material), name the pairs of the streamed materials and a mesh of their kind, so they are linked at load too.

To measure the loading screen, use a new browser profile: a second visit takes its programs from the browser's cache. On Linux, also clear the graphics driver's shader cache. In one game the links were more than half of the wait for the first picture on a first visit, and next to nothing on a second.

### Releasing groups and sharing assets

A numeric `group` on what you add lets you unload a whole room or chunk in one call:

```ts
const unload = scene.edit();
unload.releaseGroup(1);
await unload.commit();
```

`releaseGroup(group)` removes the group's statics and frees the assets that only that group owns and nothing else uses. To swap one level for another, release the old group and add the new one in the same edit: both changes publish in the same frame.

When two groups share an asset, such as a common texture, call `edit.claim(group, refs)` for the second group. The asset stays until the last group that owns it is released.

A dynamic instance spawned from an asset keeps that asset from being freed until you call `handle.remove()`. A released index is never reused, so a stale index cannot point to a new asset.

Some textures are held by something other than a material, and an edit refuses to release them by name. A particle kind and a volume hook hold theirs for the scene's life, and both draw a replacement. A video texture can be neither released nor replaced until `destroy()`. A storage texture cannot be released.

### When to add statics with `merge: false`

On WebGPU an edit merges the statics whose mesh is placed once, chunk by chunk and material by material. A chunk then draws in few calls. The merged mesh is a second copy: the mesh you added stays in the GPU buffers, beside the copy the chunk draws.

Pass `merge: false` for data that is merged already, such as one mesh for each zone and material that your own tool baked. Merging it again saves few draw calls and can almost double the buffers: one game measured 329 MB against 174 MB. The edit also skips the merge work, so it publishes sooner.

```ts
edit.addStatics([{ mesh: zone, position: [0, 0, 0], merge: false }]);
```

Keep the default for many small meshes placed once, such as props. There the draw calls saved are worth more than the memory. WebGL 2 draws the statics of an edit as instances, so the option changes nothing there.

### Updating meshes and textures in place

A mutable mesh can have its vertices updated in place. Build it with `mutable: true` and place it with `merge: false`. Give every build of it the same `ranges`, a box in metres that holds every position the mesh may reach:

```ts
import { buildMesh } from 'zorzajs';

const RANGES = { aabbMin: [-64, -8, -64], aabbMax: [64, 8, 64] };
const terrain = buildMesh({ name: 'terrain', positions, uvs, indices, mutable: true, ranges: RANGES });
const add = scene.edit();
const TERRAIN = add.addMeshes([terrain]);
add.addStatics([{ mesh: TERRAIN, position: [0, 0, 0], merge: false }]);
await add.commit();

// Later: the same vertex count and triangles, new heights.
const dig = scene.edit();
dig.updateMesh(TERRAIN, buildMesh({ name: 'terrain', positions: dug, uvs, indices, mutable: true, ranges: RANGES }));
dig.writeTextureRegion(PAINT, { x: 0, y: 0, width: 64, height: 64 }, rgba);
await dig.commit();
```

`buildMesh` throws when a position lies outside `ranges`. `updateMesh` uploads only the vertices whose bytes changed. It throws `EngineError` when the update has another vertex count, other triangles or other ranges, and when a merged static places the mesh. To change the triangles, use `replaceMesh` instead.

Here `PAINT` is the index of an editable texture and `rgba` holds 64 × 64 × 4 bytes. `writeTextureRegion(index, region, data)` writes a rectangle of RGBA8 texels to the texture's base level. `region` is `{ x, y, width, height }` in texels, and `data` holds four bytes per texel, rows top to bottom and tightly packed. The engine copies `data` at once, so you can reuse it.

The texture needs `editable: true` in its description and stays RGBA8 at full size.

From 0.9.0 an edit or a streamed region can bring the scene's first material with a clear coat, a sheen, an iridescence, an anisotropy or KHR specular. Of the material extensions, only glass is refused: put a glass material into the content of `createScene`.

See the [Scene edits API](../reference/api/scene.md#scene-edits) for every `SceneEdit` method and its limits.

### Digging: Marching Cubes chunks

For ground that a game digs or fills, `zorzajs/marching-cubes` (experimental) keeps a scalar field in chunks and meshes them. A dig changes how many triangles a chunk has, so it goes in with `replaceMesh`, not `updateMesh`. Add the chunks in an edit, each as a static of its own with `merge: false`:

```ts
import { buildMesh } from 'zorzajs';
import { chunkMeshInput, createFieldChunk, editFieldChunks, type FieldChunk } from 'zorzajs/marching-cubes';

const ground = (x: number, y: number, z: number): number => 4 - y; // above 0 is inside
const chunks: FieldChunk[] = [];
for (let x = 0; x < 4; x++) {
  for (let z = 0; z < 4; z++) chunks.push(createFieldChunk({ at: [x, 0, z], cells: 16, step: 0.5, value: ground }));
}
const options = { maxTriangles: 8000 };

const add = scene.edit();
const first = add.addMeshes(chunks.map((c) => buildMesh(chunkMeshInput(c, options))));
add.addStatics(chunks.map((c, i) => ({ mesh: first + i, position: [0, 0, 0], merge: false })));
await add.commit();

async function dig(x: number, y: number, z: number, r: number): Promise<void> {
  const m = r + 0.5; // a step past the ball, so that the rim's samples change too
  const touched = editFieldChunks(chunks, { min: [x - m, y - m, z - m], max: [x + m, y + m, z + m] },
    (px, py, pz, old) => Math.min(old, Math.hypot(px - x, py - y, pz - z) - r));
  if (touched.length === 0) return;
  const edit = scene.edit();
  for (const chunk of touched) edit.replaceMesh(first + chunks.indexOf(chunk), buildMesh(chunkMeshInput(chunk, options)));
  await edit.commit();
}
```

The touched chunks publish together, so no frame shows a seam half dug. Nothing compiles: each replacement keeps its mesh's name, layout and material. The chunk mesh decodes to the same positions as its neighbours along their shared face, so there are no cracks. The [Marching Cubes reference](../reference/api/marching-cubes.md) states the rule, the limits and what an edit costs.

## World streaming by camera and budget

For an open world or a level split into `.bin` packs, `createWorldStreamer` and `createSceneStreamTarget` load, swap, cancel, retry and release regions on an editable scene. Each frame the streamer asks a policy which level each region needs. It loads that level with your `load` function and publishes it between frames.

```ts
import {
  createSceneStreamTarget,
  createWorldStreamer,
  distancePolicy,
  openPack,
  packLevel,
  updateCamera,
} from 'zorzajs';

const scene = await engine.createScene(baseContent, { editable: true });
const target = createSceneStreamTarget(scene, {
  budgetMs: 4,
  beforeRelease(region, level) {
    // Despawn any dynamic instances tied to this region's level before it unloads.
  },
});

const streamer = createWorldStreamer({
  regions: tiles.map((t) => ({ name: t.name, min: t.min, max: t.max, levels: 2 })),
  policy: distancePolicy([30, 80]),
  target,
  source: {
    async load(region, level, signal) {
      const tile = tiles[region]!;
      const res = await fetch(tile.files[level]!, { signal });
      if (!res.ok) throw new Error(`HTTP ${res.status} loading ${tile.name} L${level}`);
      const pack = await openPack(await res.arrayBuffer());
      return packLevel(pack, [{ model: tile.models[level]!, position: tile.min }], {
        compression: engine.caps,
      });
    },
    uploadBytes: (content) => target.uploadBytes(content),
  },
});

engine.start(scene, camera, (dt) => {
  updateCamera(camera, canvas.width, canvas.height);
  streamer.update(camera, canvas.height, dt);
});
```

While a region's next level loads, the level it has keeps drawing.

### Choosing a detail policy

`distancePolicy([30, 80])` draws level 0 within 30 m of the region's box, level 1 within 80 m, and nothing beyond. A region keeps its level until the camera is `keep` times that range away, default `1.25`, so it does not reload on a ring's edge.

`heightPolicy` picks the level from the height in output pixels of the region's bounding sphere:

```ts
import { heightPolicy } from 'zorzajs';

const byHeight = heightPolicy({ switchDown: [200], switchUp: [240], releaseBelow: 20, loadAbove: 30 });
```

Level 0 gives way to level 1 below 200 pixels and comes back above 240. The region is released below 20 pixels and loads again above 30.

Your own policy is a function of a `StreamRegionView` that returns a level from 0 to `levels − 1`, or −1 to unload:

```ts
import type { StreamPolicy } from 'zorzajs';

const nearOrVisible: StreamPolicy = (v) => (v.distance < 50 ? 0 : v.visible ? 1 : -1);
```

The view also has `height`, `approach` in metres per second, and the `drawn` and `pending` levels.

### Shared textures and budgets

`packLevel` gives each texture a key in `textureKeys`. Two regions that use the same image get the same key. `createSceneStreamTarget` uploads that texture once, claims it for later regions, and frees it when the last region using it unloads.

A static with a scale per axis, or a mirrored one, costs a mesh copy for each such scale of each mesh in a streamed level, because `edit.addStatics` itself refuses these scales.

Three options of `createWorldStreamer` limit the work per frame:

| Option | Default | Limits |
| --- | --- | --- |
| `maxLoads` | `4` | Loads in flight at once |
| `startsPerUpdate` | `2` | New loads started per `update` |
| `uploadBytesPerUpdate` | 8 MiB | Bytes handed to the scene per `update` |

If frames hitch while the camera moves fast, lower `uploadBytesPerUpdate`. A failed load is tried again after `retryDelay` seconds, default `0.5`, doubled after each further failure up to `retryMax`, default `8`.

`streamer.stats` counts active loads, cancellations and failures, and `drawnBytes` and `peakDrawnBytes`. To show a loading state, check `streamer.drawn(i)`, which is −1 until region `i` draws a level.

Call `streamer.destroy()` when leaving the level, to abort pending fetches and unpublished swaps.

See the [World streaming API](../reference/api/streaming.md) and [Pack reader API](../reference/api/pack-reader.md) for every field.
