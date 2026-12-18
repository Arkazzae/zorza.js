# Cluster LOD, GI and interior rendering in 0.8.0

This record covers [sections 21 and 22](plan-0.8.0.md#21-cluster-lod-and-diffuse-gi). All runs use h3. The release coordinator compared 51 reference models on the combined tree `d580677c` (identical to `5bf57870`). With Cluster LOD and GI disabled, all 102 RGB hashes matched `80e1a526` and `eb9711ad`. This checks the existing rendering path. It does not establish equivalence to 0.7.2 or to external renderers. See the [release record](status-0.8.0.md) for the calibration and older comparisons.

## GI

The [directional sky test](../../test/gi/sky.test.ts) checks all six axes against the cosine integral. For an isolated sky lobe the matching response is 1/2, the opposite response is zero and each transverse response is 1/8. The absolute tolerance per channel is 0.001.

The [lightmap checks](../../test/gi/lightmaps.test.ts) include five bounces at 768 paths per covered texel. Under a constant sky the stored half floats match the analytic result across both UV triangles, their seam and padding. A black cover removes all incoming sky. Moving it behind the receiver restores the original values even with a direct sun enabled. For the red return the sum over 16 covered texels differs by less than 2% from the same solve at 1,536 paths. This last control checks convergence under increased sampling.

At `2d321817` the 702-probe room passed all 30 fresh and incremental comparisons with the pre-tracer reference. In 27 quiet pairs, the first sweep took 0.9923 times the reference wall time and warm sweeps took 0.9878 times. The control's 90th percentile absolute differences were 4.09% and 5.22%. Both changes lie inside the noise margin.

At `0dc5d210`, run `node bench/cluster-lod/proxy/production.ts`. The public builder and GI scene converter prepared the same quantized buffer for a full cut and a proxy. The [paired test](../../bench/cluster-lod/proxy/gate.ts) compares both with three rotations of the sampling directions. It checks all probes, nearby probes and each nearby probe individually. All 16 cases passed. The largest aggregate error was 0.189 times the sampling error rounded up, and the worst paired ratio was 0.409 rounded up.

| Mesh | Full triangles | 64 rays | 256 rays | Placements tested |
| --- | ---: | ---: | ---: | ---: |
| Sphere | 81,920 | 2,556 | 17,076 | 3 |
| Torus | 100,000 | 3,914 | 21,348 | 4 |
| Tube | 100,352 | 1,565 | 6,266 | 1 |

## Rendering

At `54706f6f` the CPU compared 110 camera positions against exhaustive selection. The [cluster and lighting checks](../../examples/cluster-gi-check/main.ts) passed 13/13 on each backend, including the zero-error image, static and dynamic refinement, an opened door, reflected markers, wet tiles and a live overlay. The [water checks](../../examples/water-check/main.ts) passed 53/53 on each backend, including the first frame after leaving the water.

At `aff579be`, `npm run typecheck`, the benchmark type check, architecture, 446 targeted tests, 122 documentation and index tests and 57 installed-package checks passed. The 300-frame GPU pass completed all 23 combinations. Both backends covered the room, combined scene, GI worker, receivers, moving and crossing lights, water, local scattering and volume shadows. The limited-receiver case ran on WebGL 2 only.

At `5e4d1f93`, 120 tests covered scene edits, streaming and the lightmap baker, including the distinction between absent sky and black sky and the zero-bounce probe case. The expanded GPU page passed 23/23 checks on each backend. It compared each streamed replacement with a fresh scene for ordinary, stretch-capable and negative-scale instances. It also checked shadow reuse after a camera pan and changes from a moving caster and an occluded spot.

At `7d58a140`, the integration check combined `d74523cd` with the coordinator's allocation fix `296ef7e2`. Type checking, architecture, 88 tests including the WebGL frame allocation probe and 122 documentation tests passed. Regeneration of the error index, runtime exports and startup manifest produced an empty diff. Each backend passed 23/23 room checks at 300 frames.

## Streaming and visibility

The [streaming tests](../../test/cluster-lod/runtime.test.ts) exercise a tight byte budget, one frame of fallback, a late read, cancellation, a corrupt page, a missing page and a return to the resident root. A failed request reports zero upload bytes. An incomplete hierarchy cannot stand in for full tracing geometry.

The GPU fixture at `5e4d1f93` packed 119 pages of up to 4096 bytes each. A full replacement exposed 323,496 geometry bytes. The edit reported 323,496 uploaded bytes on both backends. At the original camera height, the root and loaded hierarchy each submitted 512 triangles across two placements. At the closer view the hierarchy submitted 8,192. An opaque door reduced submitted triangles from 258 to 2 with zero changed pixels. The green channel at the baked receiver read 223 with the returning light and 97 with the blocker or the spot turned away.

Pages load from memory in this check. Publication switches complete levels and the final level supplies the full hierarchy. The byte limit covers the root, active cut and pending payload. It excludes the caller's page cache, renderer staging and GPU storage. The dense timing sequence starts after all bytes have arrived. Neither run measures network latency, worst-frame upload stalls or continuous per-group disk streaming. The occlusion test uses authored opaque quads on the CPU.

### Loading during a frame

A separate [streaming retry](../../examples/cluster-gi-check/README.md#measure-a-streaming-retry) at `d584846b` uses the same relief with zero pixel error on the full hierarchy. One static and one movable instance draw either 512 or 16,384 triangles together. The test rejected intermediate counts and a return to the root after the first full draw. It measured intervals between animation callbacks without reading back the canvas.

The functional check at 640 × 360 passed on WebGPU and WebGL 2. The second of three pages failed on the first attempt. Only the 5,016-byte root remained. The retry served one page per animation frame and delayed the second by two frames. The page size was 128 KiB. Eight stream samples used the root, including the baseline before the request.

The full level took 326,112 bytes including the hierarchy. The peak root plus payload equalled the 331,128-byte stream budget. The scene edit reported 323,496 geometry bytes uploaded.

At `c05a1d44` the regular scene passed 23/23 checks on each backend at 300 frames. The 109 documentation and timing tests passed. Type checking passed at `d584846b`.

At `715fefe0`, the test checks the triangle count from the exact frame that publishes the edit. The separate `images=1` run compares each frame against the corresponding reference for both placements. It uses lighting to distinguish the two levels and omits timings.

The original functional run supplies counts only. The interval includes browser scheduling, page delivery, checksums and the edit. The renderer CPU sample covers frame submission. Neither is a GPU transfer timer. The source pages were in memory. This test places no upper bound on stalls with other meshes or a network reader.

## Dense geometry

The [production runner](../../bench/cluster-lod/gpu/production.ts) uses the engine's packed mesh and ordinary render path. Run `node bench/cluster-lod/gpu/prepare-production.ts .shots/production`. For each combination use `node tools/shot.ts --root .shots/production --page bench/cluster-lod/gpu/production.html --size 1920x1080 --frames 2 --timeout 68 --url-params 'backend=webgpu&fixture=field&mode=cluster&frames=120'`. Vary size, backend, fixture and mode as in the [raw results](../../bench/results/080-cluster-lod.csv).

**WebGPU timing limitation.** The two runs below used the frame when a timestamp became available. This can admit warm-up results and miss the last submitted frames. Treat their WebGPU GPU and main-pass times as preliminary. The CPU, geometry, memory and WebGL 2 query results do not depend on WebGPU readback. The [corrected runner](../../bench/cluster-lod/gpu/frame-window.ts) uses each query's originating frame, ignores repeats and foreign views, drains pending results and rejects a partial window.

The exclusive h3 runs took 112 seconds at `4ecc2372` and 111 seconds at `54706f6f`. Other projects used an average of 0.2 and 0.1 processor threads respectively.

The host used a Ryzen 9 9900X, Radeon AI Pro R9700, Chrome 158.0.8127.107 on Xvfb and Node 26.13.0. Each measurement follows 24 warm-up frames. GPU time covers the frame as measured by WebGPU timestamps or WebGL 2 elapsed queries. The CSV separates WebGPU main-pass time, CPU submission, frame intervals, draw counts, submitted triangles, buffers, targets and textures. Times are milliseconds. Memory is in bytes.

The field contains 100 instances of a million-triangle mesh. The terrain contains 999,698 source triangles with the camera inside the bounds. All runs disable occlusion. The fixed control chooses whole-mesh levels at the same projected error. The table shows `54706f6f`. Time columns give the median and 95th percentile. Counts are medians.

| Fixture | View | Backend | Full GPU | Fixed GPU | Cluster GPU | Cluster CPU | Triangles | Draws |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| field | 1920x1080 | webgpu | 9.529 / 9.600 | 0.578 / 0.594 | 0.411 / 0.420 | 0.600 / 1.100 | 1,595,820 | 1,271 |
| field | 1920x1080 | webgl2 | 89.938 / 90.659 | 1.220 / 1.259 | 1.149 / 1.398 | 0.600 / 0.900 | 1,595,820 | 1,271 |
| terrain | 1920x1080 | webgpu | 0.265 / 0.286 | 0.266 / 0.287 | 0.198 / 0.216 | 0.200 / 0.400 | 354,576 | 192 |
| terrain | 1920x1080 | webgl2 | 0.988 / 0.991 | 0.988 / 0.991 | 0.500 / 0.537 | 0.200 / 0.400 | 354,576 | 192 |
| field | 2560x1664 | webgpu | 10.761 / 11.010 | 1.019 / 1.035 | 0.684 / 0.695 | 0.800 / 1.200 | 2,163,040 | 1,765 |
| field | 2560x1664 | webgl2 | 87.448 / 88.040 | 2.300 / 2.386 | 1.763 / 2.191 | 0.800 / 1.100 | 2,163,040 | 1,765 |
| terrain | 2560x1664 | webgpu | 0.417 / 0.444 | 0.419 / 0.444 | 0.364 / 0.387 | 0.400 / 0.500 | 426,192 | 184 |
| terrain | 2560x1664 | webgl2 | 1.169 / 1.195 | 1.160 / 1.174 | 0.752 / 0.767 | 0.300 / 0.400 | 426,192 | 184 |

The camera path and median triangle and draw counts remained unchanged after replacing the exhaustive group loop with traversal from the roots. In the 1080p field the CPU median dropped from 6.5 to 0.6 ms on WebGPU and from 4.9 to 0.6 ms on WebGL 2. At 2560 × 1664 both backends reached 0.8 ms. The WebGL 2 field stayed below half the full-mesh GPU time.

The fixed control spent fewer CPU milliseconds in the renderer. Its JavaScript level choice ran outside that interval.

The WebGL 2 GPU medians were lower for clustered geometry than for the fixed cuts in these four comparisons. A new complete WebGPU sequence is needed to qualify its timing. This is a single sequence on one adapter. Ordinary meshes keep their existing rendering path. For example, the 1080p field used 1,271 cluster draws and only six fixed draws. Measure both before enabling cluster detail for a new workload.

## Interior controls

The [room test](../../examples/cluster-gi-check/README.md) at `60b10163` records 24 warmed frames per control. The [full results](../../bench/results/080-interior.csv) show memory, image differences and CPU and GPU timings. Each row labelled with a feature removes it from the combined view.

The water row replaces contact shading with water. Compare its timing with the `contacts` row, where the view is dry and contacts are off. RGB differences for water are omitted because this run used a dry image with contacts enabled. The corrected comparison stores a separate dry image with contacts disabled.

An image difference here establishes that a switch is visible. The correctness tests above use separate references.

| View | Backend | Combined CPU (ms) | Combined GPU (ms) | Target bytes | Buffer bytes | Texture bytes |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| 1920x1080 | webgl2 | 0.200 / 0.300 | 1.127 / 1.131 | 150,347,776 | 660,684 | 208,972 |
| 1920x1080 | webgpu | 0.300 / 0.300 | 1.074 / 1.078 | 101,629,953 | 847,092 | 221,274 |
| 2560x1664 | webgl2 | 0.200 / 0.400 | 2.528 / 2.539 | 307,757,056 | 660,684 | 208,972 |
| 2560x1664 | webgpu | 0.300 / 0.500 | 2.140 / 2.143 | 206,569,473 | 847,092 | 221,274 |

The room measurement took 39 seconds under the exclusive lock on h3. Other projects used an average of 0.1 processor threads. Each of the 44 controls delivered 24 timed samples with no GPU errors or late compiles. The columns give median and 95th-percentile whole-frame time. The combined view includes a fixed sun map, a spotlight, a traced grid, tiled material, a local reflection, contacts and scattering.

| View | Backend | Dry without contacts (ms) | Water without contacts (ms) |
| --- | --- | ---: | ---: |
| 1920x1080 | webgpu | 0.904 | 1.098 |
| 1920x1080 | webgl2 | 0.961 | 1.134 |
| 2560x1664 | webgpu | 1.803 | 2.181 |
| 2560x1664 | webgl2 | 2.196 | 2.534 |

These are medians. The profile measures the whole rendered view. A feature switch can also change the number of passes. Separate costs for a second planar camera, the offline lightmap solver and a moving probe update are outside this timed sequence. The camera and the room have their own tests. The measurements do not certify every effect against an external renderer.

## Measurement corrections

At `7187ab7c` the engine and benchmark type checks and the [two frame-window regressions](../../test/bench/cluster-frame-window.test.ts) passed on h3. A short functional check at 640 × 360 received all 12 measured field frames on each API. WebGPU started at submitted frame 25 after 24 warm-up draws. This run validates the collector. It does not replace the two full-size timing sequences.

The corrected room profile compared water with a dry picture without contacts. At 640 × 360 it changed 98,360 pixels on WebGPU and 98,412 on WebGL 2 with RGB RMS differences of 36.47 and 36.52 bytes. Both APIs passed 11/11 image checks. The shared run yielded 23 of 24 WebGPU timer values for the combined view. Its timings are excluded from the performance tables.
