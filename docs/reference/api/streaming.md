# World streaming

A world streamer loads the levels of a game's regions as the camera nears them and releases them as it leaves. It swaps a region to a coarser or finer level by a policy. While a region's next level loads, the level it has keeps drawing. Each change publishes between frames, as an edit of an editable scene ([Scene edits](scene.md#scene-edits)).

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

```ts
createWorldStreamer<C>(options: StreamOptions<C>): WorldStreamer
```

Returns a `WorldStreamer`. Nothing loads until its first `update`.

<!-- members: zorzajs StreamOptions -->
| `StreamOptions` field | Default | Meaning |
| --- | --- | --- |
| `regions` | required | `StreamRegionDesc[]`, one per region. See [Regions](#regions). |
| `source` | required | `StreamSource<C>`: how a level loads. See [Source](#source). |
| `target` | required | `StreamTarget<C>`: `show` and `hide` publish a region's level. `createSceneStreamTarget` gives one for an editable scene. |
| `policy` | required | `(view: StreamRegionView) => number`: the level a region should draw, or −1 for none. |
| `maxLoads` | `4` | Loads running at once. A whole number, 1 or more. |
| `startsPerUpdate` | `2` | Loads started per `update`. A whole number, 1 or more. |
| `uploadBytesPerUpdate` | 8 MiB | Bytes handed to the target per `update`. The first region of an update goes whatever its size. Positive and finite. |
| `retryDelay` | `0.5` | Seconds before a failed region is tried again, doubled for each further failure in a row. Positive and finite. |
| `retryMax` | `8` | The longest wait between tries, in seconds. Positive and finite. |
| `onChange` | none | `(region, level, previous) => void`, after the target published a region's new level. `level` is −1 when hidden. |
| `onError` | none | `(region, level, error) => void`, after a load or a swap failed. The region is tried again later. |

A failed load or swap leaves the drawn level as it was.

`createWorldStreamer` throws `EngineError` when:

- `source` lacks `load` or `uploadBytes`, or `target` lacks `show` or `hide`;
- `policy` is not a function, or `regions` is not an array;
- two regions share a name;
- a region's `min` or `max` is not finite, or `min` is above `max` on an axis;
- `maxLoads`, `startsPerUpdate`, `uploadBytesPerUpdate`, `retryDelay`, `retryMax` or a region's `levels` is outside its range above.

### Regions

<!-- members: zorzajs StreamRegionDesc -->
| `StreamRegionDesc` field | Default | Meaning |
| --- | --- | --- |
| `name` | required | The region's name, for `streamer.region(name)` and messages. Unique. |
| `min`, `max` | required | The minimum and maximum corners of the region's world box, x, y, z in metres. |
| `levels` | `1` | Detail levels, 0 the finest. A whole number from 1 to 255. |

### Source

| `StreamSource<C>` member | Meaning |
| --- | --- |
| `load(region, level, signal)` | Resolves with level `level` of a region. Stop early once `signal` aborts; a result after that is dropped. |
| `uploadBytes(content)` | The bytes `content` uploads to the GPU, for the per-update budget. A negative or infinite result fails the load. |

## Policies

The policy sees each region in a `StreamRegionView` and returns a level from 0 to `levels − 1`, or −1 to release it. The view is the same object on every call, so read it inside the policy.

<!-- members: zorzajs StreamRegionView -->
| `StreamRegionView` field | Meaning |
| --- | --- |
| `region` | The region's index. |
| `levels` | The region's level count. |
| `visible` | Whether the box meets the camera's view volume. |
| `distance` | Metres from the camera to the box, 0 inside it. |
| `height` | Output pixels the box's bounding sphere spans in a viewport `viewportHeight` pixels tall; `Infinity` with the camera inside the sphere. |
| `approach` | Metres per second the camera closes on the box's centre over the last step; negative when it moves away. |
| `drawn` | The level drawn, −1 for none. |
| `pending` | The level being loaded or swapped in, −1 for none. |

A custom policy is a function of the view:

```ts
import type { StreamPolicy } from 'zorzajs';

const nearOrVisible: StreamPolicy = (v) => (v.distance < 50 ? 0 : v.visible ? 1 : -1);
```

### `distancePolicy(ranges, keep?)`

```ts
distancePolicy(ranges: readonly number[], keep = 1.25): StreamPolicy
```

Returns a policy of distance rings. Level k draws while the camera is within `ranges[k]` metres of the box, and nothing draws beyond the last range. A region keeps the level it draws or loads until the camera is `keep` times that level's range away, unless a finer level is wanted. With `distancePolicy([30, 80])`, level 0 draws within 30 m, level 1 within 80 m, and level 0 stays until 37.5 m.

It throws `EngineError` when `ranges` is empty, not positive, not finite or not ascending, and when `keep` is below 1 or not finite.

### `heightPolicy(thresholds)`

```ts
heightPolicy(thresholds: HeightThresholds): StreamPolicy
```

Returns a policy that picks the level from the region's `height` in output pixels. Each transition has two thresholds, so a level does not switch back and forth on one.

| `HeightThresholds` field | Default | Meaning |
| --- | --- | --- |
| `switchDown` | required | Pixels, one per transition, 1 to 254 of them, strictly descending. Below `switchDown[k]`, level k gives way to k + 1. |
| `switchUp` | required | Pixels, one per transition, strictly descending, each above its `switchDown`. Above `switchUp[k]`, level k + 1 gives way back to k. |
| `releaseBelow` | `0` | Below this height the region draws nothing. `0` never releases. |
| `loadAbove` | `releaseBelow` | A released region loads again above this height. At or above `releaseBelow`. |

```ts
import { heightPolicy } from 'zorzajs';

const byHeight = heightPolicy({ switchDown: [200], switchUp: [240], releaseBelow: 20, loadAbove: 30 });
```

Here level 0 gives way to level 1 below 200 pixels and comes back above 240. The region is released below 20 pixels and loads again above 30. Thresholds that break these rules throw `EngineError` from `createLodPolicy` or `heightPolicy`.

## `WorldStreamer`

| Member | Meaning |
| --- | --- |
| `update(camera, viewportHeight, dt)` | Call once per frame, after `updateCamera`. `viewportHeight` is in output pixels and `dt` in seconds. |
| `drawn(region)` | The level region `region` draws, −1 for none. |
| `pending(region)` | The level being loaded or swapped in for `region`, −1 for none. |
| `region(name)` | The index of the region named `name`. An unknown name throws `EngineError`. |
| `stats` | `StreamStats`, updated by each `update`. See [Stats](#stats). |
| `destroy()` | Aborts the loads, and the swaps and releases not yet published. The levels drawn stay drawn. |

`update` ranks the regions, cancels loads the policy no longer wants and starts new ones. Then it hands loaded levels to the target within the byte budget. The first update's `dt` only sets the clock. It allocates nothing while the regions it would load or swap stay the same.

`update` throws `EngineError` after `destroy()`, when `viewportHeight` is not positive, and when `dt` is negative or not finite. It also throws when the policy returns a level outside −1 to `levels − 1`. `drawn` and `pending` throw for an index outside the regions.

A region is ranked in this order:

1. a visible region that draws nothing;
2. other visible regions, by distance;
3. regions the camera approaches, by the time to reach them;
4. the rest, by distance.

### Stats

<!-- members: zorzajs StreamStats -->
| `StreamStats` field | Meaning |
| --- | --- |
| `drawn` | Regions drawing a level. |
| `loading` | Regions loading a level. |
| `waiting` | Regions holding a loaded level for their turn. |
| `publishing` | Regions in a swap or release. |
| `loadsStarted` | Loads started since creation. |
| `loadsCancelled` | Loads, and loaded levels waiting for their turn, given up. |
| `publishesCancelled` | Swaps and releases given up before they published. |
| `lateResults` | Results that arrived for a cancelled load and were dropped. |
| `failures` | Loads and swaps that failed. |
| `published` | Swaps and releases published. |
| `bytesHandedOver` | Bytes handed to the target since creation. |
| `worstUpdateBytes` | The most bytes handed to the target in one update. |
| `drawnBytes` | Bytes of the levels drawn, as `uploadBytes` counted them at hand-over. |
| `peakDrawnBytes` | The most `drawnBytes` at any time. |

`EditStreamTarget.uploadBytes` counts a shared texture only in the level that brought it, so `drawnBytes` does too.

## `createSceneStreamTarget(scene, options?)`

```ts
createSceneStreamTarget(scene: { readonly destroyed: boolean }, options?: EditStreamTargetOptions): EditStreamTarget
```

Returns a target that shows and hides region levels through edits of `scene`, an editable `Scene`. It throws `EngineError` when `scene` was created without `editable: true` or was destroyed.

It takes `StreamLevelContent`, which `packLevel` returns: textures, materials, meshes and statics. Each level goes in an edit group of its own. A swap adds the new level and releases the old one in one published edit. The swaps and releases of one update go in one edit.

A texture with a key in `textureKeys` is shared. The first level to bring a key owns the texture, later levels claim it, and it goes with the last level that uses it.

An edit places a uniform scale only. From 0.9.0 the target therefore bakes a scale per axis, or a mirror, into a copy of the static's mesh, one for each pair of mesh and scale. It places the copy at scale 1, within `budgetMs` of work a slice.

The copies are meshes of the level: they follow its own in `StreamPlacement.meshes` and go with it. `uploadBytes` does not count them. A pick names the static and its source node as usual.

| `EditStreamTargetOptions` field | Default | Meaning |
| --- | --- | --- |
| `firstGroup` | 2³⁰ | The first edit group the target uses; it counts upward from here. A whole number from 1 to 2³¹ − 1. Keep the game's groups below it. |
| `budgetMs` | `4` | CPU milliseconds per slice for each edit, as `CommitOptions.budgetMs`. |
| `beforeRelease` | none | `(region, level) => void`, when a release of a region's level is staged. Despawn the dynamic instances the game made from it. |
| `onKept` | none | `(region, level) => void`, when a swap whose release was staged failed or was given up. The level stays. |
| `onShown` | none | `(region, level, placement) => void`, after a level published, with its `StreamPlacement`. |

| `EditStreamTarget` member | Meaning |
| --- | --- |
| `uploadBytes(content)` | A level's GPU bytes if shown now. Pass it as `StreamSource.uploadBytes`. |
| `placement(region)` | The `StreamPlacement` of the level a region draws, or `null`. |
| `shared` | `ReadonlyMap<string, number>`: the shared textures in the scene, key to texture index. |
| `retained` | Assets whose release was kept back because something still used them. |
| `releaseRetained()` | Frees, in one edit, the retained assets nothing uses any more. Resolves with how many it freed. |

`uploadBytes` counts the meshes' vertex, index, attribute and morph data and the textures. It leaves out textures whose key a level in the scene already brought.

<!-- members: zorzajs StreamPlacement -->
| `StreamPlacement` field | Meaning |
| --- | --- |
| `group` | The edit group of the level. |
| `textures` | Scene index of each of the level's textures, shared ones included. |
| `materials` | Scene index of each of the level's materials. |
| `meshes` | Scene index of each of the level's meshes, then of its baked copies. |
| `firstStatic` | Scene index of the level's first static. |
| `staticCount` | How many statics the level added. |

Both backends apply a target's edits.

See also: the design in [RFC 24](../../design/24-world-streaming.md), and the measured grid checks (`examples/stream-check`) in [GPU testing](../../development/gpu-testing.md).
