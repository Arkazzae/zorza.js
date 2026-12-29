# Performance rules for game code

Zorza is built so frame cost tracks what's visible and what moved, with zero allocations per frame. Game code undoes both when it allocates scratch objects or rewrites untouched transforms every tick.

Read the frame time over many frames from `engine.stats`, in the callback `engine.start` runs after each frame:

```ts
engine.start(scene, camera, update, () => {
  if (engine.stats.frame % 60 === 0) console.log(engine.stats.frameMsP95.toFixed(1), engine.stats.gpuMsMean.toFixed(1));
});
```

Log only every 60th frame: the string itself allocates. [Stats to check first](#stats-to-check-first) says which field answers which question.

## Four habits that keep frames flat

1. Don't allocate inside the frame loop. Create scratch vectors, quaternions, hit records, and pose arrays at load time or resize, never every tick.
2. Pre-size scene capacities (`SceneOptions.dynamicCapacity`, `jointCapacity`, `maxLights`) near your peak counts so GPU buffers don't grow mid-game.
3. Only touch what actually moved. Static chunks and unmoved dynamic instances upload zero bytes.
4. Measure with hardware rendering. Before starting WebGPU, check that `(await checkSupport()).status === 'ok'`. Once the engine starts on either backend, check that `engine.caps.isFallbackAdapter` is `false`. Compare means and percentiles over many frames.

## Allocation-free math pattern

Every math function in `zorzajs/core` writes into an `out` buffer you own:

```ts
import { quat, vec3 } from 'zorzajs/core';

// Allocate once at load time:
const pos = vec3.create(0, 0.5, 0);
const vel = vec3.create(0, 0, 3);
const step = vec3.create();
const spin = quat.create();
const up = vec3.create(0, 1, 0);

// Per frame (zero allocations):
function update(dt: number, time: number): void {
  vec3.scale(step, vel, dt);
  vec3.add(pos, pos, step);
  quat.fromAxisAngle(spin, up, time);
  crate.position.set(pos[0], pos[1], pos[2]);
  crate.quaternion.set(spin[0], spin[1], spin[2], spin[3]);
}
```

| Avoid every frame | Do instead |
| --- | --- |
| `[x, y, z]`, `{ x, y }`, `new Float32Array(3)` | Reuse preallocated typed arrays |
| `.map()`, `.filter()`, `.forEach(fn)`, `for...of` on `Map` | Indexed `for (let i = 0; i < n; i++)` loops |
| `` `${fps} fps` ``, `.toFixed()`, `JSON.stringify()` | Update HUD strings only when the displayed value changes |

> [!TIP]
> To check for allocations, record a few seconds of play in the Performance panel of Chrome DevTools with Memory checked. The JS heap line stays flat when the frame loop allocates nothing.

## What costs what

| Area | What drives frame cost, and what to do |
| --- | --- |
| Statics | Visible chunks and material draws, not the object count. A static mesh over 16,384 vertices is drawn instanced, not merged ([Rendering pipeline](../architecture/rendering-pipeline.md)). |
| Dynamic instances | Each distinct `(mesh, materials, pipeline)` set is one instanced draw: share materials to draw fewer. Only moved slots upload (`stats.dynamicMoved`). |
| Materials | Materials that share textures and sampler share one bind group. Per-slot UV overrides (`normalUv`, `ormUv`, `emissiveUv`), `unlit`, vertex colors and `stretch` each use their own pipeline variant. |
| Blended and additive | Overdraw, plus a far-to-near radix sort. Use `alphaMode: 'mask'` for sharp cutouts. |
| Lights | With `lightCulling: 'auto'`, under 12 local lights are looped per pixel; 12 or more use a clustered grid (`stats.clustered` is `1`). `setLayerIntensity` writes one float. |
| Shadows | Still casters cost no GPU time. Set `moveThreshold` on gently swaying shadowed lights. Memory per atlas page is in [Lights and shadows](lights-and-shadows.md) and `stats.shadowBytes`. |
| Particles | No CPU work per living particle unless the kind has `sort: true`. GPU cost is billboard overdraw. |
| Post-processing | A disabled effect runs no pass. Depth of field runs only on the `high` and `ultra` tiers. |
| Animation and physics | Under Node, pass `createAnimWorld({ timings: false })`. Read physics `world.stats` for diagnostics only, not every frame. |

To hold a GPU frame time, turn on dynamic resolution. The engine scales the internal resolution between the tier's bounds:

```ts
engine.post.dynamicResolution = true; // default false
engine.post.targetGpuMs = 12;         // ms of GPU time to stay under; default 14
```

## Large and dense scenes

Culling on the CPU is automatic. A small scene tests every chunk or instance in turn. A large one builds a hierarchy at load that skips whole regions and draws the same things in the same order. Large means about a thousand static chunks on WebGPU, or two thousand static instances on WebGL 2. There is nothing to set.

A mesh is culled by a ball round its origin. With world coordinates in its vertices, that ball reaches from the origin of the world to the mesh, so it hardly ever leaves the view. Statics are taken care of on both backends. On WebGL 2 a static stays at the origin when its mesh is skinned or drawn by clusters, or its material has a vertex hook, a bump height or an impostor. For what you place with `scene.add`, build the mesh about its middle.

For scattered detail such as grass and pebbles, you can also stop drawing what is too small or too far to matter. This is off unless you ask, and it changes the picture:

```ts
const scene = await engine.createScene(content, {
  cutoff: { size: { hideBelow: 4, showAbove: 6 } }, // output pixels; the gap stops flicker
});
```

Shadows still come from hidden objects. With `fade: true` things dissolve across the two numbers instead of popping. See [Cutoffs](../reference/api/scene-options.md#cutoffs).

In a WebGPU scene where much static geometry stands behind other geometry, the GPU can leave out what is hidden:

```ts
import { createOcclusionCulling } from 'zorzajs/occlusion';

await createOcclusionCulling(scene);
```

It does not help every scene, so measure `stats.gpuMsMean` with and without it. See [Occlusion culling](../reference/api/occlusion.md).

A game often knows that a thing is in the way or out of sight, such as a wall in front of the camera. Give the camera a mask and that instance a bit the mask lacks. Both can be written from 0.9.0:

```ts
camera.mask = 1; // once: draw what has bit 1, the default of every instance
wall.visibility = 2; // while it is in the way; 1 shows it again
```

`engine.start` and `engine.frame` draw by this mask. Unlike `visible = false`, this keeps the shadow: shadows ignore the masks. `scene.pick(ray, hit, 2)` or a pick with no mask still finds the instance.

In a view list each view's `mask` decides instead. Give a mirror or other view the bit where the object can still be seen. Screen-space reflections show only what was drawn.

## Stats to check first

Start here when chasing a slowdown. The [Stats reference](../reference/stats.md) lists every field.

| Symptom | Fields to inspect |
| --- | --- |
| Frame drops or hitches | `frameMsP50`, `frameMsP95`, `frameMsP99` (target ≤ 16.7 ms at 60 Hz) |
| CPU-bound vs. GPU-bound | `cpuMean.total` vs. `gpuMsMean` |
| CPU hotspot | `cpuMean`: `update`, `transforms`, `cull`, `sort`, `encode`, `shadow`, `cluster`, `lifecycle`, `particles` |
| Too many draws or triangles | `drawCalls`, `staticDraws`, `dynamicDraws`, `chunksVisible`, `triangles` |
| Heavy GPU uploads | `uploadBytes`, `dynamicMoved` |
| Shadow cache thrashing | `shadowViewsUpdated`, `shadowStaticRenders`, `shadowCacheHitRate` |
| Light cluster overflow | `clustered`, `clusterOverflow` |
| Leaks or late compiles | `textureBytes`, `targetBytes`, `bufferBytes`, `shadowBytes`, `lateCompiles` (must be 0), `gpuErrors` (must be 0) |

## Record a trace

Use [`zorzajs/devtools`](../reference/api/devtools.md) to find the frame that missed. Attach before `engine.start`, play until it stutters and read the overlay.

```ts
const { attach, createTrace, openOverlay } = await import('zorzajs/devtools');
const trace = createTrace();
attach(engine, trace);
await openOverlay(trace);
```

To see what a frame draws, create a frame debugger before the scene and pass it to the overlay. **Record frame** lists the passes and draws of the next frame, with the reason each draw did not batch ([frame debugger](../reference/api/devtools.md#frame-debugger)).

```ts
const { createFrameDebugger } = await import('zorzajs/devtools');
await openOverlay(trace, { frames: createFrameDebugger(engine) });
```

The overlay stops on the first frame over 25.5 ms and sets it beside an ordinary one.

## Find the cause

A [diagnostic view](../reference/api/devtools.md#diagnostic-views) shows one frame as one number per pixel. Create the views before the scene and pass them to the overlay.

```ts
const { createDiagnostics } = await import('zorzajs/devtools');
await openOverlay(trace, { diagnostics: createDiagnostics(engine) });
```

| Question | View |
| --- | --- |
| Is the same pixel shaded many times? | `overdraw` |
| Are triangles smaller than pixels? | `triangleDensity` |
| Do too many lights reach a surface? | `lightCount` |
| Which surfaces read many textures? | `shaderComplexity` (an estimate) |
| Are textures larger than the screen needs? | `mipLevel` (inferred) |
| Why does a temporal picture smear or flicker? | `motion` |
| Why is an object drawn, or not? | [`freezeCulling`](../reference/api/devtools.md#frozen-culling) |

A view shows where to look, not what it costs. Change the scene and time the difference.

To test what causes the miss, [find what makes a frame slow](find-what-makes-a-frame-slow.md).
