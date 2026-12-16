# Runtime scene edits and world streaming

By default, a Zorza.js scene compiles its static chunks and assets once during `createScene`. When a game needs to load new areas, swap levels of detail, update mutable geometry, or paint textures while rendering continues, enable `{ editable: true }` on the scene.

## Staged runtime edits with `scene.edit()`

Pass `{ editable: true }` to `engine.createScene`, then open an edit with `scene.edit()`. Every upload, chunk rebuild, and pipeline compile runs asynchronously while frames keep drawing, and the entire edit publishes atomically between two frames.

```ts
const scene = await engine.createScene(baseContent, { editable: true });

const edit = scene.edit();
const tex = edit.addTextures([crateTexture], { group: 1 });
const mat = edit.addMaterials([{ name: 'crate', baseColorTexture: tex }], { group: 1 });
const mesh = edit.addMeshes([crateMesh(mat)], { group: 1 });
edit.addStatics([{ mesh, position: [4, 0, 2], group: 1 }]);

const report = await edit.commit({ budgetMs: 4 });
// report: { revision, removedStatics, released, retained, uploadBytes, slices, longestSliceMs }
```

### Releasing groups and sharing assets

Assigning a numeric `group` when adding assets lets you unload an entire room or chunk in one call:

```ts
const unload = scene.edit();
unload.releaseGroup(1);
await unload.commit();
```

- `releaseGroup(group)` removes the group's statics and frees assets owned only by that group.
- Use `edit.claim(group, refs)` when two groups share an existing asset (for example, a common texture). The asset stays alive until the last owning group releases it.
- Dynamic instances spawned from an asset block its release until you call `scene.despawn(handle)`.
- Indices are never reused after release, so stale handles cannot accidentally point to new assets.
- If an app renders on demand (such as an editor) and no frame arrives within 50 ms after prepare finishes, the edit publishes automatically so `await edit.commit()` still resolves.

### Updating meshes and textures in place

- **Mutable meshes:** Build a mesh with `buildMesh({ ..., mutable: true })` and place it with `merge: false` so it stays unmerged. Later, call `edit.updateMesh(meshIndex, rebuiltDesc)` — only changed vertex byte ranges are uploaded.
- **Editable textures:** Mark a texture with `editable: true` in its description (kept as RGBA8 at full size), then stage rectangular writes with `edit.writeTextureRegion(texIndex, region, rgbaBytes)`.

See the [Scene edits API](../reference/api/engine-and-scene.md#scene-edits) for all `SceneEdit` methods and current limits.

## World streaming by camera and budget

For open worlds or multi-room levels split into `.bin` packs, `createWorldStreamer` and `createSceneStreamTarget` automate loading, level-of-detail swaps, cancellation, retries, and unloading on top of an editable scene.

```text
  Camera Pose ─► Policy (distance / height) ─► Async fetch + openPack + packLevel
                                                        │
  Live Scene ◄── Atomic Publish (between frames) ◄── Sliced GPU Prepare (budgetMs)
```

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

### Choosing a detail policy

- **`distancePolicy(ranges, keep = 1.25)`** picks the finest level whose distance range contains the camera distance to the region's box, with hysteresis (`keep`) to prevent thrashing at boundaries.
- **`heightPolicy({ switchDown, switchUp, releaseBelow, loadAbove })`** switches based on the region's projected bounding-sphere height in output pixels.
- You can pass any custom `(view: StreamRegionView) => number` function returning level `0..254` or `-1` to unload.

### Shared textures and budgets

- `packLevel` attaches a content-addressed `textureKeys` entry per texture. When two regions share the same image, `createSceneStreamTarget` uploads it once, claims it for subsequent regions, and frees it when the last region using it unloads.
- Tune `maxLoads`, `startsPerUpdate`, and `uploadBytesPerUpdate` on `createWorldStreamer` to keep frame times smooth while moving fast.
- Inspect `streamer.stats` for active loads, cancellations, failures, and `drawnBytes` / `peakDrawnBytes`.
- Call `streamer.destroy()` when leaving the level to abort pending fetches and unpublished swaps.

See the [World streaming API](../reference/api/streaming.md) and [Pack reader API](../reference/api/pack-reader.md) for every field.
