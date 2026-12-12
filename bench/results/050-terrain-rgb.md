# Terrain RGB on the release Mac

The archived C7 verification used a procedural grass and dry-soil fixture at two distances, the same generated HDR panorama, Three.js 0.187.0 WebGL and Zorza on Chrome 158.0.8127.36. Both fog-space modes have six stage reports and 18 images at 960×540. Each stage contains four display probes. The first four also contain linear RGB samples from before tone mapping. [Fixture and rerun](../quality/README.md#terrain-comparison-for-050)

The table gives the largest mean absolute channel error among the four probes. Display values use the 0–255 RGB scale. For the common lighting and normal stages, both fog-space runs produced the same measurements.

| Stage | Linear RGB | Display RGB with HDR fog | Display RGB with sRGB fog |
| --- | ---: | ---: | ---: |
| HDR lighting | 0.000443 | 0.416 | 0.416 |
| Hemisphere | 0.000435 | 0.371 | 0.371 |
| Shared normal map | 0.000435 | 0.370 | 0.370 |
| Height and baked normal | 0.000429 | 0.365 | 0.365 |
| Partial fog | — | 68.862 | 0.273 |
| Full fog | — | 0 | 0 |

All full-fog probes reached exactly RGB `(205, 230, 245)` in both engines. In the partial-fog frame the covered-pixel mean was 42.057 with HDR fog and 0.226 with sRGB fog. These values record the two fog-space comparisons against the Three WebGL reference.

The original reports and the 36 image checksums are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/raw/050-terrain-rgb/`.
