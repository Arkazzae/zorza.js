# Performance rules for game code

The engine is built so that a frame costs what is visible and what changed, not the size of the scene, and so that nothing in a steady frame allocates. Game code can undo both. This page lists the rules your own code follows, what the engine's operations cost, and which [stats](../reference/stats.md) to watch. For someone whose game is slower or hitchier than it should be, or who wants to keep it from becoming so.

## The rules

1. **No allocation in the frame loop.** No object, array, closure or string is created per frame in steady state. Garbage collection pauses are what players see as hitches. Allocation is fine at load time and on resize.
2. **No shader compilation after loading.** Every pipeline exists before the first gameplay frame. A scene you build later compiles what it adds while it loads, inside `createScene`; nothing is compiled inside a frame. `stats.lateCompiles` counts any exception and must stay 0.
3. **Validate at load.** The frame loop assumes valid data, so a bad mesh or material fails in `createScene`, not in a frame.
4. **Measure on the target.** Timing from a software adapter or a busy machine means nothing; see [GPU testing](../development/gpu-testing.md).

## Writing allocation-free update code

The engine's math is written for it: `fn(out, a, b)` writes into `out` and returns it, and nothing allocates except explicit `create()` functions meant for load time.

```ts
import * as vec3 from '../../src/core/math/vec3.ts';
import * as quat from '../../src/core/math/quat.ts';

// at load time
const position = vec3.create(0, 0.5, 0);
const velocity = vec3.create(0, 0, 3);
const step = vec3.create();
const spin = quat.create();
const up = vec3.create(0, 1, 0);

// every frame
function update(dt: number, time: number): void {
  vec3.scale(step, velocity, dt);
  vec3.add(position, position, step);
  quat.fromAxisAngle(spin, up, time);
  scene.setTransform(crate, position[0], position[1], position[2], spin[0], spin[1], spin[2], spin[3], 1);
}
```

| Instead of, per frame | Do |
| --- | --- |
| `[x, y, z]`, `{ x, y }`, `new Float32Array(3)` | Write into arrays you created at load. |
| `list.map(...)`, `filter`, `forEach` with a closure, `for...of` over a `Map` | Index loops over typed arrays or plain arrays that do not change length. |
| `` `${n} fps` ``, `toFixed`, `JSON.stringify` | Update text only when the value changes, and not every frame. |

What allocates, so you know: `scene.spawn` allocates only when storage has to grow (size `dynamicCapacity`, `jointCapacity` and `maxLights` for your content); `attach` allocates only when its table grows; `applyAnchorElements` builds a transform string for each element that moved, and writes nothing for one that did not; `engine.setColorLut`, `createScene`, `allocateJoints` growth and anything under `await` are load work. Everything else in the table of the [API reference](../reference/api-reference.md) that runs per frame (`setTransform`, `setPosition`, `setTint`, `setUvTransform` after a scene's first call, `spriteCell`, `setVisible`, `despawn`, `setLightPosition`, `setLightDirection`, `setLayerIntensity`, `markMoved`, `engine.post` writes, `world.update`, `world.setParam`) allocates nothing. `performance.now()` returns a number in a browser; in Node it allocates, and `createAnimWorld({ timings: false })` removes the calls.

Check it: [`tools/shot.ts`](../reference/tools.md#shotts) reports JS heap growth over a 300-frame run (`heap.growthBytes`, from a forced collection before and after, counting ArrayBuffer backing stores too). A change is done when the heap does not grow ([ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules)).

## What costs what

| Thing | Cost model |
| --- | --- |
| **Statics** | Meshes placed once are merged per chunk and material at scene build and drawn from render bundles recorded then. Each frame the renderer culls chunk boxes in one loop and executes the visible bundles. The cost follows the number of visible chunks and draws, not the number of static objects. `static10k` (10 000 distinct meshes) is the stress scene. |
| **Dynamic instances** | Moved transforms and changed records are uploaded; nothing else. Items are kept sorted by state key (mesh, materials, pipeline), culled by bounding sphere segment by segment, and each segment with anything in view becomes one instanced draw. 100 000 instances is a bench scene (`instances100k`) and a test scene of the viewer. Fewer distinct (mesh, material set) pairs means fewer draws. |
| **Moving instances** | `stats.dynamicMoved` and `uploadBytes` follow what you wrote. A thing that does not move is free after its first frame, so do not rewrite transforms you did not change. |
| **Spawn and despawn** | About 0.4 to 0.6 microseconds to spawn into a reused slot and 0.15 to 0.27 to despawn and flush, on the machines in [ARCHITECTURE.md §15](../../ARCHITECTURE.md#measured-1). Spawning thousands per frame is supported; spawning into a slot of another kind of mesh costs more than into one of its own kind. |
| **Materials** | Materials that share a texture set share a bind group, so instances that differ only in factors draw together. A material that places its normal, ORM or emissive texture differently from uv0, an unlit one, and a mesh with vertex colours use pipeline variants of their own, so they do not batch with otherwise equal materials. |
| **Blended items** | Radix-sorted far to near every frame, drawn without depth writes: overdraw is the cost. Prefer `mask` where an edge is enough. Blended items never cast shadows. |
| **Lights** | A flat walk costs per light per fragment; from 12 local lights the engine clusters them on the CPU (about 0.02 to 0.03 ms at that size, about 0.2 ms for 500 moving lights). A light layer's intensity is one float. See [lights](lights-and-shadows.md#many-lights). |
| **Shadows** | Each view costs memory (`side² × 4` bytes, twice) and GPU time only when it changes. Static casters are cached; moving a shadowed light or a caster in its volume re-renders the view. `ShadowDesc.moveThreshold` and `resolution` are the knobs. |
| **Skinned characters** | Per instance: sampling, blending, hierarchy, procedural layers, joint upload. Invisible and unchanged instances are skipped. Share skeletons, clips and graphs. |
| **Post-processing** | A disabled effect runs no pass. Bloom is a chain of passes (4 to 6 levels by tier); depth of field gathers up to 32 (`high`) or 64 (`ultra`) samples per half-resolution pixel and does not exist below `high`. Dynamic resolution trades pixels for time. |
| **Resolution** | GPU cost follows pixels. `maxDpr` caps the backing store's pixel ratio (1 on `low`, 1.5 on `medium`, 2 above); `post.renderScale` and dynamic resolution lower it further. |
| **Textures** | Memory follows the tier's `textureMaxSize` and your content; mip maps are on by default. `stats.textureBytes` totals them. |
| **Load** | Meshes of more than 16 384 vertices are not merged into static geometry: re-encoding them costs more at load than one saved draw call is worth. Splitting a game into packs fetched in priority order shortens the time to the first playable frame. |

## Stats to watch

All fields are in [stats](../reference/stats.md). The ones that decide most questions:

| Question | Field |
| --- | --- |
| Am I late? | `frameMsP50`, `frameMsP95`, `frameMsP99` against 16.7 ms |
| Is it the CPU or the GPU? | `cpuMean.total` against `gpuMsMean` (compare means; single frames are noisy) |
| Where on the CPU? | `cpuMean.update` (your code), `cull`, `sort`, `encode`, `shadow`, `cluster`, `lifecycle` |
| Too many draws? | `drawCalls`, `staticDraws`, `dynamicDraws`, `chunksVisible` of `chunks` |
| Too many triangles or pixels? | `triangles`, `renderScale`, `renderWidth` × `renderHeight` |
| Uploading too much? | `uploadBytes`, `dynamicMoved` |
| Are shadows thrashing? | `shadowViewsUpdated`, `shadowStaticRenders`, `shadowCacheHitRate` |
| Lights overflowing the grid? | `clustered`, `clusterOverflow` |
| Is memory growing? | `textureBytes`, `targetBytes`, `bufferBytes`, `shadowBytes`, `instanceSlots`, and JS heap growth in a `tools/shot.ts` run |
| Something compiled late, or a GPU error? | `lateCompiles`, `gpuErrors` (both should be 0) |

On tile GPUs a single pass's timestamps include waiting on overlapping work, so compare builds with `gpuMsMean`, not per-pass times. Average timings over many frames: `performance.now()` is coarse in a page that is not cross-origin isolated, and GPU timestamps are quantised to 65.5 microseconds.

## Budgets

The engine is designed against [these budgets](../start/requirements.md#design-targets) for a small, mostly static scene: 60 frames per second, GPU time of at most 8 ms on the high tier and 14 ms on the low tier, JavaScript time of at most 2 ms and 3 ms, at most 120 draw calls in the main pass, and zero JavaScript allocations per frame in steady state. Use them as a first filter for your own scenes. A scene that blows a budget is not necessarily wrong; it is where to look first.
