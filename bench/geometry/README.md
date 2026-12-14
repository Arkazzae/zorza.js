# Geometry comparisons

Run from the repository root with the pinned three.js r187 vendor.

```sh
sh bench/fetch-vendors.sh
node --test test/asset/extrude-default.test.ts test/asset/extrude-bevel.test.ts test/asset/extrude-three.test.ts test/asset/shape.test.ts
node bench/geometry/three-extrude.ts
```

The version 0.7.1 fixture checks the bytes of the default extrusion, including signed zeros. The three.js comparison checks triangle counts per material, bounds, surface area and enclosed volume. The builders may triangulate caps differently and use different vertex, normal and UV layouts.

| Fixture with a hole | Triangles in both | Bounds difference | Absolute area difference | Absolute volume difference |
| --- | ---: | ---: | ---: | ---: |
| Straight, three steps | 72 | 0 | 0 | 0 |
| Straight with three bevel segments on each end | 180 | 0 | 2.8 × 10⁻¹⁴ | 2.1 × 10⁻¹⁴ |
| Swept along a cubic curve, 24 steps | 450 | 0 | 1.4 × 10⁻¹³ | 4.1 × 10⁻⁶ |

The benchmark times nine interleaved batches of 50 builds per library after warmup. It starts with prepared outlines and curves, and includes triangulation and geometry allocation. The output includes hardware load alongside the two medians. On a shared Apple M5 at load 48–49, the three fixtures took 0.013, 0.071 and 0.672 ms per Zorza build and 0.049, 0.444 and 1.981 ms per three.js build. These figures describe construction of these fixtures. [Benchmark source](three-extrude.ts)
