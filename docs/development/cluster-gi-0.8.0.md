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
