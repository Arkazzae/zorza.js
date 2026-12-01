# Performance rules for game code

Zorza is built so frame cost tracks what's visible and what moved, with zero allocations per frame. Game code can easily undo both if it allocates scratch objects or rewrites untouched transforms every tick.

## Four habits that keep frames flat

1. Don't allocate inside the frame loop. Create scratch vectors, quaternions, hit records, and pose arrays at load time or resize, never every tick.
2. Pre-size scene capacities (`SceneOptions.dynamicCapacity`, `jointCapacity`, `maxLights`) near your peak counts so GPU buffers don't grow mid-game.
3. Only touch what actually moved. Static chunks and unmoved dynamic instances upload zero bytes.
4. Measure on real hardware. Make sure `adapter.fallback` is `false` and compare multi-frame means rather than noisy single frames.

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
  scene.setTransform(crate, pos[0], pos[1], pos[2], spin[0], spin[1], spin[2], spin[3], 1);
}
```

| Avoid every frame | Do instead |
| --- | --- |
| `[x, y, z]`, `{ x, y }`, `new Float32Array(3)` | Reuse preallocated typed arrays |
| `.map()`, `.filter()`, `.forEach(fn)`, `for...of` on `Map` | Indexed `for (let i = 0; i < n; i++)` loops |
| `` `${fps} fps` ``, `.toFixed()`, `JSON.stringify()` | Update HUD strings only when the displayed value changes |

> [!TIP]
> Verify zero steady-state allocations automatically with `tools/shot.ts`: check that `heap.growthBytes` stays near `0` over a 300-frame run.

## What costs what

| Area | What drives frame cost |
| --- | --- |
| Statics | Visible chunks and material draws, not total object count. Meshes over 16,384 vertices stay instanced so load stays fast. |
| Dynamic instances | Fewer distinct `(mesh, materials, pipeline)` pairs mean fewer instanced draws. Only moved slots upload (`stats.dynamicMoved`). |
| Materials | Materials sharing textures and sampler share one bind group. Per-slot UV overrides (`normalUv`/`ormUv`/`emissiveUv`), `unlit`, vertex colors, and `stretch` use distinct pipeline variants. |
| Blended and additive | Overdraw plus far-to-near radix sorting. Prefer `alphaMode: 'mask'` for sharp cutouts. |
| Lights | Flat loop below 12 local lights; clustered grid at 12+ (`~0.02–0.25 ms` CPU). `setLayerIntensity` costs one float. |
| Shadows | `2 × pageSize² × 4 B` per atlas page; zero GPU work when casters are still. Set `moveThreshold` on gently swaying shadowed lights. |
| Particles | Zero CPU per living particle unless `sort: true`. GPU cost is billboard overdraw. |
| Post-processing | Disabled effects run zero passes. DoF runs only on `high` and `ultra`. Turn on `post.dynamicResolution` to hold a GPU target. |
| Animation and physics | Pass `createAnimWorld({ timings: false })` under Node; read `world.stats` in physics only for diagnostics, not every frame. |

## Stats to check first

Full list in [Stats reference](../reference/stats.md). Start here when chasing a slowdown:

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
