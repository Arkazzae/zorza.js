# Performance rules for game code

Zorza.js is designed so frame time scales with what is visible and what changed, with zero GC allocations per frame. Follow these rules in your game code to keep frame times flat.

## Core rules

1. **Zero allocations in the frame loop.** Do not create objects, arrays, closures, or strings every frame in steady state. Allocate scratch buffers at load time or resize.
2. **Pre-size scene capacities.** Set `SceneOptions.dynamicCapacity`, `jointCapacity`, and `maxLights` at `createScene` so buffers do not grow during gameplay.
3. **Never write unchanged state.** Only move or dirty what actually changed; static objects and still dynamic instances upload zero bytes.
4. **Measure on real hardware.** Verify `adapter.fallback === false` and average timings across many frames (single frames have coarse timers and GPU clock jitter).

## Allocation-free update pattern

All math helpers in `zorzajs/core` write into caller-provided `out` buffers:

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

| Avoid per frame | Do instead |
| --- | --- |
| `[x, y, z]`, `{ x, y }`, `new Float32Array(3)` | Reuse preallocated typed arrays |
| `.map()`, `.filter()`, `.forEach(fn)`, `for...of` on `Map` | Indexed `for (let i = 0; i < n; i++)` loops |
| `` `${fps} fps` ``, `.toFixed()`, `JSON.stringify()` | Update HUD strings only when the displayed value changes |

**Verify zero growth:** Run your page under `tools/shot.ts` and check `heap.growthBytes` over 300 frames.

## Per-feature cost model

| Feature | What drives cost |
| --- | --- |
| **Statics** | Visible chunks and material draws (not total object count). Meshes > 16,384 verts stay instanced to keep load times fast. |
| **Dynamic instances** | Fewer distinct `(mesh, materials, pipeline)` combinations = fewer instanced draws. Only moved slots upload (`stats.dynamicMoved`). |
| **Materials** | Sharing textures + sampler shares a bind group. Per-slot UV overrides (`normalUv`/`ormUv`/`emissiveUv`), `unlit`, vertex colors, and `stretch` use distinct pipeline variants. |
| **Blended / additive** | Overdraw + far-to-near radix sort. Prefer `alphaMode: 'mask'` for sharp cutouts. |
| **Lights** | Flat walk < 12 local lights; clustered grid ≥ 12 (`~0.02–0.25 ms` CPU). `setLayerIntensity` costs 1 float. |
| **Shadows** | `2 × pageSize² × 4 B` per atlas page; zero GPU pass when static & dynamic casters are still. Set `moveThreshold` on gently moving shadowed lights. |
| **Particles** | Zero CPU per living particle unless `sort: true`. GPU cost is billboard overdraw. |
| **Post-processing** | Off = zero passes. DoF runs only on `high`/`ultra`. Enable `post.dynamicResolution` to hold a GPU frame budget. |
| **Audio / Animation / Physics** | `createAnimWorld({ timings: false })` skips Node `performance.now()` allocations; read `world.stats` in physics only for diagnostics (not every frame). |

## Key stats to watch

See [Stats reference](../reference/stats.md) for every field. Start with these diagnostics:

| Symptom | Check |
| --- | --- |
| Frame drops / stutter | `frameMsP50`, `frameMsP95`, `frameMsP99` (target ≤ 16.7 ms @ 60 Hz) |
| CPU-bound vs. GPU-bound | `cpuMean.total` vs. `gpuMsMean` |
| CPU hotspot | `cpuMean`: `update`, `transforms`, `cull`, `sort`, `encode`, `shadow`, `cluster`, `lifecycle`, `particles` |
| Too many draws / triangles | `drawCalls`, `staticDraws`, `dynamicDraws`, `chunksVisible`, `triangles` |
| Excessive GPU uploads | `uploadBytes`, `dynamicMoved` |
| Shadow cache thrashing | `shadowViewsUpdated`, `shadowStaticRenders`, `shadowCacheHitRate` |
| Light cluster overflow | `clustered`, `clusterOverflow` |
| Memory / shader leaks | `textureBytes`, `targetBytes`, `bufferBytes`, `shadowBytes`, `lateCompiles` (must be 0), `gpuErrors` (must be 0) |
