# Zorza.js 0.9.0 performance, developer tools and rendering plan

The [3D feature roadmap](plan-0.9.0-3d.md) connects the Three.js, Babylon.js and PlayCanvas comparisons to the milestones below. The [five PlayCanvas additions](plan-0.9.0-3d.md#playcanvas-priorities) target 0.8.3–0.8.5. Start with shared geometry for imported instances, then add tag queries, directional animation blending, automatic menu layout and localisation. Qualify each separately in 0.9.0. The M2 requirements remain unchanged.

**Start with a slow frame.** A developer should be able to select it in a timeline, inspect the work submitted for that view, test one suspected cause on a repeatable scene and keep the result as a regression check. The [performance tooling plan](plan-0.9.0-performance.md) defines the first deliverables, the proposed API and CLI, and how to verify their cost.

**Draft for review.** The 14 December roadmap calls for an independent FSR 2-class temporal upscaler and a progressive path tracer. Both target WebGPU compute. The shared tracing core also serves lightmap baking and live GI probes. The [0.8.0 release](plan-0.8.0.md#21-cluster-lod-and-diffuse-gi) owns the Cluster LOD runtime, streaming and diffuse GI integration.

**New proposal for this cycle.** Evaluate hierarchical visibility and two-phase Hi-Z alongside those commitments. The key integration test is a fast turn through a doorway at half resolution. The room must appear on the first frame it becomes visible, without a trail from the wall. A failed occlusion experiment must leave the upscaler and path tracer usable.

[Temporal measurements](temporal-0.7.2.md) · [Cluster LOD measurements](cluster-lod-0.7.2.md) · [Hardware tests](gpu-testing.md)

Keep the 0.7.2 pack reader and startup budget. Load each new subsystem on demand. Qualify explicit modes first. The intended WebGPU temporal mode replaces TAA even at native scale once it passes the quality, memory and timing checks. Keep TAA available as a fallback. All thresholds below are targets awaiting measurement.

## Delivery order

| Step | Depends on | Deliverable | Decision |
| --- | --- | --- | --- |
| M0 | 0.7.2 control | Reproducible camera tracks, raw frame captures and paired measurement runner | Freeze a control revision, hardware and quality settings before tuning. |
| P0 | M0 | Timeline profiler, trace export, paired A/B runner and budget checks | Reproduce a known slow frame, attribute delayed GPU results and catch a planted regression before tuning. |
| P1 | P0 | Frame, memory and visibility inspectors plus Analyze Scene | Reproduce and isolate a known issue. Add overlays for new passes as each lands. |
| P2 | P1 | Shader and asset analysis, replay and regression dashboard | Link findings to source assets and show matched runs from two revisions. |
| M1 | M0 | Shared per-view coordinates, history lifetime, depth rules and debug counters | Prove two interleaved views agree with isolated runs. |
| R1 | M0 | WGSL traversal of the existing GI trees | Compare closest and shadow hits with the TypeScript implementation. |
| R2 | R1 | Progressive path tracer, GPU acceleration of the 0.8.0 lightmap baker and GPU probes | Check convergence, seams, leaks and throughput independently. |
| V1 | M1 | CPU hierarchy, projected-size and distance policies | Keep the flat loop for workloads where it wins. |
| U1 | M1 | Zorza temporal upscaler for a fixed-scale main camera | Compare against spatial scaling and the existing temporal resolve. |
| V2 | V1 | WebGPU indexed indirect draws and two-phase Hi-Z | Prove visibility before measuring savings. |
| U2 | U1 | Reactive surfaces, prepared views, dynamic resolution and fallback checks | Test each scale transition and view cut independently. |
| C1 | M1 | Recheck cluster motion and depth with the new temporal pipeline | Compare with discrete LOD at equal image error. |
| V3 | V2 + C1 | Cone, shadow and terrain trials | Promote each part only on its own evidence. |
| M2 | P1 + U2 + R2 + C1, plus V2 if promoted | Combined flight, compatibility and package checks | Publish supported combinations, actual costs, profiler overhead and remaining limits. |

M1 and R1 correctness work can start alongside P0. Record P0 baselines before optimising any path. V1, U1 and C1 can start together after M1. U1 must also run with the ordinary draw list. V2 must run at native resolution without temporal processing. Neither depends on the cluster hierarchy or a new pack format.

| Capability | WebGPU | WebGL 2 |
| --- | --- | --- |
| Temporal image | Single-sample compute reconstruction including native resolution | Existing TAA and spatial scaling |
| Ray queries and lighting | WGSL traversal, progressive preview, baking and GPU probes | TypeScript probes in the app or its worker, display baked lightmaps |
| Geometry | Indexed cluster draws, optional indirect visibility | Fixed-error cuts from the same DAG, ordinary instancing and CPU visibility |

## P0 to P2. Performance tools

Build the proposed `zorzajs/devtools` entry independently of engine startup. Start with the [existing profiler fixture](../../examples/profiler-check/README.md), CPU and GPU timings, memory accounting and [benchmark suites](../../bench/README.md). Expose the same evidence in the browser and in CI.

- **P0.** Attribute work to its original frame and view. Export bounded traces, compare runs with one change at a time and enforce per-scene budgets. Establish an identical-run noise floor.
- **P1.** Inspect draws, GPU resources and visibility decisions. Let **Analyze Scene** rank measured changes alongside their image impact. Keep estimates and untested suggestions clearly labelled.
- **P2.** Add replay for reproducible scenes, shader and asset inspection and a revision dashboard. Ship these independently as they pass their checks.

Use the [optimisation trials](plan-0.9.0-performance.md#optimisation-trials) to prioritise animation, texture residency, resource reuse, shadow scheduling, loading and batching. Require measured benefit before changing defaults.

## M0 and M1. Shared measurements and view state

1. Extend [flight-check](../../examples/flight-check/) and [views-check](../../examples/views-check/). Save camera poses, frame times, seeds, jitter, active rectangles, materials, lights, exposure and cuts. Capture colour, object IDs and depth before temporal processing, plus final colour. Keep captures out of timed runs.
2. Record current and previous raster rectangles, output rectangles, transforms, jitter and history age per view. Test odd sizes, non-zero origins, orthographic cameras, mirrored views and independent portal cuts. Keep the camera unjittered for LOD and picking. Expand frustum bounds to cover the jitter envelope and project occlusion bounds with the actual depth pass matrix.
3. Give colour history and visibility history separate validity flags. Invalidate on a cut, incompatible resize, camera replacement, lost continuity or recycled view. A moving or newly spawned object needs valid previous transforms or zero history weight. A stale visibility result may only change draw priority.
4. Add an opt-in inspector for rejection reasons, projected bounds, Hi-Z mip levels, velocities, reactive weights and rejected history. Report tested and retained instances, triangles submitted, indirect buckets, overflows, scale, estimated bytes and pass times per view. Collect GPU counters asynchronously.

**Depth is the critical boundary.** The [current reverse-Z MSAA resolve](../../shaders/post-depth.wgsl.ts) takes the nearest sample with `max`. Keep that for reconstruction. Conservative occlusion needs the farthest sample with `min`, including uncovered samples at zero, then `min` across each mip footprint. Start from the multisampled attachment while it is available. If retaining that attachment costs too much, measure a separate occluder pass or disable Hi-Z on that configuration. Test a one-sample hole and odd last rows and columns.

## U1 and U2. Zorza temporal upscaling

Write original WGSL compute passes from a prose specification and [AMD's FSR 2 documentation](https://gpuopen.com/manuals/fidelityfx_sdk/techniques/super-resolution-temporal/). Keep reference reading separate from implementation. Use `pmndrs/upscaler` at `f6e52098edffb66e16298a30c53b4da37b4b7d7f` as a benchmark. The implementation uses no reference source or SDK. Frame generation is outside this scope.

### Inputs shared with the renderer

- Keep reverse-Z and the infinite far plane for perspective. Handle clear depth, orthographic projection and absent motion explicitly. Store unjittered motion in `rg16float`. Propagate the [invalid X velocity](../../src/render/taa-math.ts) of 10,000 as disocclusion.
- Use Halton (2, 3) with `ceil(8 × (output width / raster width)²)` phases. Check 8, 18 and 32 phases at 1×, 1.5× and 2× enlargement. Below native scale, test a material sampling bias of `log2(raster width / output width) − 1` in the dedicated variant. Measure detail and shimmer together.
- Produce dilated depth, motion and a disocclusion mask before accumulation. Share these inputs with spatial denoisers in the interactive preview. Use one temporal resolve. Keep offline progressive accumulation separate from the preview history.

### U1. Fixed resolution first

1. Start with a single-sample main camera on WebGPU. Test 50%, ⅔, 75% and 100% per axis at fixed output size. The existing [prepared-view resolve](temporal-0.7.2.md#rendering-and-lifetime) already reconstructs texture views with Catmull-Rom. In the benchmark, feed the old and new filters the same raster sequence at each sample count. Label this adapted control separately from stock 0.7.2, which restricts [canvas views](../../src/render/view-plan.ts) to a temporal scale of 1.
2. Reuse [TAA motion and jitter](../../src/render/taa-frame.ts). Supply scene-linear colour, reverse-Z depth and motion in input pixels, current minus previous, Y down. Remove jitter exactly once. Reproject into the previous output rectangle using both frames' scales. Verify the sign and magnitude with a known one-pixel translation.
3. Dilate depth and motion from the nearest surface at silhouettes. Track stable thin features and release their history on a visibility or shading change. Reject out-of-view and disoccluded history. Test motion towards the camera against previous object depth. Clamp reprojected colour to the local range and reduce confidence when motion or luminance disagrees. Keep a spatial first frame and preserve alpha.
4. Reconstruct once into output-resolution history. Run depth-dependent scene hooks before reconstruction. Map depth explicitly for DoF, then check bloom, exposure and output. Apply sharpening once outside history. Composite UI and text at output resolution. Keep 4× MSAA for existing non-temporal views where the tier enables it.

### U2. Moving content and scale changes

- Start with a render-size `r8unorm` reactive mask for particles, glass, water, animated UVs, emissive changes and portal content without matching motion. Compare material hints with the difference from opaque colour. Measure mask storage and any extra copy. Test foliage, skinning, morphs, moving shadows and LOD transitions for trails and shimmer.
- Keep independent histories for the main camera, canvas rectangles and texture targets. Extend the new mode without changing the existing meaning of `temporalScale`. A portal cut must invalidate the portal and suppress stale samples on its receiving surface while preserving unrelated history.
- Exercise the [dynamic resolution controller](../../src/render/post-dynres.ts) with 100% → 75% → 50% → ⅔ → 100%. Keep compatible output history across scale changes. Invalidate incompatible data and never sample outside either active rectangle. Measure the fixed output-resolution cost separately from raster work before adjusting the controller.
- Probe supported formats and memory limits at preparation. Fall back to the existing TAA or spatial path if the budget or required inputs are unavailable. Report active mode and reason. Verify unchanged WebGL 2 behaviour.
- Budget storage per live view. The 0.7.2 histories, velocity and previous depth already cost 24 bytes per allocated pixel. Record the peak at 1080p and 4K with two views, including masks, scratch textures and retained MSAA depth. Verify release after repeated resize, profile changes and list replacement.

## R1 and R2. Path tracing, baking and GPU probes

### R1. One ray query implementation on the GPU

1. Make a WGSL compute traversal read the [existing GI records](../../src/gi/trace/layout.ts) directly. Preserve the two-level hierarchy, 32-byte nodes and 48-byte triangles. Reuse bottom trees for instances. Refresh the top tree when instances change. Keep geometry outside the camera frustum available to secondary rays.
2. Match [TypeScript traversal](../../src/gi/trace/traverse.ts) for closest-hit and any-hit queries, including origin rules, mirrored winding and the farther-first ordering for top-level shadow traversal. Test tiny direction components, grazing rays, overlapping instances, non-uniform scale and stack bounds.
3. Compare one million seeded rays against TypeScript. Target at least 99.9% agreement on closest instance and triangle, including misses. Report hits and misses separately, compare distances and explain every mismatch class. Require exact agreement on deterministic shadow and leak fixtures.

### R2. Three uses of the same tracer

| Output | Implementation | Evidence |
| --- | --- | --- |
| Progressive camera image | Start with diffuse surfaces, direct lighting, shadow rays, sky and emission. Add indirect bounces and Russian roulette. Accumulate at a fixed pose. Reset on camera, light, material or geometry changes. | Compare fixed seeds and increasing sample counts with a high-sample reference. Measure raw and denoised errors separately. A reset must match a fresh first sample. |
| GPU lightmaps | Compare with the [0.8.0 offline bake](plan-0.8.0.md#22-interior-lighting-materials-and-visibility). Use authored UV2 charts and pack atlas layers. Rasterize positions and normals, correct embedded texels, run the same integrator, dilate, blend seams and filter with surface guides. Bake probes for moving receivers. | Match the converged diffuse camera solution. Target a maximum seam step below 1/255 after tone mapping. Load the result on both backends. Automatic UV unwrapping is deferred. |
| Live GI probes | Run the existing probe queries in compute. Give changing probes more rays within a fixed budget. Preserve the CPU and application-owned worker routes. | Compare probe fields, edge leaks and convergence with [GI fixtures](../../bench/gi/README.md). Target 10× worker ray throughput at equal work. Report transfers and end-to-end update time too. |

Use the full mesh as the accuracy control. Evaluate a fixed-error [cluster proxy](../../bench/cluster-lod/proxy/README.md#for-the-090-path-tracer-not-built) or a caller override separately. Tighten the proxy as sample noise falls. Preserve material sidedness, UVs and scale-adjusted surface error. Reject a proxy whose bias exceeds measured sampling noise.

## C1. Cluster LOD runtime and streaming

- The [runtime and streaming work](plan-0.8.0.md#21-cluster-lod-and-diffuse-gi) moved to 0.8.0. Use the [benchmark](../../bench/cluster-lod/README.md) as a control when integrating the new temporal and visibility passes. Retain the proven cumulative error bound until a tighter source-relative bound passes the same tests.
- Keep static and moving buckets separate. Derive camera motion from depth. Keep moving cluster lists and indirect arguments alive for the velocity pass with previous transforms. Verify a level switch during a pan at 50% scale. Test WebGL 2 fixed cuts against the same projected error.
- Retest coarse-to-fine streaming with 128 KiB pages and resident roots. Add a resident group table: the [0.8.x stream](../../src/cluster-lod/stream.ts) switches whole levels. Switch a whole group only after all replacements are ready. Simulate late and missing pages. Track bytes resident, upload spikes, fallback frames and peak frame time as pages arrive.
- Repeat the 100 million source triangle test and the large terrain with the camera inside its bounds. At matched error, retain the half-full-mesh GPU budget on the first test and beat per-instance fixed cuts before automatic selection. Require full-detail equivalence at zero error. Measure with occlusion off first.

## V1 and V2. Proposed visibility work

### V1. Reduce CPU work on both backends

- Compare a flat scan with a BVH over [static chunks](../../src/render/static-world.ts) on WebGPU and spatial groups of stationary instances on WebGL 2. WebGL 2 currently stores statics in the dynamic set. Preserve masks, near-first opaque order, blend order and batching. Refit dirty bounds after edits. Keep the [dynamic loop](../../src/render/dynamic-draws.ts) as the control for moving instances.
- Include displacement, stretch, morphs, skinning, mirrored transforms and non-uniform scale in conservative bounds. Keep uncertain items visible. Verify every hierarchy result against the flat tests after insert, move, remove and handle reuse.
- Offer optional size and distance cutoffs with separate enter and exit thresholds. Use [output pixels](../../src/scene/lod.ts) so dynamic resolution cannot make vegetation pop. Benchmark fade separately. Disable all intentional detail loss during visibility correctness tests.
- Build separate candidate lists for each camera and shadow view. A hidden object may cast a visible shadow, appear through a portal or contribute to GI. Keep camera rejection local to that view.

### V2. WebGPU occlusion and submission

1. Start with indexed opaque instances grouped by compatible pipeline, material and geometry. Compact into bounded indirect draws with Hi-Z disabled. Compare with today's instancing and static bundles. Reserve a same-frame fallback for overflow and unsupported draws. Never wait for a mapped result or silently drop a draw.
2. Use [two-phase culling](https://docs.rs/bevy/latest/bevy/render/occlusion_culling/struct.OcclusionCulling.html). Draw likely visible opaque occluders at their current poses into early depth. Build the current pyramid. Test remaining candidates, emit survivors and shade the visible sets once. On the first frame or a cut, start conservatively. Time both phases, depth storage, pyramid, compaction and submission together.
3. Project a conservative screen rectangle and test every overlapping cell of the chosen mip. Reject only if the object's nearest possible depth lies strictly behind the farthest occluder across the entire footprint, with a bias towards visibility. Keep near-plane crossings, camera-inside bounds and invalid projections visible.
4. Start with solid opaque occluders. Exclude glass, blend, cutouts and uncertain vertex hooks from depth production. Admit more materials only after proving matching deformation and sample coverage. Keep the ordinary path for transparent sorting and unsupported backends.
5. Test a moving door, a disappearing wall, a rapid turn, a teleport, a portal cut and a resize. Compare pre-resolve coverage, IDs and depth against the same jittered frame without occlusion. Inject stale depth and buffer overflow to confirm the tests catch holes. Never use accumulated colour to certify visibility.

## V3. Conditional work for large scenes

| Experiment | First comparison | Condition for promotion |
| --- | --- | --- |
| Cone culling | Add normal cones for eligible one-sided rigid clusters. | Beat indexed clusters with cone tests off. Verify mirrored and double-sided exceptions. |
| HLOD | Compare district proxies with individual resident coarse cuts. | Reduce whole-frame cost and resident bytes while preserving the agreed silhouette error. |
| Shadow LOD | Select by projected shadow texels per light and cascade. Retain the current caster cache as control. | Save whole-frame time while preserving contact shadows and off-camera casters. |
| Rooms, portals and terrain | Compare room connectivity with the general hierarchy indoors and horizon rejection on ridges. | Require a repeatable gain over V1 or V2 on the intended scene. Test opening doors and moving occluders. |

Version 0.8.0 ships [CPU occlusion](../../src/cluster-lod/visibility.ts) for cluster instances and authored quads. Keep general software occlusion and precomputed visibility sets as follow-ups if WebGL 2 measurements justify them. Treat ambient occlusion, contact shading and audio obstruction as separate features.

## M2. Release checks

Use original, seeded fixtures. Run the same track with visibility and reconstruction independently off and on. At each scale compare against the same input resolution, then compare the combined frame with native output. Disable dynamic resolution until the fixed-scale runs finish.

| Proposed track | Failure to expose |
| --- | --- |
| `city100k` and `interior` | Hidden streets, a moving door, newly revealed geometry and stale history on a fast turn |
| `openfield` | Hierarchy, depth and indirect overhead with almost nothing hidden |
| `forest1m` and `mountains` | Alpha-tested leaves, tiny objects, repeated LOD changes, terrain bounds and streaming gaps |
| [Flight](../../examples/flight-check/) and [Confluence](../../examples/confluence-check/) | Portal rails, HDR edges, water, weather, independent histories and camera cuts |

### Proposed acceptance criteria

- **Developer tools.** Meet the [tooling checks](plan-0.9.0-performance.md#release-checks). Publish disabled and active overhead separately. Collect reference timings without overlays or frame captures. Verify that CI distinguishes a regression from an incomplete run.

- **Upscaler comparison.** On the same adapter and input sequences, match or beat the pinned reference on image error against an accumulated native image, GPU time and texture memory. Include 1080p output at 2× and 4K at 1.5×. Convert depth and motion conventions in the benchmark adapter. Record conversion cost separately. Keep the existing fallback if the memory budget is exceeded.

- **Visibility correctness.** Zero missing visible samples against the control with occlusion disabled on deterministic opaque tracks. Check the first exposed frame at 1× and 4× MSAA. Compare shadows separately. No automatic mode on a configuration that fails.
- **Visibility cost.** For automatic Hi-Z on WebGPU, target at least 30% lower median whole-frame GPU time on both occluded tracks and at most 3% overhead on the open track against the faster applicable flat or hierarchical control. Keep the same LOD, materials, scale and sample count. Report CPU cost and p95 alongside the median.
- **Reconstruction quality.** Freeze a supersampled reference per pose. Compare display-space absolute error on moving edges, rail contrast, static temporal variance and disocclusion trails. At 50% and 75%, target at least 10% lower mean moving-edge error than the matched 0.7.2 temporal control without worsening variance or contrast beyond repeat noise. Keep the existing bright-edge, alpha, cut and portal checks. Report every track separately.
- **Reconstruction cost.** At ⅔ scale target at least 15% lower median whole-frame GPU time than native TAA on two shading-bound tracks at the same sample count. Include motion, masks, resolve, post and copies. Report first-frame cost and time to recover after a cut. Do not count a lower sample count as an upscaler gain.
- **Measurement quality.** Repeat paired runs in alternating order at least five times. Establish noise with identical control runs. Mark inconclusive differences for rerun. Record the revision, browser, adapter, backend and resolution. Include Apple Metal and a discrete GPU. The development host has no Apple Metal, so that part [stays open](status-0.9.0.md#cannot-be-checked-on-this-host). Where GPU timestamps are unavailable, report CPU and frame intervals separately.
- **Compatibility.** No new rendering pass or persistent GPU allocation with both features off. No new steady-state heap growth, synchronous GPU readback, late shader compilation or GPU errors. Run the [package and source checks](setup-and-testing.md), existing temporal and view tests, and [quality suite](benchmarks-and-quality.md). Publish a verification record with measured values, unsupported cases, startup bytes and API examples before enabling defaults.
