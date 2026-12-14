# Terrain and cluster LOD comparison

This benchmark uses the fixed-border builder, selector, full-cut proof, audit and diagnostic archive from Zorza.js `d1476870` (MIT). Its generated [terrain and material](../../examples/terrain-check/ridge.ts) are original MIT fixtures. No production pack section or renderer option depends on cluster LOD.

For the optional `mode=paged` path, see [GPU selection, page budgets and fallback checks](../../docs/development/cluster-lod-0.7.2.md).

## Reproduce

Run from the repository root with hardware Chrome available. The [standalone example](../../examples/terrain-check/index.html) needs only the first build command. Run the separate benchmark preparation after the build, which prunes its output directory.

```sh
node tools/build.ts --out .shots/cluster-lod-dist
node bench/cluster-lod/prepare.ts .shots/cluster-lod-dist
node_modules/.bin/tsc -p bench/cluster-lod
node --test test/bench/cluster-lod-ridge.test.ts
node bench/cluster-lod/check.ts .shots/cluster-lod-dist
```

The manifest records the input licence, axes, units, height and UV conventions, generator revision, build parameters and SHA-256 digests. The 97 × 97 elevation grid spans 24 m across two UV charts. One colour texture covers the ridge, moss and submerged rock. The preparer feeds a generated GLB to the ordinary packer. It checks every packed record and oriented triangle against the authored geometry after welding and cache reordering. A changed tangent, UV, position box or index order invalidates the hierarchy even when counts agree.

```sh
for backend in webgpu webgl2; do
  for mode in original object cluster shared; do
    for shot in 'flight' 'scene=three' 'frame=29'; do
      out=".shots/cluster-lod-$backend-$mode-$shot"
      node tools/shot.ts --root .shots/cluster-lod-dist --page bench/cluster-lod/index.html \
        --size 1280x720 --frames 2 --url-params "backend=$backend&mode=$mode&$shot&verify=1" \
        --out "$out.png" > "$out.json" || exit 1
    done
  done
  node bench/cluster-lod/compare.ts ".shots/cluster-lod-$backend-original-frame=29.png" \
    ".shots/cluster-lod-$backend-object-frame=29.png" ".shots/cluster-lod-$backend-cluster-frame=29.png" \
    ".shots/cluster-lod-$backend-shared-frame=29.png"
done
```

The page measures 120 animation frames after 24 warm-up frames. It freezes its report before signalling readiness. Use the JSON `stats` block for measurements. A held `frame` is for image checks only. The flight varies the FOV. `second=1` reflects the camera track, `shadow=0` disables shadows, and `error` sets the projected bound in pixels. All LOD modes use the same error policy and archive. The object control selects a uniform tree depth for the whole instance. It is not a separately optimised LOD asset. Both cluster LOD paths prove full-detail equivalence once and use the original draw on full cuts.

The `cluster` path copies packed records per node. The `shared` experiment keeps one set of vertices and groups adjacent selected index spans in breadth-first order. It reserves small geometry rows and redirects those rows through `scene.internal.arena.geometry` inside the benchmark. Those reservations count toward the reported size. The same conservative source bounds apply in every mode. A changed range invalidates the old shadow caster. Stock code has no obligation to support this internal experiment.

Use `source=raw` to load elevation plus a separate texture, `source=pack` for the full pack and `source=stream` for progressive section decoding. `raw` has a different vertex order and uses the original draw. Without `verify`, missing or corrupt optional data falls back to original geometry and records the reason. Exercise this with `mode=shared&corrupt=1` or `mode=shared&missing=1`. The missing-file test intentionally requests a 404.

## One diagnostic run

Headless Chrome 158, Apple Metal 3 adapter, 1280 × 720, shadows enabled, 9 px, 63 nodes, 768 triangles per leaf and 0.31 m maximum displacement. The audit covered 1,920 selections across both cameras and scenes, with 82 distinct cuts. Frame 29 had 12,438 terrain triangles in 15 separate or 8 compact ranges. Both paths rendered pixel-identical captures on each backend. Relative to the full mesh, the first covered pixel per column shifted by at most 5 px in both. The object control kept the full mesh on that pose. This comparison therefore has different measured errors.

| Ridge and shallow water | Terrain triangles | Terrain ranges | Geometry bytes | WebGPU CPU / GPU ms | WebGL 2 CPU ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 18,432 | 1 | 338,736 | 0.329 / 1.624 | 0.091 |
| Object | 14,930 | 1 | 1,218,528 | 0.189 / 1.602 | 0.275 |
| Cluster | 14,056 | 5.62 | 1,604,112 | 0.401 / 1.947 | 0.242 |
| Shared | 14,056 | 2.33 | 733,488 | 0.171 / 1.552 | 0.130 |

| Three opaque placements with different textured materials | Terrain triangles | Terrain ranges | Mean frame draws | WebGPU CPU / GPU ms | WebGL 2 CPU ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| Original | 55,296 | 3 | 1 | 0.177 / 1.825 | 0.134 |
| Object | 42,579 | 3 | 1.19 | 0.195 / 1.741 | 0.143 |
| Cluster | 40,322 | 14.52 | 8.65 | 0.193 / 1.744 | 0.151 |
| Shared | 40,322 | 6.13 | 5.47 | 0.201 / 1.781 | 0.122 |

Terrain counters precede renderer culling and batching. CPU times include selection and the caller's frame submission. GPU totals are means of distinct delayed samples. WebGL 2 supplied no GPU timestamps. Peak engine-tracked GPU bytes for the single ridge ranged from 39.66 to 40.94 MB on WebGPU and 55.80 to 57.06 MB on WebGL 2. These exclude browser and archive heap memory. The JSON separates selection, encode, upload, buffer, texture and target counters. First submission and the next animation frame are host timestamps. Neither measures display latency.

Locally, the 18,818-byte elevation input took 10.7–11.6 ms to fetch, validate and convert. The 211,423-byte pack took 3.6–4.1 ms to fetch and decode. The same pack streamed in 3.8–4.0 ms in the original runs. All used a separate 1,048,576-byte RGBA image. The full audit archive added 1,756,076 bytes and roughly 17–20 ms of loading and validation on the single ridge. The three delivery paths and the damaged-archive fallback produced the same held original image on each backend.

Keep cluster LOD experimental. Sharing reduced geometry bytes and draw ranges versus copying nodes. The small timing differences give no paired, matched-error win against object LOD. A representative scene profile, multiple distinct mesh assets and the [M5 promotion gate](../../docs/development/plan-0.7.0-cluster-lod.md#proposed-experiment-after-070) remain open.

## Simplifier quality

Decision C2 gates the project's own simplifier on surface distance: at equal triangle counts, its two-sided distance to the source may be at most 1.15 times meshoptimizer's. [`quality/compare.ts`](quality/compare.ts) measures that. It needs the pinned meshoptimizer under `bench/.vendor`, which is never a dependency of the package:

```sh
sh bench/fetch-vendors.sh
node bench/cluster-lod/quality/compare.ts [--runs 5] [--spacing 128] [--fixtures ridge,tube] [--ratios 0.5,0.25,0.1,0.05] [--check-spacing] [--json out.json]
```

Every simplifier in [`quality/registry.ts`](quality/registry.ts) reduces four generated fixtures to 50%, 25%, 10% and 5% of their triangles: the ridge above (two UV charts, open borders), a closed bumpy icosphere, a closed bumpy torus, and an open bumpy tube whose UV seam meets both open ends. When one simplifier stops above the requested count, all are asked for the count it reached. The registry's header documents the adapter, `(positions, normals, uvs, indices, locked, targetTriangles)` returning new indices and, when vertices move, new vertex arrays. Adding a simplifier is one line.

The measure is in [`quality/measure.ts`](quality/measure.ts). Each triangle is cut into k² sub-triangles, with k = ceil(longest edge / spacing). Each sub-triangle gets one seeded random point weighted by its area, and every vertex is added. The default spacing is R/128, where R is the source's bounding-sphere radius. Distances to the other surface are exact closest points. The maximum covers both sides; RMS and mean are pooled over both areas. A one-sided maximum is low by at most the spacing. Normal deviation is the shading-normal angle, and UV deviation is taken modulo one texture repeat. Both are measured at the simplified samples against the nearest source point. Tests in `test/cluster-lod/quality-*.test.ts` check the measure against closed forms.

The gate divides by meshoptimizer 1.3.0 `simplifyWithAttributes` with normals and UVs at weight 1, no flags and error limit 1, because the simplifier under test keeps normal and UV terms. `meshopt-pos` is the same call on positions only; the "vs" columns divide by it for comparison. The options and the black-box checks behind them are written in [`quality/baseline.ts`](quality/baseline.ts).

First run, 2026-12-14, Node 26.13.0, Apple M5, shared machine. Cells give the old simplifier's ratios at the same count, maximum / RMS, against meshopt, then against meshopt-pos in brackets:

| Fixture | 50% | 25% | 10% | 5% |
| --- | ---: | ---: | ---: | ---: |
| ridge | 1.53 / 1.31 (2.47 / 2.27) | 0.85 / 1.13 (2.33 / 1.84) | 1.98 / 1.56 (5.00 / 2.34) | 1.92 / 2.03 (4.49 / 2.90) |
| sphere | 1.21 / 1.06 (1.46 / 1.07) | 1.60 / 1.07 (1.91 / 1.06) | 1.26 / 1.13 (1.30 / 1.10) | 1.07 / 1.10 (1.32 / 1.10) |
| torus | 1.76 / 1.05 (1.49 / 1.11) | 1.90 / 1.80 (2.07 / 1.97) | 2.17 / 1.43 (2.17 / 1.63) | 2.03 / 1.57 (2.80 / 1.94) |
| tube | 2.27 / 0.91 (2.45 / 0.87) | 4.72 / 7.42 (4.63 / 7.56) | 5.89 / 5.05 (6.69 / 5.78) | 4.77 / 5.50 (7.89 / 6.80) |

Every entry reached the requested count within one triangle, so no comparison moved to another count. Sphere and torus are the like-for-like cases. On the ridge and the tube, the old simplifier also keeps every border and seam vertex (576 and 384), while the baseline gets no locks. Given those same locks in a separate check, the baseline still led: the old simplifier's RMS ratio was 1.09 to 1.50 on the ridge and 0.91 to 7.23 on the tube. Median call times, adapter included, were 78 to 174 ms for the old simplifier, 3.4 to 6.6 ms for meshopt and 1.7 to 5.8 ms for meshopt-pos.

Two limits apply when reading the gate:

- **Sampling.** The guaranteed bound on a maximum is the spacing, 0.78% of R, which exceeds 25 of the 48 measured maxima. In practice, halving the spacing moved any single maximum by at most 8.7%: meshopt-pos on the ridge at 25%, which then moved 1.5% more at R/512. The next largest move was 1.8%. RMS moved by at most 0.10%, and every gate ratio by at most 0.038 on the maximum and 0.0014 on RMS.
- **Baseline sensitivity.** Running meshopt on positions scaled by 10 changes only the float32 rounding of its input. With one such run per cell, its maximum moved by a factor of 0.75 to 1.04 and RMS by 0.95 to 1.01. A maximum ratio within about 25% of 1.15 is therefore inside the baseline's own variation; RMS is the stable figure.

On the ridge, the attribute terms cost meshopt 1.6 to 2.8 times the positions-only maximum distance and 1.4 to 1.7 times its RMS, so the gate is correspondingly looser there.
