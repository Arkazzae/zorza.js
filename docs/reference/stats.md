# Stats reference

`engine.stats` is a single preallocated `Stats` record (`src/render/stats.ts`) updated every frame with zero allocations.

```ts
engine.start(scene, camera, update, () => {
  const s = engine.stats;
  if (s.frame % 60 === 0) {
    console.log(s.frameMsP50, s.cpuMean.total, s.gpuMsMean, s.drawCalls);
  }
});
```

> [!TIP]
> Rolling means and percentiles compute over a 240-frame ring and refresh every 30 frames. Compare `cpuMean` and `gpuMsMean` rather than noisy single-frame readings. CPU timers round to `0.1 ms` unless the page is cross-origin isolated, and GPU timers require `timestamp-query` (quantizing to `65.5 µs` and arriving a few frames late; compare full-frame `gpuMsMean` instead of overlapping passes on tile GPUs).

## Frame and device

| Field | Unit | Meaning |
| --- | --- | --- |
| `frame` | count | Clock frame counter |
| `tier`, `msaa`, `colorFormat` | metadata | Active quality tier, MSAA samples (`1` or `4`), HDR format (`rg11b10ufloat` or `rgba16float`) |
| `direct` | flag | The last frame drew straight into the canvas, with no HDR target and no output pass (`PostSettings.directOutput`, WebGPU) |
| `width`, `height` | px | Canvas backing-store dimensions |
| `frameMs`, `frameMsP50`, `frameMsP95`, `frameMsP99` | ms | Wall-clock frame interval and rolling percentiles |
| `readyMs` | ms | Optional host-populated time from navigation start to first frames |
| `sceneBuildMs` | ms | CPU duration of last `createScene` |
| `pipelines`, `lateCompiles`, `gpuErrors` | count | Total pipelines; post-frame-1 compiles, on WebGL 2 the programs linked inside a frame (must stay `0`); uncaptured GPU errors (must stay `0`) |

## CPU split (`cpuMs` and `cpuMean`)

Both records share the `CpuSplit` layout (in ms); `cpuMsP50`, `cpuMsP95`, and `cpuMsMax` track `cpuMs.total`:

| Field | Phase |
| --- | --- |
| `update` | Game `update` callback |
| `frame` | Camera, frame uniform, and light upload |
| `transforms` | Dirty dynamic transform/record uploads (and spawn re-sort) |
| `cull` | Static chunk cull + fused dynamic opaque cull and draw-run build |
| `sort` | Blended cull, distance keys, and radix sort |
| `drawList` | Blended draw build and draw-order upload |
| `encode` | Command encoding, bundle execution, and queue submit |
| `shadow` | Shadow fitting, culling, cache checks, and view uploads |
| `cluster` | Clustered light grid build and dirty upload |
| `lifecycle` | Removal flush, attachment resolver, and anchor projection |
| `particles` | Particle emitter updates, spawning, culling, sorting, and uploads |
| `render` | Total renderer CPU time |
| `total` | Total `engine.frame` CPU time |

## GPU timing and resolution

| Field | Unit | Meaning |
| --- | --- | --- |
| `timestampQuery`, `gpuSamples` | bool, count | Whether GPU timestamps are active and how many readbacks have arrived |
| `gpuSampleFrame`, `gpuSampleView` | frame, view index | Origin of `gpuMs.total`. Frame 0 and view `null` mean no measurement. Single-camera frames are view 0. After `frameViews` they describe the last view; [`list.gpu(i)`](api/camera-and-views.md#camera-views-and-portals) has each one. |
| `gpuSpanBeginNs`, `gpuSpanEndNs` | GPU ns | Raw timestamps of that span. 0 on WebGL 2, which measures a duration only. |
| `gpuSamplesDropped`, `gpuSamplesExpired` | count | Frames of that timer not measured (no free readback or query, or another time-elapsed query was open), and results thrown away (disjoint GPU, failed frame or readback). |
| `gpuMs`, `gpuPassMean` | ms | WebGL 2 and camera views fill `total` only. Last and rolling-mean per-pass times: `main`, `output`, `shadow`, `bloom`, `dof`, `depth`, `glass`, `ambient` (`gpuMs.total` = full span; `ambient` = the six passes that remake the scene's ambient cube after a write to `scene.ambient` or `envIntensity`, 0 on other frames) |
| `gpuMsMean`, `gpuMsP50`, `gpuMsP95` | ms | Rolling mean and percentiles of GPU frame span |
| `opaqueColor`, `opaqueDepth` | `0 \| 1` | Whether the main pass split for `opaqueColor` and/or resolved Part-A depth |
| `renderScale`, `renderWidth`, `renderHeight`, `renderScaleMin`, `renderScaleChanges` | ratio / px / count | Internal render scale state and dynamic-resolution counters |

## Draws, geometry, and memory

With `frameViews`, draw calls, submitted triangles, uploads, visible dynamic items and culled items add up across views. A dynamic item visible to two cameras counts twice. Its transform counts once if the first view uploads it and the second reuses it. Scene capacity and memory stay shared.

| Field | Unit | Meaning |
| --- | --- | --- |
| `drawCalls`, `staticDraws`, `staticDrawsTotal`, `dynamicDraws` | count | Issued draws (frame total, visible static, all static, dynamic) |
| `chunks`, `chunksVisible`, `bundlesExecuted` | count | Static chunks total/visible and executed render bundles |
| `triangles`, `staticTriangles`, `staticTrianglesTotal`, `dynamicTriangles` | count | Triangles submitted this frame |
| `instances`, `staticInstances`, `dynamicInstances`, `dynamicVisible`, `dynamicMoved`, `culled` | count | Instance totals, visible dynamic submeshes, uploaded movers, culled items |
| `staticMeshesMerged`, `lights` | count | Static meshes merged at build; scene lights |
| `uploadBytes` | B | Per-frame `writeBuffer` bytes |
| `textureBytes`, `targetBytes`, `opaqueColorBytes`, `bufferBytes` | B | GPU allocations (`opaqueColorBytes` is included in `targetBytes`) |

## Shadows, clusters, lifecycle, and particles

| Area | Fields |
| --- | --- |
| Shadows | `shadowViews`, `shadowViewsUpdated`, `shadowStaticRenders`, `shadowDraws`, `shadowPasses`, `shadowCacheHits`, `shadowCacheMisses`, `shadowViewsIdle`, `shadowCacheHitRate` (`0–1`), `shadowBytes` |
| Clusters | `clustered` (`0 \| 1`), `clusterEntries`, `clusterOverflow`, `clusterUploadBytes` |
| Lifecycle & attachments | `instancesAlive`, `instanceSlots`, `instanceSlotsFree`, `instancesSpawned`, `instancesRemoved`, `dynamicSortRebuilds`, `instanceGenerationWraps`, `attachments`, `attachmentsVisited`, `attachmentsResolved`, `attachmentsSheared`, `anchors`, `anchorsVisible` |
| Particles (`stats.particles`) | `emitters`, `live`, `drawn`, `spawned`, `dropped`, `sorted`, `draws`, `uploadBytes` |
| Temporal antialiasing (`stats.taa`) | `historyFrames` (frames since its history started afresh, `0` on such a frame), `jitterX`, `jitterY` (the projection's sub-pixel offset in pixels of the render target); all `0` on a frame it did not run |

## Tracked memory by owner

The byte counters above say how much; the memory inspector says who holds it. It is internal to the engine's development tools (`inspectMemory` and `diffMemory` in `src/gpu/memory-inspector.ts`, not a package entry). Turn it on before `createEngine`: a scope that already exists is not observed. While it is off, no code of it is loaded and the ledger keeps only its counters.

```ts
const inspector = inspectMemory();
const engine = await createEngine(canvas);
const before = inspector.snapshot();
// load a level, draw, release it
const { added, retainedBytes } = diffMemory(before, inspector.snapshot());
```

`snapshot()` returns plain data:

| Field | Meaning |
| --- | --- |
| `trackedBytes`, `peakBytes` | What is held now and the most held since the inspector was turned on. A replacement releases before it creates, so a resize does not count both sizes. |
| `counters` | `bufferBytes`, `textureBytes`, `targetBytes`: the same partition as `engine.stats`, which refreshes them once a frame on WebGL 2. |
| `owners` | `engine`, `scene N`, `views N` (shared by a view list) and `views N, view i`, each with current and peak bytes, in total and by group (`textures`, `buffers`, `shadow atlases`, `histories`, `render targets`). An owner leaves the list when it is released. |
| `resources` | Each object once: creation order, owner, group, kind, label, format, width, height, depth or layers, mips, samples, bytes, `ownerFrame`. |

`diffMemory(before, after)` lists what was added and removed, with the bytes of each, by owner. With `before` taken before a load and `after` taken after its release, `added` is what was retained.

"Tracked" is the size computed from each description of what the engine created. It is not device-wide video memory: driver padding, the canvas's own buffers, pipelines, programs and other applications are not included.

Draws are not observed, so no resource has a last use of its own. `ownerFrame` is the last frame a view of a view list drew, and `null` for every other owner.

## Test harness record (`__zorza`)

Pages driven by `tools/shot.ts` publish:

```ts
globalThis.__zorza = { ready: boolean, error: string | null, frame: number, stats: object };
```

See [GPU testing](../development/gpu-testing.md#making-your-own-page-testable).
