# World streaming

A world streamer loads the levels of a game's regions as the camera nears them and releases them as it leaves. It swaps a region to a coarser or finer level by a policy. While a region's next level loads, the level it has keeps drawing. Each change publishes between frames, as an edit of an editable scene ([Scene edits](engine-and-scene.md#scene-edits)). The design is [RFC 24](../../design/24-world-streaming.md).

```ts
import { createSceneStreamTarget, createWorldStreamer, distancePolicy, openPack, packLevel, updateCamera } from 'zorzajs';

const scene = await engine.createScene(base, { editable: true });
const target = createSceneStreamTarget(scene);
const streamer = createWorldStreamer({
  regions: tiles.map((t) => ({ name: t.name, min: t.min, max: t.max, levels: 2 })),
  policy: distancePolicy([30, 80]),
  target,
  source: {
    load: async (region, level, signal) => {
      const tile = tiles[region]!;
      const response = await fetch(tile.files[level]!, { signal });
      if (!response.ok) throw new Error(`Could not load ${tile.name} level ${level}: HTTP ${response.status}`);
      const pack = await openPack(await response.arrayBuffer());
      return packLevel(pack, [{ model: tile.models[level]!, position: tile.min }], { compression: engine.caps });
    },
    uploadBytes: (content) => target.uploadBytes(content),
  },
});
engine.start(scene, camera, (dt) => {
  updateCamera(camera, canvas.width, canvas.height);
  streamer.update(camera, canvas.height, dt);
});
```

## `createWorldStreamer(options)`

Returns a `WorldStreamer`. Nothing loads until its first `update`.

| `StreamOptions` field | Default | Meaning |
| --- | --- | --- |
| `regions` | required | `StreamRegionDesc[]`: `{ name, min, max, levels? }`, a world box per region and its detail levels (0 the finest; default 1, at most 255) |
| `source` | required | `StreamSource<C>`: `load(region, level, signal)` resolves with a level's content; `uploadBytes(content)` counts its GPU bytes for the budget |
| `target` | required | `StreamTarget<C>`: `show` and `hide` publish a region's level; `createSceneStreamTarget` gives one for an editable scene |
| `policy` | required | `(view: StreamRegionView) => number`: the level a region should draw, or −1 for none |
| `maxLoads`, `startsPerUpdate` | `4`, `2` | Loads running at once; loads started per update |
| `uploadBytesPerUpdate` | 8 MiB | Bytes handed to the target per update; the first region of an update goes whatever its size |
| `retryDelay`, `retryMax` | `0.5`, `8` | Seconds before a failed region is tried again, doubled for each further failure, and the longest wait |
| `onChange`, `onError` | none | After a region's new level published (−1: hidden); after a load or a swap failed |

The policy sees each region in a `StreamRegionView`: `visible`, `distance` from the camera, `height` in output pixels of the region's bounding sphere, `approach` speed, and the `drawn` and `pending` levels. `distancePolicy(ranges, keep = 1.25)` picks the first level whose range holds the distance, and keeps a held level out to `keep` × its range. `heightPolicy({ switchDown, switchUp, releaseBelow?, loadAbove? })` picks by projected height in output pixels, with separate thresholds for switching up and down.

| `WorldStreamer` member | Meaning |
| --- | --- |
| `update(camera, viewportHeight, dt)` | Once per frame, after the camera is updated: ranks the regions, cancels obsolete loads, starts loads and hands loaded levels to the target within the budget |
| `drawn(region)`, `pending(region)`, `region(name)` | The level a region draws and the one loading or swapping in (−1: none); a region's index by name |
| `stats` | `StreamStats`: regions drawing, loading, waiting and publishing; totals of loads, cancellations, late results, failures and publishes; `bytesHandedOver`, `worstUpdateBytes`, `drawnBytes` and `peakDrawnBytes` |
| `destroy()` | Aborts loads and the swaps not yet published; drawn levels stay drawn |

## `createSceneStreamTarget(scene, options?)`

Returns an `EditStreamTarget` for an editable scene. It takes `StreamLevelContent` (what `packLevel` returns): textures, materials, meshes and statics, each level in an edit group of its own. A texture with a key (`textureKeys`) is shared. The first level to bring a key owns the texture, later levels claim it, and it goes with the last level that uses it. A swap adds the new level and releases the old one in one published edit.

| `EditStreamTargetOptions` field | Meaning |
| --- | --- |
| `firstGroup` | The first edit group the target uses (default 2³⁰); keep the game's groups below it |
| `budgetMs` | CPU milliseconds per slice for each edit (`CommitOptions.budgetMs`) |
| `beforeRelease(region, level)` | When a release of a region's level is staged: despawn the dynamic instances the game made from it |
| `onKept(region, level)` | A swap whose release was staged failed or was given up: the level stays |
| `onShown(region, level, placement)` | After a level published, with its `StreamPlacement` (group, textures, materials, meshes, statics) |

| `EditStreamTarget` member | Meaning |
| --- | --- |
| `uploadBytes(content)` | A level's GPU bytes if shown now (its meshes and its textures, less those a shared key already brought), for `StreamSource.uploadBytes` |
| `placement(region)` | The `StreamPlacement` of the level a region draws, or null |
| `shared` | The shared textures in the scene, by key |
| `retained`, `releaseRetained()` | Assets releases kept because something still used them, and the edit that frees those nothing uses any more |

Both backends apply the edits a target stages. [GPU testing](../../development/gpu-testing.md) has the measured grid checks (`examples/stream-check`).
