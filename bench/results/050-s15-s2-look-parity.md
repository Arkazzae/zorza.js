# Ambient and animation blend look parity

Chrome 158 on the Apple M5 Mac captured frames 60, 180 and 420 at 1920×1080. Each row gives the highest mean and tile error across the candidate's comparisons with three.js and Babylon.js and the comparison between the references. The limits are 6.17 and 18.46. [Render look parity](../render.md#look-parity)

| Scene | Candidate | Frames agreed | Highest mean | Worst tile |
|---|---|---:|---:|---:|
| `ambient` | Zorza | 3/3 | 3.30 | 12.82 |
| `ambient` | PlayCanvas WebGPU | 3/3 | 3.83 | 13.47 |
| `ambient:hemi=0` | Zorza | 3/3 | 4.11 | 12.82 |
| `ambient:hemi=0` | PlayCanvas WebGPU | 3/3 | 5.12 | 17.93 |
| `ambient:ibl=0` | Zorza | 3/3 | 3.41 | 11.74 |
| `ambient:ibl=0` | PlayCanvas WebGPU | 3/3 | 3.37 | 9.24 |
| `animblend` | Zorza | 3/3 | 1.50 | 4.44 |
| `animblend` | PlayCanvas WebGPU | 3/3 | 2.55 | 4.22 |

The ambient scene uses the same hemisphere and HDR inputs in each engine and varies those two sources independently. The earlier hemisphere-only control included punctual lights and exceeded the tile limit at frame 180. Removing punctual lights isolates the two tested inputs in all three scene variants.

The animation scene evaluates the same sampled clips and blend graph for all adapters during scene update. Engine time includes each backend's own joint-palette processing and rendering. Mesh, rig, camera and local rotations in `skinned200` stayed byte-identical across frames 0, 60, 180 and 420. The clean timing run remains open.

## Additional macOS backends

A revision that is no longer in this branch's history captured frames 60, 180 and 420 at 1920×1080 with the same Three WebGPU and Babylon WebGPU reference images for all four candidates. The RGB limits were 6.17 mean and 18.46 local. The table shows the largest error across the two candidate comparisons and the reference comparison.

| Scene | Candidate | Frames agreed | Highest mean | Worst tile |
| --- | --- | ---: | ---: | ---: |
| `ambient` | Three WebGL | 3/3 | 3.38 | 12.59 |
| `ambient` | Babylon WebGL | 3/3 | 3.41 | 12.59 |
| `ambient` | PlayCanvas WebGL | 3/3 | 3.95 | 13.55 |
| `ambient` | Babylon WebGPU FAST | 3/3 | 3.30 | 12.59 |
| `ambient:hemi=0` | Three WebGL | 3/3 | 4.18 | 12.59 |
| `ambient:hemi=0` | Babylon WebGL | 3/3 | 4.19 | 12.59 |
| `ambient:hemi=0` | PlayCanvas WebGL | 3/3 | 5.18 | 17.95 |
| `ambient:hemi=0` | Babylon WebGPU FAST | 3/3 | 4.11 | 12.59 |
| `ambient:ibl=0` | Three WebGL | 3/3 | 3.42 | 8.94 |
| `ambient:ibl=0` | Babylon WebGL | 3/3 | 3.47 | 8.93 |
| `ambient:ibl=0` | PlayCanvas WebGL | 3/3 | 3.37 | 9.25 |
| `ambient:ibl=0` | Babylon WebGPU FAST | 3/3 | 3.37 | 8.93 |
| `animblend` | Three WebGL | 3/3 | 1.56 | 4.22 |
| `animblend` | Babylon WebGL | 3/3 | 1.65 | 4.57 |
| `animblend` | PlayCanvas WebGL | 3/3 | 2.79 | 4.71 |
| `animblend` | Babylon WebGPU FAST | 3/3 | 1.50 | 4.22 |

48 of 48 frame comparisons agreed.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/raw/050-s15-s2-extra/`.
