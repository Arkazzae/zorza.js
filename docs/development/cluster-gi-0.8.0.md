# Cluster LOD, GI and interior rendering in 0.8.0

This record covers [sections 21 and 22](plan-0.8.0.md#21-cluster-lod-and-diffuse-gi). All runs use h3. The release coordinator checks the 51 reference models on the combined candidate.

## GI

At `2d321817` the 702-probe room passed all 30 fresh and incremental comparisons with the pre-tracer reference. In 27 quiet pairs, the first sweep took 0.9923 times the reference wall time and warm sweeps took 0.9878 times. The control's 90th percentile absolute differences were 4.09% and 5.22%. Both changes lie inside the noise margin.

At `0dc5d210`, run `node bench/cluster-lod/proxy/production.ts`. The public builder and GI scene converter prepared the same quantized buffer for a full cut and a proxy. The [paired test](../../bench/cluster-lod/proxy/gate.ts) compares both with three rotations of the sampling directions. It checks all probes, nearby probes and each nearby probe individually. All 16 cases passed. The largest aggregate error was 0.189 times the sampling error rounded up, and the worst paired ratio was 0.409 rounded up.

| Mesh | Full triangles | 64 rays | 256 rays | Placements tested |
| --- | ---: | ---: | ---: | ---: |
| Sphere | 81,920 | 2,556 | 17,076 | 3 |
| Torus | 100,000 | 3,914 | 21,348 | 4 |
| Tube | 100,352 | 1,565 | 6,266 | 1 |

## Rendering

At `54706f6f` the CPU compared 110 camera positions against exhaustive selection. The [cluster and lighting checks](../../examples/cluster-gi-check/main.ts) passed 13/13 on each backend, including the zero-error image, static and dynamic refinement, an opened door, reflected markers, wet tiles and a live overlay. The [water checks](../../examples/water-check/main.ts) passed 53/53 on each backend, including the first frame after leaving the water.

## Dense geometry

The [production runner](../../bench/cluster-lod/gpu/production.ts) uses the engine's packed mesh and ordinary render path. Run `node bench/cluster-lod/gpu/prepare-production.ts .shots/production`. For each combination use `node tools/shot.ts --root .shots/production --page bench/cluster-lod/gpu/production.html --size 1920x1080 --frames 2 --timeout 68 --url-params 'backend=webgpu&fixture=field&mode=cluster&frames=120'`. Vary size, backend, fixture and mode as in the [raw results](../../bench/results/080-cluster-lod.csv).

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

The camera path and median triangle and draw counts remained unchanged after replacing the exhaustive group loop with traversal from the roots. In the 1080p field the CPU median dropped from 6.5 to 0.6 ms on WebGPU and from 4.9 to 0.6 ms on WebGL 2. At 2560 × 1664 both backends reached 0.8 ms. The high-detail field stayed below half the full-mesh GPU time.

The fixed control spent fewer CPU milliseconds in the renderer. Its JavaScript level choice ran outside that interval.

Every measured cluster GPU median beat the corresponding fixed cut here. This is a single sequence on one adapter. Ordinary meshes keep their existing rendering path. For example, the 1080p field used 1,271 cluster draws and only six fixed draws. Measure both before enabling cluster detail for a new workload.
