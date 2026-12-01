# Stats

`engine.stats` is one preallocated record, updated every frame, with plain numeric fields so automation can serialise it. This page lists the fields, what they mean and their units. The type is `Stats` in `src/render/stats.ts`; [ARCHITECTURE.md §7](../../ARCHITECTURE.md#stats-and-the-test-harness) says why it exists. For which fields to watch while writing game code, see the [performance guide](../guides/performance.md).

Reading it costs nothing and allocates nothing:

```ts
engine.start(scene, camera, update, () => {
  const s = engine.stats;
  if (s.frame % 60 === 0) console.log(s.frameMsP50, s.cpuMean.total, s.gpuMsMean, s.drawCalls);
});
```

## How the numbers are produced

- **Means and percentiles** come from a ring of the last 240 frames and are refreshed every 30 frames. Single-frame fields (`cpuMs`, `frameMs`, `gpuMs`) are noisy.
- **CPU time** is read with `performance.now()`, which a page that is not cross-origin isolated sees in steps of 0.1 ms. Compare means, not single frames.
- **GPU time** comes from timestamp queries and is `0` when the adapter has no `timestamp-query` feature (`timestampQuery` is then `false`) or when `timestamps: false` was passed to `createEngine`. Values arrive a few frames late. Timestamps are quantised to 65.5 microseconds.
- **Passes overlap on tile GPUs**, so the time of one pass includes waiting on other work. Compare cost between runs with the frame span (`gpuMsMean`), not with per-pass times.

## Frame and device

| Field | Unit | Meaning |
| --- | --- | --- |
| `frame` | frames | The clock's frame counter. |
| `tier` | name | The tier passed to `createEngine` (`'high'` when none). |
| `width`, `height` | pixels | Canvas backing store. |
| `msaa` | samples | 1 or 4 (the tier's knob). |
| `colorFormat` | name | Scene colour format: `rg11b10ufloat` when the adapter offers `rg11b10ufloat-renderable`, otherwise `rgba16float`. |
| `frameMs`, `frameMsP50`, `frameMsP95`, `frameMsP99` | ms | Wall-clock interval between frames, and its percentiles over the ring. |
| `readyMs` | ms | Set by the host page: time from navigation start to the first rendered frames. The example pages set it; the engine does not. |
| `sceneBuildMs` | ms | CPU time of the last `createScene` (upload, merge, bundle recording). |
| `gpuErrors` | count | Uncaptured GPU errors. Should stay 0. |
| `pipelines` | count | Pipelines created. |
| `lateCompiles` | count | Pipelines and shader modules created after the first frame, outside a scene build. Should stay 0; the example pages fail on it. |

## CPU time

`cpuMs` holds the last frame and `cpuMean` the mean over the ring. Both are a `CpuSplit`:

| Field | Meaning |
| --- | --- |
| `update` | Your `update` callback. |
| `frame` | Camera, frame uniforms and light upload. |
| `transforms` | Dirty dynamic transform and record uploads (and the one-off re-sort after spawning). |
| `cull` | Static chunk culling, then the fused dynamic pass: cull opaque items, write the draw order, merge runs into draws. |
| `sort` | Blended items: cull, distance keys, radix sort. |
| `drawList` | Blended draw build and the draw-order upload. |
| `encode` | Command encoding, bundle execution and submit. |
| `render` | Everything the renderer did this frame. |
| `shadow` | Shadow views: fitting, per-view chunk and caster culling, change detection, view uploads. |
| `cluster` | Clustered light assignment and the changed-range upload of the cluster buffers. |
| `lifecycle` | The removal flush, the attachment resolver and the anchor projection. |
| `particles` | Particles: spawning, emitter culling, the CPU sort of sorted kinds and the uploads (part of `render`, not of `frame`). |
| `total` | The whole of `engine.frame` as the engine measures it: update, lifecycle, render and the anchor projection. |

`cpuMsP50`, `cpuMsP95` and `cpuMsMax` are percentiles of `cpuMs.total` over the ring.

## GPU time

| Field | Unit | Meaning |
| --- | --- | --- |
| `timestampQuery` | boolean | Whether GPU timings are available. |
| `gpuMs` | ms | Last readback: `main`, `output`, `shadow`, `bloom`, `dof`, `depth`, `glass`, and `total`, the span from the first pass beginning to the last ending. On a frame that splits the main pass, `main` spans both of its parts and `glass` the gap between them (0 on other frames). |
| `gpuPassMean` | ms | Ring means of the per-pass times: `main`, `output`, `shadow`, `bloom`, `dof`, `depth`, `glass`. |
| `opaqueColor` | 0 or 1 | 1 on frames that split the main pass to read the opaque scene's colour (the engine's glass will; nothing does yet outside the viewer's `split=1` test switch). |
| `opaqueDepth` | 0 or 1 | 1 on frames that also made the opaque scene's depth single-sampled between the two parts. |
| `gpuMsMean`, `gpuMsP50`, `gpuMsP95` | ms | Mean and percentiles of the frame span over the ring. This is the figure to compare between builds. |
| `gpuSamples` | count | Timestamp readbacks received. |

## Internal resolution

| Field | Unit | Meaning |
| --- | --- | --- |
| `renderScale` | fraction of the canvas | Scale the scene is drawn at. |
| `renderWidth`, `renderHeight` | pixels | Rendered size. |
| `renderScaleMin` | fraction | Lowest scale used so far. |
| `renderScaleChanges` | count | Times the dynamic-resolution controller changed the scale. |

## Draws and geometry

| Field | Unit | Meaning |
| --- | --- | --- |
| `drawCalls` | count | Draw calls issued this frame (inside executed bundles plus dynamic). |
| `staticDraws`, `staticDrawsTotal` | count | Static draws issued, and in all chunks (visible or not). |
| `dynamicDraws` | count | Dynamic draws. |
| `chunks`, `chunksVisible` | count | Static chunks, and those inside the view. |
| `bundlesExecuted` | count | Render bundles executed. |
| `triangles`, `staticTriangles`, `staticTrianglesTotal`, `dynamicTriangles` | count | Triangles in this frame's draws (static plus dynamic), the static part, static triangles in all chunks (visible or not), and the dynamic part. |
| `instances`, `staticInstances` | count | Static records in the scene plus visible dynamic items, and static records alone. |
| `dynamicInstances` | count | Live dynamic instances. |
| `dynamicVisible` | count | Visible submesh items. |
| `dynamicMoved` | count | Instances whose transform was uploaded this frame. |
| `culled` | count | Dynamic items culled this frame. |
| `staticMeshesMerged` | count | Static meshes merged into chunk geometry at scene build. |
| `lights` | count | Lights in the scene. |

## Memory and uploads

| Field | Unit | Meaning |
| --- | --- | --- |
| `uploadBytes` | bytes | Written with `writeBuffer` this frame: transforms, records, draw order, joints. |
| `textureBytes` | bytes | Asset textures. |
| `targetBytes` | bytes | Render targets (MSAA targets are counted too). |
| `opaqueColorBytes` | bytes | The opaque scene's colour with its mip levels, allocated by the first frame that splits the main pass (also in `targetBytes`). |
| `bufferBytes` | bytes | Buffers. |

The three byte counters are the engine's, scene bytes included. After `scene.destroy()` they return to their values before `createScene`, to the byte, unless the engine allocated objects of its own in between.

## Shadows

| Field | Unit | Meaning |
| --- | --- | --- |
| `shadowViews` | count | Views allocated: a spot light 1, a point light 6, a cascaded sun one per cascade. |
| `shadowViewsUpdated` | count | Views whose live tile was rewritten this frame. |
| `shadowStaticRenders` | count | Views whose static casters were re-rendered into the cache this frame (cache misses). |
| `shadowDraws`, `shadowPasses` | count | Draw calls and passes in shadow rendering this frame. |
| `shadowCacheHits`, `shadowCacheMisses`, `shadowViewsIdle` | count | Since scene start: view-frames that reused cached static depth, that re-rendered it, and that cost nothing at all. |
| `shadowCacheHitRate` | 0 to 1 | `shadowCacheHits / (hits + misses)`. |
| `shadowBytes` | bytes | The live and cached shadow atlases. |

## Light clusters

| Field | Unit | Meaning |
| --- | --- | --- |
| `clustered` | 0 or 1 | 1 when the clustered light walk was used this frame, 0 for the flat loop. |
| `clusterEntries` | count | Light-cluster pairs this frame. |
| `clusterOverflow` | count | Pairs dropped because the index list was full; the frame falls back to the flat loop. |
| `clusterUploadBytes` | bytes | Uploaded this frame. |

## Instance lifecycle

| Field | Unit | Meaning |
| --- | --- | --- |
| `instancesAlive` | count | Live instances (equals `dynamicInstances`). |
| `instanceSlots`, `instanceSlotsFree` | count | Slots allocated (the null slot excluded) and free for reuse. |
| `instancesSpawned`, `instancesRemoved` | count | This frame. |
| `dynamicSortRebuilds` | count | Rebuilds of the sorted dynamic list since scene start. |
| `instanceGenerationWraps` | count | Times since scene start a slot's generation wrapped; from then on a handle kept that long could name a newer instance. |
| `attachments` | count | Attachment rows. |
| `attachmentsVisited` | count | Rows the resolver looked at this frame (0 when no parent moved). |
| `attachmentsResolved` | count | Rows it recomputed. |
| `attachmentsSheared` | count | Rows recomputed this frame under a stretched parent whose exact transform has shear, which the child's rotation and per-axis scale leave out ([per-axis scale](../guides/scenes-and-instances.md#per-axis-scale-and-mirrors)). |
| `anchors`, `anchorsVisible` | count | Anchors registered, and visible after this frame's projection. |

## Particles

`stats.particles`, all 0 in a scene without `SceneOptions.particles` ([particles](../guides/particles.md)). Their draws, triangles and bytes are also counted in `drawCalls`, `triangles` and `uploadBytes`.

| Field | Unit | Meaning |
| --- | --- | --- |
| `emitters` | count | Emitters that exist, removed ones whose particles still live included. |
| `live` | count | Particles alive, to 1/240 s. One the ground kills counts until the end of its lifetime. |
| `drawn` | count | Particles the GPU drew this frame: the windows of the emitters in view (sorted kinds: their live particles). Above `live` when lifetimes vary: a particle past its own life is drawn as an empty quad until every particle spawned before it has died. |
| `spawned`, `dropped` | count | This frame; dropped because their emitter's ring was full. |
| `sorted` | count | Particles of sorted kinds placed and sorted on the CPU this frame. |
| `draws` | count | Draw calls: one per emitter in view with particles. |
| `uploadBytes` | bytes | Written this frame: the new particles (32 B each), the sorted orders (4 B a particle) and the particle clock (16 B). |

## The test harness record

Every example page also publishes `globalThis.__zorza`, which `tools/shot.ts` and `tools/bench.ts` read:

```ts
globalThis.__zorza = { ready: boolean, error: string | null, frame: number, stats: { ... } }
```

A page of your own can publish the same record to be driven by [`tools/shot.ts`](../development/gpu-testing.md).
