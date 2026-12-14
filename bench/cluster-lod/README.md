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

## Cluster DAG

`dag/build.ts` turns a welded indexed mesh into a DAG of clusters of up to 128 triangles. Each level groups 8 to 32 adjacent clusters, locks each group's outer border, halves the group with the simplifier in `dag/simplify.ts` and splits the result into new clusters. A group that keeps more than 85% of its triangles stops, and its clusters stay drawable at any distance. The paged pilot still uses `simplify.ts` and `builder.ts`.

The simplifier collapses edges in order of their quadric error (Garland and Heckbert 1997), with a normal and UV term for each wedge (Hoppe 1999). A lazy binary heap holds the candidates. Each new vertex goes to the minimum of the merged quadric, or to the best point of the edge when that minimum is ill-determined or far away, or onto the better end. New vertices take the attributes the quadric prefers there, with normals renormalised, and are appended after the source vertices, which stay bit for bit. Locked vertices never move, and a collapse with one locked end lands on it. Open borders and UV seams are not locked: constraint planes hold them, they move only along themselves, and both sides of a seam move together. A collapse is refused when it would change the topology, join two locked vertices without an existing edge, turn a triangle against its previous or its input normal, fold a UV triangle or leave a triangle without area.

Errors are object-space distances:

- `simplifyError` is at least the two-sided distance between a group's input and output triangles: every point of either lies within it of the other. `dag/distance.ts` proves it by cutting each triangle of one side into parts that each have one nearest triangle of the other side. The distance to one triangle is convex, so its maximum over a part is at the part's corners. Parts are split until the bound is within 1.1 times a distance found at an actual point, `simplifyLowerError`.
- `error` adds the largest error of the groups below. Every point of an output cluster lies within it of the source, and every source point that the cluster replaces lies within it of the cluster, so a cut is within the largest error of the groups that produced its clusters. The largest term alone is not a bound: the ridge's 144-triangle root is 1.00 from the source, against 0.83 for that term.

`test/cluster-lod/surface.ts` measures distances densely without this code. On the ridge, sphere and torus, `simplifyError` is 1.00 to 1.29 times the measured distance of each group, and `error` is 1.51 to 1.76 times the measured distance of a cut of about 7,500 triangles and 2.15 to 2.99 times at the root.

| Mesh | Triangles per level | Added vertices | Build, median of 5 |
| --- | --- | ---: | ---: |
| Ridge | 18,432 > 9,211 > 4,604 > 2,300 > 1,149 > 575 > 287 > 144 | 6,448 | 193 ms (294 ms before) |
| Sphere | 20,480 > 10,236 > 5,116 > 2,558 > 1,280 > 640 > 320 > 160 | 7,530 | |
| Torus | 20,000 > 9,996 > 4,994 > 2,496 > 1,248 > 624 > 312 > 156 | 6,897 | |
| Torus | 100,000 > 49,988 > … > 390 > 194 | 33,417 | 1,080 ms (1,636 ms before) |

The previous builder stopped the ridge at 622 triangles in 5 clusters, called its simplifier 47 times for 21 groups, and reported errors up to 5.04 times the measured distance. Bounding the error takes about 45% of the build time. `simplifyMesh` runs the simplifier on a whole mesh, for comparisons outside the DAG.

## Simplifier quality

The project's own simplifier is gated against meshoptimizer at equal triangle counts, on surface distance, normals and UVs; the clauses are below. [`quality/compare.ts`](quality/compare.ts) measures and applies them. It needs the pinned meshoptimizer under `bench/.vendor`, which is never a dependency of the package:

```sh
sh bench/fetch-vendors.sh
node bench/cluster-lod/quality/compare.ts [--runs 5] [--spacing 128] [--fixtures ridge,tube] [--ratios 0.5,0.25,0.1,0.05] [--check-spacing] [--json out.json]
```

Every simplifier in [`quality/registry.ts`](quality/registry.ts) reduces four generated fixtures to 50%, 25%, 10% and 5% of their triangles: the ridge above (two UV charts, open borders), a closed bumpy icosphere, a closed bumpy torus, and an open bumpy tube whose UV seam meets both open ends. When one simplifier stops above the requested count, all are asked for the count it reached. The registry's header documents the adapter, `(positions, normals, uvs, indices, locked, targetTriangles)` returning new indices and, when vertices move, new vertex arrays. Adding a simplifier is one line.

The measure is in [`quality/measure.ts`](quality/measure.ts). Each triangle is cut into k² sub-triangles, with k = ceil(longest edge / spacing). Each sub-triangle gets one seeded random point weighted by its area, and every vertex is added. The default spacing is R/128, where R is the source's bounding-sphere radius. Distances to the other surface are exact closest points. The maximum covers both sides; RMS and mean are pooled over both areas. A one-sided maximum is low by at most the spacing. Normal deviation is the shading-normal angle, and UV deviation is taken modulo one texture repeat. Both are measured at the simplified samples against the nearest source point. Tests in `test/cluster-lod/quality-*.test.ts` check the measure against closed forms.

The baseline is meshoptimizer 1.3.0 `simplifyWithAttributes` with normals and UVs at weight 1, no flags and error limit 1, because the simplifier under test keeps normal and UV terms. The options and the black-box checks behind them are written in [`quality/baseline.ts`](quality/baseline.ts). The gate, [`quality/gate.ts`](quality/gate.ts), holds in each of the 16 cells (a fixture at one ratio) against the baseline at the same count:

- RMS two-sided distance at most 1.15 times the baseline's.
- Mean normal deviation at most 1.15 times the baseline's, or within 0.05° of it.
- Mean UV deviation at most 1.15 times the baseline's, or within 1e-5 of it. The sphere and the torus have no UVs.
- Maximum two-sided distance at most 1.5 times the baseline's. It is looser because the baseline's own maximum moves by a factor of 0.75 to 1.04 when its input is merely rescaled, while its RMS moves by 0.95 to 1.01 (below).

The script prints each clause per cell and exits with 1 when a cell of the entry marked `tested` in the registry fails. That entry is the quadric simplifier, `dag/simplify.ts`. The other rows gate nothing: `old`, the earlier simplifier `simplify.ts`, stays while its code is in the tree, and `meshopt-pos`, the same meshoptimizer call on positions only, is the baseline's own best geometric result; the "vs" columns divide by it.

Run on `44e0bfee`, 2026-12-14: `node bench/cluster-lod/quality/compare.ts --check-spacing --json out.json`, Node 26.13.0, Apple M5 with 10 cores, macOS (Darwin 27.0.0). The machine was shared: the 1-minute load average was 113 at the start and 65 at the end. Each cell gives the simplifier's figures divided by meshoptimizer's at the same count: RMS distance / maximum distance / mean normal deviation / mean UV deviation.

| Fixture | Simplifier | 50% | 25% | 10% | 5% |
| --- | --- | ---: | ---: | ---: | ---: |
| ridge | quadric | 0.64 / 0.59 / 1.01 / 0.64 | 0.65 / 0.42 / 0.94 / 0.63 | 0.68 / 0.43 / 0.95 / 0.62 | 0.63 / 0.45 / 0.94 / 0.61 |
| ridge | old | 1.31 / 1.53 / 1.80 / 1.22, **fails RMS, normal, UV, max** | 1.13 / 0.85 / 1.55 / 1.07, **fails normal** | 1.56 / 1.98 / 1.41 / 1.37, **fails RMS, normal, UV, max** | 2.03 / 1.92 / 1.44 / 1.84, **fails RMS, normal, UV, max** |
| sphere | quadric | 0.35 / 0.22 / 0.53 / – | 0.38 / 0.39 / 0.52 / – | 0.41 / 0.40 / 0.58 / – | 0.41 / 0.37 / 0.60 / – |
| sphere | old | 1.06 / 1.21 / 0.86 / – | 1.07 / 1.60 / 0.87 / –, **fails max** | 1.13 / 1.26 / 1.00 / – | 1.10 / 1.07 / 1.06 / – |
| torus | quadric | 0.48 / 0.42 / 0.64 / – | 0.51 / 0.55 / 0.66 / – | 0.46 / 0.51 / 0.73 / – | 0.42 / 0.44 / 0.79 / – |
| torus | old | 1.05 / 1.76 / 0.82 / –, **fails max** | 1.80 / 1.90 / 1.59 / –, **fails RMS, normal, max** | 1.43 / 2.17 / 1.41 / –, **fails RMS, normal, max** | 1.57 / 2.03 / 1.62 / –, **fails RMS, normal, max** |
| tube | quadric | 0.40 / 0.16 / 0.57 / 0.68 | 0.46 / 0.54 / 0.67 / 0.74 | 0.55 / 0.67 / 0.73 / 0.71 | 0.55 / 0.85 / 0.87 / 0.74 |
| tube | old | 0.91 / 2.27 / 1.05 / 0.52, **fails max** | 7.42 / 4.72 / 2.41 / 3.29, **fails RMS, normal, UV, max** | 5.05 / 5.89 / 1.44 / 2.89, **fails RMS, normal, UV, max** | 5.50 / 4.77 / 2.08 / 3.35, **fails RMS, normal, UV, max** |

The quadric simplifier passes all 16 cells, each clause by its ratio and none by an allowance alone. Its RMS ratios run from 0.35 to 0.68, its maximum ratios from 0.16 to 0.85, its normal ratios from 0.52 to 1.01 and its UV ratios from 0.61 to 0.74. The closest clause is the mean normal deviation on the ridge at 50%: 2.339° against 2.318°. Against `meshopt-pos`, which ignores attributes, its maximum ratio runs from 0.17 to 1.41 and its RMS ratio from 0.35 to 1.10. Every entry reached the requested count within one triangle, so no comparison moved to another count, and every call returned the same indices when repeated.

The earlier simplifier fails 13 of the 16 cells: the maximum in 12, the normal in 10, RMS in 9 and UV in 6. Its distance ratios are those of the first run, which gated only distance. On the ridge and the tube it also keeps every border and seam vertex (576 and 384), while the baseline gets no locks. Given those same locks in a separate check of the first run, the baseline still led: the old simplifier's RMS ratio was 1.09 to 1.50 on the ridge and 0.91 to 7.23 on the tube. `meshopt-pos` fails the normal clause in 10 cells and the UV clause in one; on the ridge, the attribute terms cost meshoptimizer 1.6 to 2.7 times the positions-only maximum distance and 1.4 to 1.7 times its RMS. The script also prints call times, which at this load are not reported.

Two limits apply when reading the gate:

- **Sampling.** The guaranteed bound on a maximum is the spacing, 0.78% of R, which exceeds 37 of the 64 measured maxima. In practice, halving the spacing moved any single maximum by at most 8.7%: `meshopt-pos` on the ridge at 25%. The next largest move was 3.7%. RMS, mean normal and mean UV deviation moved by at most 0.13%. Every ratio of the gate moved by at most 0.038 on the maximum and 0.002 on the other three.
- **Baseline sensitivity.** Running meshoptimizer on positions scaled by 10 changes only the float32 rounding of its input. With one such run per cell, its maximum moved by a factor of 0.75 to 1.04 and RMS by 0.95 to 1.01. RMS is the stable figure, which is why the maximum's clause allows 1.5 times where the others allow 1.15.

## Selection parity

Two pages compare a selection made on the GPU with the TypeScript selector. They run on different hierarchies.

- The paged pilot, `index.html` with `mode=paged&verify=1&serial=1` (see [its note](../../docs/development/cluster-lod-0.7.2.md)), compares the cut that `project.ts` selects on WebGPU with the cut of `selector.ts`, per placement, at each of a flight's 24 warm-up steps and 120 frames, and adds three projection probes per placement. Its hierarchy is the 63-node tree that `builder.ts` builds with the earlier simplifier, `simplify.ts`. The quadric simplifier did not rebuild it: since the recorded run of 1,152 selections and 24 probes, the two files have changed only in names (the pilot was called Prism then), and the tree still has 63 nodes. On WebGL 2 the pilot selects on the CPU, so it compares nothing there.
- `gpu/parity.html` compares the WGSL rule, `gpu/rule.wgsl.ts`, with `dag/select.ts` on the quadric simplifier's DAG, for 1,000 seeded cameras per fixture. It counts group and cluster decisions that differ, excusing those whose group projects to within 0.01% of τ. It needs WebGPU.

```sh
node tools/build.ts --out .shots/clod-dist
node bench/cluster-lod/prepare.ts .shots/clod-dist
node bench/cluster-lod/gpu/prepare.ts .shots/clod-dist --fixtures ridge,sphere,torus
for flight in '' '&second=1' '&scene=three' '&scene=three&second=1'; do
  node tools/shot.ts --root .shots/clod-dist --page bench/cluster-lod/index.html --size 1280x720 --frames 3 --timeout 200 \
    --url-params "backend=webgpu&mode=paged&verify=1&serial=1$flight"
done
node tools/shot.ts --root .shots/clod-dist --page bench/cluster-lod/gpu/parity.html --size 256x256 --frames 2 --timeout 200
```

Run on `bbe98b7c`, 2026-12-14, where nothing either page loads differs from `8a092763`: headless Chrome through `tools/shot.ts` on an Apple M5 (Metal 3). The machine was shared, at a 1-minute load average of 131 to 157.

- **Paged pilot, WebGPU.** The four flights compared 1,152 selections, 144 on each ridge flight and 432 on each flight of three placements, and 24 projection probes; none differed. Replacement and fallback draws were 23 and 49, 24 and 48, 35 and 198, and 30 and 202, the counts in the note's table. On WebGL 2 (`backend=webgl2`) the ridge flight selected on the CPU and compared nothing.
- **`parity.html`, WebGPU**, 1,000 cameras per fixture. No decision differed outside the band, and the page reported no GPU error:

| Fixture | Groups / clusters | Group decisions | Differing within the band, of those in it | Cluster decisions | Differing, excused by the band | Differing outside the band |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ridge | 22 / 317 | 22,000 | 99 of 223 | 317,000 | 2,086 | 0 |
| Sphere | 24 / 355 | 24,000 | 96 of 216 | 355,000 | 2,219 | 0 |
| Torus | 24 / 340 | 24,000 | 80 of 219 | 340,000 | 1,757 | 0 |

Moving the paged pilot onto the DAG is a rewrite of the pilot, not a rerun. Its pages are 16-bit index lists into the source's vertices, one per tree node, and each placement draws through a slot that shares those vertices; the DAG adds the vertices each simplification places (6,448 on the ridge), so its pages would have to carry vertices as well. Its selector and its WGSL walk a node and its ancestors, where a DAG cluster is drawn by the decisions of two groups, the group that produced it and the group it belongs to. `pages.ts`, `project.ts`, `paged.ts` and `prepare.ts` would change; `dag/select.ts` and `gpu/rule.wgsl.ts` already hold the DAG's selection on each side.

## GPU runtime

`gpu/` is the measured WebGPU pilot of decisions C4 to C6 in the 0.7.2 rendering decisions. It reads the DAG only through the result of `buildClusterLodDag()`.

- `pool.ts` writes and reads the C5 records: one `array<u32>` per archive, a grid per mesh, 32-byte groups, 48-byte clusters, 16-byte vertices and u8 indices.
- `rule.wgsl.ts` is the C4 rule in WGSL. `parity.html` checks it against the TypeScript selector.
- `draw.wgsl.ts` and `runtime.ts` are the C6 path. A compute cull handles instances, groups and clusters. It appends to a bucket with atomics and issues one `drawIndirect` per bucket at 384 vertices per instance. A stats read, mapped a few frames later, grows the capacity.
- `page.html` compares modes and runs the correctness cases. Its modes are:
  - (a): the full mesh, instanced.
  - (b): the fixed-error cuts of `cuts.ts`, picked per instance on the CPU with the arithmetic of `accepts()`.
  - (c): the cluster path.
  - (f): a diagnostic. It draws (a) without an index buffer.
- `webgl2.html` is decision C7 on WebGL 2: the same cuts drawn as ordinary meshes through the engine's discrete LOD, `src/scene/lod.ts`. `switch.ts` turns a cut's error and τ into lod.ts's thresholds, `levels.ts` is its archive and `hand.ts` makes the hand-made levels it is compared with. See [C7 on WebGL 2](#c7-on-webgl-2).

```sh
node tools/build.ts --out .shots/clod-gpu-dist
node bench/cluster-lod/gpu/prepare.ts .shots/clod-gpu-dist
export CHROME_FLAGS=--enable-webgpu-developer-features
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/parity.html --size 256x256 --frames 2 --timeout 180
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 960x540 --frames 2 --timeout 900 \
  --url-params "run=check&cameras=210"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 960x540 --frames 2 --timeout 900 \
  --url-params "run=check&fixture=terrain&layout=terrain&cameras=200"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 1920x1080 --frames 2 --timeout 900 \
  --url-params "run=time&msaa=4"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 1920x1080 --frames 2 --timeout 900 \
  --url-params "run=time&msaa=4&fixture=terrain&layout=terrain"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/webgl2.html --size 1920x1080 --frames 2 --timeout 1200 \
  --url-params "keep=1"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/webgl2.html --size 1920x1080 --frames 2 --timeout 1200 \
  --url-params "keep=1&promise=viewCentre"
```

The developer-features flag removes Chrome's 100 µs rounding of timestamps. Add `msaa=1` for one sample, and `clusterCull=0` to turn off (c)'s per-cluster frustum test. `break=` sets a deliberate fault. An unknown name, or a fault whose line no longer occurs exactly once in its shader, stops the page with an error. Every fault fails a check:

| Fault | Check that fails |
| --- | --- |
| `decode`, `lastTriangle` | τ = 0 equals (a); `decode` also with `layout=terrain` |
| `parentTau` | cracks, on the field and at the terrain's border |
| `shortcut`, `radial` | cull parity |
| `nogrow` | overflow recovery |
| `validation` | GPU error count, with either layout |
| `radial`, `scale`, `near`, `parent`, on `parity.html` | the WGSL rule against the TypeScript selector, on the ridge, sphere and torus each: 6,148 to 218,107 cluster decisions differ |

### One run

**Setup.**
- Apple M5 (Metal 3), headless Chrome 158, 1920 × 1080, τ = 1 px, on the quadric simplifier's DAG.
- Fixture `field`: a 1,000,000-triangle bumpy torus. There are 100 instances in a 10 × 10 grid 3.2 apart, and every tenth one turns.
- The source triangles in the frustum outnumber the output pixels 48 to 1.
- Each mode ran 120 frames: three rounds of 40, interleaved between modes, with no two frames overlapping.
- Times are medians of timestamp-query GPU time, with p10 to p90 in brackets. No timestamp was rounded to 100 µs.
- The machine was shared and busy: the load average was 10 when the 4× MSAA run started and 14 at the one-sample run. Absolute times are noisy; the ratios within a run are the result.

| Mode | Triangles submitted / drawn | Draws | 4× MSAA ms | 1 sample ms |
| --- | ---: | ---: | ---: | ---: |
| (a) full | 100,000,000 | 1 | 37.92 (34.61–40.85) | 34.36 (30.63–36.97) |
| (b) levels | 2,556,060 | 6 | 1.45 (1.27–1.54) | 1.22 (1.06–1.31) |
| (c) cluster | 1,647,936 / 1,393,243 | 2 | 2.37 (2.26–2.50) | 2.02 (1.92–2.10) |
| (c) cull pass | | | 0.132 (0.124–0.143) | 0.132 (0.124–0.158) |

(b) puts its 100 instances on levels 0 to 7 as 0, 1, 0, 2, 5, 21, 47 and 24. (c) submits 12,875 cluster instances, so 15% of its triangle slots are collapsed padding. Two more 4× MSAA runs on the same DAG, at load 14 and 18, gave (a) 34.91 and 34.99 ms, (b) 1.35 and 1.34 ms and (c) 2.33 and 2.31 ms: (c) / (b) ran from 1.63 to 1.73 over the three runs.

**Gates.**

| Gate | Result |
| --- | --- |
| No `mapAsync` on the frame path | **Pass**, reading C6 as no map that the frame waits for, because C6 asks for a delayed read. The only maps were the runtime's un-awaited stats reads, one per cluster frame. |
| One draw per bucket | **Pass**, 2 draws for 2 buckets. |
| Cull pass at most 0.5 ms | **Pass**, 0.132 ms. |
| (c) at most half of (a) | **Pass.** (c) is 0.063 × (a) at 4× MSAA and 0.059 × at one sample. |
| (c) below (b) | **Fails.** (c) is 1.63 × (b) at 4× MSAA and 1.66 × at one sample. |

**Why (c) loses to (b).** Both take their errors from the same groups, so the tighter errors shrank both: at τ = 1 px the first cut, at error 0.0000905 (1.4% of the source's mean edge length of 0.0065), is already accepted a short way from each instance. (c) submits 0.64 × the triangle slots of (b), but a slot's draw costs about 2.4 × an indexed triangle of (b), and the cull adds 0.13 ms. The diagnostic (f) draws the triangles of (a) without an index buffer, through the same vertex stage as (a). At τ = 0 and one sample (load 18):

| Mode | Triangles | ms |
| --- | ---: | ---: |
| (a) | 100,000,000 | 36.03 |
| (f) | 100,000,000 | 80.63 |
| (c) | 100,453,568 slots | 66.87 |

So the cost is the three unshared vertex runs per triangle that a 384-vertex instance has by construction; the pulling itself adds nothing. Beating (b) needs shared vertices in the draw, which is a change to C6.

**At τ = 4 px** (not the gate, 4× MSAA, load 17):

| Mode | Triangles | ms |
| --- | ---: | ---: |
| (a) | 100,000,000 | 38.70 |
| (b) | 1,074,262 | 0.69 |
| (c) | 400,045 drawn (474,880 slots) | 0.89 |

(b) draws 89 of its instances at the coarsest level. (c) submits 0.44 × the slots of (b) and takes 1.29 × its time.

**Image difference against (a).** The comparison used three frames of the path and RGB channels. A one-pixel band around the silhouette of (a), and the image's outermost pixels, were excluded from the coverage comparison.

| Comparison | 4× MSAA mean difference (of 255) | 4× MSAA PSNR | 1 sample mean difference | 1 sample PSNR |
| --- | ---: | ---: | ---: | ---: |
| (c) against (a) | 0.321–0.348 | 45.3–45.6 dB | 0.255–0.276 | 43.6–44.0 dB |
| (b) against (a) | 0.243–0.265 | 46.9–47.2 dB | 0.179–0.196 | 45.5–46.3 dB |

Neither mode covered an extra pixel outside the band. Both left the same single pixel of (a) uncovered in one frame at one sample, and again at τ = 4 px. (b) is closer to (a) because it picks a level for the nearest point of the whole instance.

**Correctness** (`run=check`, 960 × 540), on the field's four instances, both buckets:
- At τ = 0, (c) is bit-identical to (a) at one sample and at 4× MSAA, at 4 cameras.
- At 210 random cameras with τ from 0.3 to 1 px, 207 of which saw geometry, (c) leaves no pixel of (a) uncovered and covers none extra outside the band. At the median camera the cut held 2.3% of the four instances' source triangles, and at most 9.3%.
- The cull matches the TypeScript selector with culling off: 40 cameras, 160 instances, 76 of them on the coarse shortcut and 101,861 pairs, with no difference.
- A 32-pair capacity overflows on frame 0 and grows to 1,248. From frame 1 the image equals a run with ample capacity. The case waits for each frame's work to finish, so the delayed read lands before the next frame. A loop that does not wait recovers a few frames later.
- The GPU error count is 0, read after two more draws 100 ms apart.

**The terrain's open border** (`layout=terrain`). The quadric simplifier lets open-border vertices slide along the border, and the field torus has no border. This case draws the terrain's one instance at 200 cameras that look at its border (`terrainBorderCameras` in `gpu/terrain.ts`): half stand 1 to 60 m outside it and half 2 to 150 m inside, 1 to 40 m above the ground, at τ from 0.3 to 1 px.
- At τ = 0, (c) is bit-identical to (a) at a corner view and three of the cameras, at both sample counts.
- (c) leaves no pixel of (a) uncovered outside the band. It covers 15 extra pixels at 6 cameras, 13 of them from outside the border and at most 7 at one camera. They are single pixels of sub-pixel slivers: at that camera the eye is 13 m outside the border at the border's height, and both images show distant slopes edge-on as scattered single pixels, which one sample per pixel catches differently. The check fails on missing pixels and reports extra ones, as on the field.
- The cut held 4.5% of the terrain's triangles at the median camera, from 0.03% to 26%.
- `break=parentTau` fails here as on the field. On the field (200 cameras) it leaves 3,871,388 pixels of (a) uncovered at 192 cameras; at the terrain's border it leaves 2,014,795 at 123 of the 200, 27,068 of them at the first camera, which stands outside the border. `decode` fails τ = 0 here too, at 213,254 pixels of the corner view, and `validation` fails the GPU error count.

**Sizes.**
- The `field` pool takes 29,194,464 bytes, against 28,000,000 for the source at 32 bytes a vertex and 12 a triangle. The DAG has 831,280 vertices to the source's 500,000, because each simplification adds the vertices it places.
- At the timing camera the visible list takes 2 × 14,848 × 8 bytes.

**Not built.** Shadow views, the stock forward material and the present pilot's number are not in this pilot. Mode (b) picks levels with the arithmetic of `accepts()`; `webgl2.html` draws the same cuts through `src/scene/lod.ts` (below).

### One large mesh

This is a measurement for the record, not a gate.

**Setup.**
- Fixture `terrain` (`gpu/terrain.ts`): 999,698 triangles, 707 × 707 squares of 1 m, with hills from 6 m to 320 m in wavelength.
- One instance. The camera walks along the diagonal at 0.5 m a frame, its eye 3 m (three squares) above the ground and the target on the ground 150 m ahead.
- Near plane 0.05 m. 1920 × 1080, τ = 1 px. Same protocol as above: three interleaved rounds of 40 frames per mode, timestamp medians with p10 to p90 in brackets. The load average was 20 to 24.

The camera is inside the mesh's sphere, so the one level that (b) picks for the whole mesh from its nearest point is the finest by construction. That makes (b) the same draw as (a).

| (c) cluster test | Samples | (a) ms | (c) ms | (c) cull ms | (c) triangles drawn / slots |
| --- | ---: | ---: | ---: | ---: | ---: |
| on | 4 | 1.309 (1.150–1.500) | 1.054 (0.961–1.190) | 0.034 | 226,987 / 264,896 |
| on | 1 | 0.958 (0.877–1.109) | 0.928 (0.837–1.039) | 0.039 | 226,987 / 264,896 |
| off | 4 | 1.230 (1.136–1.342) | 1.125 (1.107–1.163) | 0.029 | 337,053 / 385,408 |
| off | 1 | 1.124 (0.941–1.581) | 1.224 (0.972–1.799) | 0.042 | 337,053 / 385,408 |

Under this load the rounds of one run differ by up to 80% (the last row's (c) had round medians of 1.00, 0.99 and 1.78 ms). Within a run, (c) takes 0.81 to 1.09 times as long as (a).

With the quadric DAG's errors the terrain has LOD at τ = 1 px. The first cut's error is 0.055 m, which at 988 pixels per unit of depth projects to 1 px at 54 m. (c) draws 23% of the source triangles with the cluster test on and 34% with it off. Its image differs from (a) by 0.038 to 0.053 of 255 on average at 4× MSAA (PSNR 56.2 to 57.6 dB) and 0.031 to 0.043 at one sample, and no pixel is lost or gained outside the band.

At τ = 4 px (4× MSAA), (c) draws 134,086 triangles (158,848 slots) and takes 0.700 ms against 1.277 ms for (a), 0.55 ×. Its image differs from (a) by 0.065 to 0.082 of 255 on average.

This is the case per-instance levels cannot serve: (b) draws all of it at level 0. (c) wins here because it draws a quarter of the triangles, while the C6 draw scheme, with no vertex sharing, still pays about twice per triangle.

### C7 on WebGL 2

`webgl2.html` runs the engine's WebGL 2 backend (here ANGLE on Metal, Apple M5) at 1920 × 1080 with 4× MSAA (tier medium). It draws the fixed-error cuts of `cuts.ts` as ordinary meshes and lets the engine's discrete LOD, `src/scene/lod.ts`, pick each instance's cut. The switch distances come from `switch.ts` under a promise (`promise=`, default `wholeView`). For each fixture and τ the page places instances three to a level, spread over each level's band of distances under that promise, and walks a camera back along a path. At each path camera it draws the full mesh, the cuts and the hand-made levels; one `LodState` picks the level for both sets, so every instance draws the same level index in both. A second `LodState` follows the other promise's thresholds over the same instances, for the cost comparison.

**What a cut can do on screen.** lod.ts switches on a sphere's projected height, h = H / tan(fov/2) · r / √(d² − r²), against two thresholds per level (`switchUp`, and `switchDown` below it for hysteresis). The height depends only on the centre's distance d, so turning the camera never changes a level. The question is what a cut of error e can do at that distance, wherever the object sits in the view:

- A displacement e of a point at view-space p = (x, y, z) moves its image by at most e · P · |p| / z² output pixels, with P = H / (2 tan(fovY/2)). That is the largest singular value of the projection's Jacobian, (P / z) · [[1, 0, −x/z], [0, 1, −y/z]], whose JJᵀ has eigenvalues (P/z)² and (P/z)² · (1 + (x² + y²)/z²). With θ the angle from the view axis it is e · P / (|p| cos²θ).
- A visible point has 1 / cos²θ = 1 + (x² + y²)/z² of at most K = 1 + tan²(fovY/2) · (1 + aspect²), the value at the corner: 2.24 at 16:9 and 1 rad. Every point of the object's sphere is at least c = d − r from the eye.
- So the cut lod.ts draws at centre distance d moves no visible point by more than K · e · P / c, at every distance, near field included. This holds for the whole displacement, not only to first order. The segment between a point and its displaced one stays inside the sphere, and inside the frustum when both ends are visible.
- A numeric check over 200,000 random points of a 16:9 frustum:
  - the singular value matches the formula to 7 × 10⁻¹⁶;
  - its largest value comes within 0.998 of K · P / |p|;
  - finite displacements inside the frustum reach 0.986 of K · e · P / min |p|.

**Two conversions.** `switch.ts` names each by what it promises (`SwitchPromise`):

- `wholeView`, the default: c_k = K · e_k · P / τ and D_k = r + max(c_k, near). No visible point of the drawn cut moves more than τ output pixels anywhere in the view.
- `viewCentre`: D_k is where C4's `accepts()` on the view axis takes cut k. It solves e / c · P · √(1 + (r/c)²) = τ as τ²c⁴ − e²P²c² − e²P²r² = 0. It promises τ at the view's centre and at most K · τ elsewhere. Away from the near field it switches nearer and draws fewer triangles.
- For both:
  - `switchUp[k − 1]` is lod.ts's own height at D_k, and `switchDown[k − 1]` is that over 1.1. A cut is never drawn nearer than its switch distance; the hysteresis only keeps finer cuts longer.
  - Cuts that all reach the near plane switch one part in a million apart, because lod.ts needs strictly descending heights.
  - τ = 0 cannot be given to lod.ts. With no finite switch distance, every instance stays at level 0.

`gpu-promise.test.ts` checks both promises where they matter, at visible points:

- **Views.** 3,000 random views per promise: fovY from 0.35 to 1.6 rad, aspect from 0.5 to 2.6, output height from 360 to 2,160. Random spheres, error lists of 2 to 8 cuts, and τ from 0.25 to 100 px.
- **Placement.** The sphere sits either just beyond a switch distance or anywhere, either in a corner of the view or anywhere in it. lod.ts picks its level coming from far and coming from near, so both ends of the hysteresis band are drawn.
- **Points checked.** 48 points of the sphere, on its surface and inside it; the point nearest the eye; and the points where the four corner rays enter the sphere. A point is kept only if it is inside the frustum.
- **Result.** No visible point moves more than τ (whole view) or K · τ (view centre). Out of about 150,000 visible samples per promise, the largest reach 0.999995 τ and 0.9995 K · τ.
- **Faults.** Each of these fails the test, together with the closed-form and sweep tests in `gpu-switch.test.ts`:
  - K dropped from the whole-view distance: the first failing trial moves a point 1.155 τ.
  - The aspect left at 1: 1.193 τ.
  - The nearest point's depth taken for its distance, which gives √K in place of K: 1.006 τ.

**What `accepts()` measures.** The page also compares lod.ts's level with C4's `accepts()`, over two sets of spheres:

- the path's instances;
- a sweep along the axis, out and back, with 801 steps per fixture and promise.

Each sphere is also moved, at its distance, to the view's centre, top edge, side edge and corner. The columns:

- **Coarser** counts samples where lod.ts drew a coarser cut than `accepts()` allows. Its worst is that cut's projected error by C4's measure, over τ. Samples where the moved sphere reaches the near plane, so that `accepts()` takes level 0, are left out of the worst and counted apart.
- **Finer** counts samples where lod.ts kept a finer cut than `accepts()` needs. The last column is the smallest projected error, over τ, of a cut it left unused.
- **As placed** pools the path's instances, which stand across the view, with the sweep's spheres on the axis.

Default run, four fixtures:

| Promise | τ px | Sphere at | Samples | lod.ts coarser | at the near plane | worst, error / τ | levels | lod.ts finer | levels | unused cut, at least error / τ |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| whole view | 1 | as placed | 3,924 | 8 | 0 | 3.54 | 1 | 2,724 | 2 | 0.40 |
| whole view | 1 | view centre | 3,924 | 5 | 0 | 1.38 | 1 | 2,747 | 2 | 0.40 |
| whole view | 1 | top edge | 3,924 | 54 | 0 | 8.50 | 1 | 2,008 | 2 | 0.53 |
| whole view | 1 | side edge | 3,924 | 286 | 9 | 412.08 | 1 | 527 | 1 | 0.79 |
| whole view | 1 | corner | 3,924 | 508 | 23 | 349.29 | 1 | 103 | 1 | 0.92 |
| whole view | 8 | as placed | 3,924 | 133 | 21 | 239.30 | 2 | 2,502 | 2 | 0.40 |
| whole view | 8 | view centre | 3,924 | 75 | 0 | 9.21 | 1 | 2,595 | 2 | 0.40 |
| whole view | 8 | top edge | 3,924 | 417 | 30 | 61.66 | 2 | 1,538 | 2 | 0.54 |
| whole view | 8 | side edge | 3,924 | 1,252 | 168 | 420.28 | 2 | 213 | 1 | 0.81 |
| whole view | 8 | corner | 3,924 | 1,735 | 233 | 323.57 | 3 | 21 | 1 | 0.95 |
| view centre | 1 | as placed | 3,924 | 17 | 0 | 3.54 | 1 | 248 | 1 | 0.75 |
| view centre | 1 | view centre | 3,924 | 0 | 0 | – | – | 270 | 1 | 0.75 |
| view centre | 1 | top edge | 3,924 | 1,235 | 0 | 4.69 | 1 | 0 | – | – |
| view centre | 1 | side edge | 3,924 | 3,051 | 2 | 573.58 | 2 | 0 | – | – |
| view centre | 1 | corner | 3,924 | 3,258 | 15 | 550.83 | 2 | 0 | – | – |
| view centre | 8 | as placed | 3,924 | 136 | 16 | 239.30 | 2 | 287 | 1 | 0.70 |
| view centre | 8 | view centre | 3,924 | 0 | 0 | – | – | 376 | 1 | 0.70 |
| view centre | 8 | top edge | 3,924 | 2,099 | 4 | 51.08 | 2 | 0 | – | – |
| view centre | 8 | side edge | 3,924 | 3,535 | 123 | 418.63 | 3 | 0 | – | – |
| view centre | 8 | corner | 3,924 | 3,570 | 200 | 374.25 | 3 | 0 | – | – |

This is C4's measure, not the displacement of visible points:

- It charges the sphere's radial extent, √(1 + ρ²) with ρ = (off-axis distance + r) / c, and divides by the nearest depth c twice.
- A sphere moved to the side edge or the corner at the nearest switch distances has its nearest point a fraction of its radius in front of the eye. So under either promise the ratio there reaches hundreds of τ: at 1 px on the side edge, 412 τ in whole view and 574 τ in view centre. Where the sphere reaches the near plane the ratio has no finite value; those samples are counted apart.
- The bound above is what the whole-view promise holds, and the corner report below shows it on screen.
- With the view-centre conversion, lod.ts is never coarser than `accepts()` at the view's centre and at most one level finer.
- With the whole-view conversion it is finer there, except in the near field: 5 samples at 1 px and 75 at 8 px. `accepts()` charges √(1 + (r/c)²), which exceeds K once c < r / √(K² − 1), about half the radius at 16:9 and 1 rad. Near the eye, the whole-view distance is therefore the nearer one.

D_1 to D_K, in radii:

| Fixture | τ = 1 px, whole view | τ = 1 px, view centre | τ = 8 px, whole view | τ = 8 px, view centre |
| --- | --- | --- | --- | --- |
| Ridge | 15.9, 39.4, 83.2, 151.4, 278.5, 385.2 | 7.7, 18.2, 37.7, 68.1, 124.8, 172.4 | 2.9, 5.8, 11.3, 19.8, 35.7, 49.0 | 2.1, 3.3, 5.7, 9.4, 16.5, 22.4 |
| Sphere | 2.5, 5.7, 14.0, 43.1, 78.0, 146.4 | 2.0, 3.3, 6.9, 19.8, 35.4, 65.9 | 1.2, 1.6, 2.6, 6.3, 10.6, 19.2 | 1.3, 1.6, 2.0, 3.5, 5.4, 9.2 |
| Torus | 2.8, 7.5, 14.4, 32.8, 60.0, 114.9, 198.1 | 2.1, 4.0, 7.1, 15.2, 27.3, 51.8, 88.9 | 1.2, 1.8, 2.7, 5.0, 8.4, 15.2, 25.6 | 1.3, 1.7, 2.0, 3.0, 4.4, 7.4, 12.0 |
| Tube | 1.3, 2.6, 7.2, 15.2, 26.6, 49.7, 83.9 | 1.4, 2.0, 3.9, 7.4, 12.4, 22.7, 38.0 | 1.0, 1.2, 1.8, 2.8, 4.2, 7.1, 11.4 | 1.1, 1.3, 1.6, 2.1, 2.7, 3.9, 5.7 |

**At the view's corner, a report.** The camera sits at the origin. For each promise and each level k from 1, an instance is moved onto the ray through 0.99 of the corner's half-angles, at D_k · (1 + 10⁻⁴), just beyond its own switch distance. lod.ts picks the level coming from far, and the full mesh and the drawn cut are each drawn alone there, with both sides (why below). By the bound above, the whole-view placements reach 0.997 to 1.000 τ and the view-centre ones 0.30 to 2.24 τ.

For each promise the report gives:

- the pixels outside a band of ceil(τ) + 1 pixels around the full mesh's silhouette, where the cut covers what the full mesh leaves empty or the other way round (a covered pixel on the image's edge counts as silhouette);
- the band each level would need: the largest Chebyshev distance from a pixel where the two differ to that silhouette;
- the mean difference and the pixels over 8/255.

Default run of the page as committed, load 32 rising to 145:

| Fixture | τ px | Band px | Whole view: off the band | band needed, by level from 1 | mean difference | pixels over 8/255 | View centre: off the band | band needed, by level from 1 | mean difference | pixels over 8/255 | View centre: bound / τ, by level from 1 |
| --- | ---: | ---: | ---: | --- | ---: | ---: | ---: | --- | ---: | ---: | --- |
| Ridge | 1 | 2 | 0 | 0 0 0 0 0 0 | 0.002 | 663 | 0 | 0 0 0 0 0 0 | 0.005 | 1,580 | 2.22 2.24 2.24 2.24 2.24 2.24 |
| Ridge | 8 | 9 | 0 | 1 1 0 0 0 0 | 0.025 | 7,370 | 0 | 2 2 1 1 1 1 | 0.056 | 18,131 | 1.67 2.06 2.19 2.23 2.24 2.24 |
| Sphere | 1 | 2 | 0 | 0 0 0 0 0 0 | 0.001 | 413 | 0 | 0 0 0 0 0 0 | 0.003 | 874 | 1.55 2.06 2.21 2.24 2.24 2.24 |
| Sphere | 8 | 9 | 0 | 0 0 0 0 1 1 | 0.015 | 3,050 | 0 | 0 0 0 1 2 2 | 0.026 | 4,922 | 0.63 1.08 1.60 2.08 2.19 2.23 |
| Torus | 1 | 2 | 0 | 0 0 0 0 0 0 0 | 0.001 | 364 | 0 | 0 0 0 0 0 0 0 | 0.002 | 880 | 1.64 2.13 2.21 2.24 2.24 2.24 2.24 |
| Torus | 8 | 9 | 0 | 0 0 0 0 0 0 1 | 0.010 | 3,415 | 5 | 0 0 0 0 1 1 11 | 0.019 | 5,230 | 0.69 1.23 1.62 2.00 2.15 2.21 2.23 |
| Tube | 1 | 2 | 0 | 0 0 0 0 0 0 0 | 0.001 | 237 | 0 | 0 0 0 0 0 0 0 | 0.003 | 515 | 0.81 1.58 2.12 2.21 2.23 2.24 2.24 |
| Tube | 8 | 9 | 0 | 0 0 0 0 0 0 1 | 0.011 | 1,847 | 0 | 0 0 0 0 0 0 1 | 0.019 | 2,341 | 0.30 0.65 1.21 1.64 1.92 2.12 2.19 |

What the report shows:

- **Whole view.** No pixel is outside the band on any fixture at either τ, and no level needs more than 1 pixel.
- **View centre.** The torus at 8 px, level 7, needs 11 pixels, so 5 pixels fall outside its band of 9. Elsewhere it needs at most 2.
- **Comparison.** Whole view has the lower mean difference on every row, and 1.3 to 2.5 times fewer pixels over 8/255.

**Why both sides.** Drawn one-sided, as the engine draws by default, this picture flagged the ridge at level 1 in both modes: 1 pixel at τ = 1 and 14 at τ = 8 in whole view. A CPU copy of the page's corner pose reproduces those counts exactly: the same camera, the 4× MSAA sample positions, and back faces culled as the page's one-sided material culls them. It gives 1 and 14, and 38 under `nocorner`, as the page did. For each such pixel it takes the cut triangle that covers it, a point on that triangle under the pixel, and the nearest point of the full mesh. The point is under the pixel centre when the triangle covers the centre; otherwise it is under the triangle's covered sample nearest the centre. At τ = 1 the triangle does not cover the centre, and the centre's ray meets the triangle's plane outside the triangle, 2.55 errors from the full mesh: that is a point of no drawn triangle.

- **Facing.** Every such pixel is drawn by a cut triangle facing the eye: triangle 6121 for 14 of the 15, and 4397 for one. Its nearest full-mesh point lies on a triangle facing away, which the page culls.
- **The two triangles.** Neither has an edge on the cut's open border. Over 861 points each, 6121 stays within 0.83 of the error from the source, and 4397 within 0.30.
- **Distance.** The screen distance between the two points is 0.018 px at τ = 1, and 0.04 to 2.46 px (at most 0.31 τ) at τ = 8. The 3D distance is 0.03 of the level's error at τ = 1 and 0.01 to 0.77 of it at τ = 8.
- **Coverage.** The full mesh drawn with both sides covers every one of those pixels. Drawn one-sided, its nearest covered pixel is 4 px away at τ = 1 and 12 to 16 px away at τ = 8.

So no point moved more than τ; the band was wrong for an open sheet seen from behind.

- **One-sided.** Such a sheet covers only its faces turned to the eye, and the band is grown from that coverage, whose border follows the triangles' facing. A coarser triangle can face the eye where the finer triangles a few hundredths of the error away face from it, and no error bounds a normal.
- **Closed meshes.** A closed mesh has no such border: its back faces lie behind its front faces, so its coverage is its outline either way.
- **Both sides.** The copy finds no pixel off the band on the ridge at either τ.
- **Close up.** A copy of the close-up comparison, on the CPU and for the two open fixtures, gives 0 extra pixels both sides, for the cuts and the hand-made levels. One-sided it gives:
  - ridge hand-made levels: 24, 17, 1 and 2 at levels 1 to 4 (the page measured 23, 17, 2 and 2);
  - ridge cuts: 12, 10 and 5 at levels 1 to 3, as the page measured;
  - tube hand-made levels: 3, 3,667 and 3,123 at levels 5 to 7, as the page measured.

  The tube's hand-made levels 6 and 7 still leave about 80,000 to 92,000 pixels missing both sides: those are their open holes. The page's close-up and path comparisons still draw one-sided, as the engine does by default, so its close-up record keeps these extra pixels; they are not gated.

**A report, not a check.** The `nocorner` fault (whole-view distances without K) puts only the torus at 8 px off the band: 5 pixels, where level 7 needs 11, as view centre already does. Elsewhere it raises the band needed by at most 2 pixels.

- **Why it cannot tell.** At τ = 1, under the fault, the band needed is 0 at every level of all four fixtures, so no band width can catch it there. The cuts' silhouettes move far less than their errors allow. Under the fault the bound at the corner is K · τ, 18 px at τ = 8, and the largest band needed is 11 at one level and 2 elsewhere. A band check cannot tell τ from K · τ when the movement it sees is a small part of either.
- **The gate.** Switch works from the errors and fails under `nocorner` on all 12 runs, so it is the gate of the whole-view promise.

**Cost of the whole-view promise.** This table, the gate and time tables below and the `accepts()` table above come from the default run of the page before the corner became a report; the gate and timing code did not change. Both promises' levels are taken over the same instances, which are placed for whole view. The triangles are counted at the timing camera and summed over the path's cameras. The frame times of the two sets of levels come from the same interleaved rounds: medians of 90 frames, nine rounds of ten.

| Fixture | τ px | Levels | Triangles at the timing camera, whole view / view centre | Frame time ms, whole view / view centre | Time ratio | A/A margin | Triangles over the path, whole view / view centre |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: |
| Ridge | 1 | all | 109,386 / 76,280 (1.43) | 1.59 / 1.50 | 1.059 | 0.03 | 610,669 / 318,359 (1.92) |
| Ridge | 1 | 0–4 | 108,239 / 78,288 (1.38) | 1.45 / 1.49 | 0.976 | 0.03 | 703,435 / 393,562 (1.79) |
| Ridge | 8 | all | 111,690 / 67,059 (1.67) | 1.94 / 1.88 | 1.033 | 0.03 | 569,325 / 279,331 (2.04) |
| Ridge | 8 | 0–4 | 110,543 / 69,067 (1.60) | 2.06 / 1.89 | 1.088 | 0.042 | 670,008 / 368,208 (1.82) |
| Sphere | 1 | all | 118,690 / 87,654 (1.35) | 2.92 / 2.82 | 1.035 | 0.03 | 596,180 / 371,474 (1.60) |
| Sphere | 8 | all | 120,608 / 120,940 (1.00) | 4.84 / 4.92 | 0.985 | 0.036 | 608,190 / 514,526 (1.18) |
| Torus | 1 | all | 119,946 / 76,044 (1.58) | 2.05 / 1.96 | 1.046 | 0.03 | 535,616 / 299,048 (1.79) |
| Torus | 8 | all | 126,196 / 118,558 (1.06) | 3.12 / 3.07 | 1.016 | 0.03 | 506,722 / 375,180 (1.35) |
| Tube | 1 | all | 111,707 / 94,293 (1.18) | 3.04 / 3.01 | 1.011 | 0.03 | 467,839 / 303,342 (1.54) |
| Tube | 1 | 0–5 | 110,558 / 94,436 (1.17) | 3.23 / 3.35 | 0.964 | 0.032 | 538,271 / 382,226 (1.41) |
| Tube | 8 | all | 112,282 / 128,857 (0.87) | 4.33 / 4.27 | 1.015 | 0.03 | 491,617 / 459,296 (1.07) |
| Tube | 8 | 0–5 | 110,558 / 129,000 (0.86) | 4.25 / 4.24 | 1.004 | 0.03 | 553,259 / 602,829 (0.92) |

What the table shows:

- **Triangles.** At 1 px, and on the ridge at both τ, whole view draws 1.17 to 1.67 times the view centre's triangles at the timing camera. At 8 px on the sphere, torus and tube it draws about the same or fewer: 0.86 to 1.06. There the first switch distances fall in the near field (D_1 at 1.0 to 1.2 radii), where `accepts()` is the stricter rule. Over the path whole view draws 1.07 to 2.04 times as many, except the tube's levels 0–5 at 8 px (0.92).
- **Frame time.** In this run whole view is slower beyond the row's A/A margin on five of twelve rows, by 3.3% to 8.8%: the ridge at 1 px over all levels, the ridge at 8 px both ways, and the sphere and torus at 1 px. It is faster beyond the margin on one row (the tube at 1 px, levels 0–5, by 3.6%).
- **Second run.** The run of the page as committed (load 32 rising to 145) is slower beyond the margin on four rows: the ridge at 8 px both ways (1.064 each), the torus at 1 px (1.061) and the ridge at 1 px, levels 0–4 (1.037). It is faster beyond the margin on none.
- **Both runs.** Only three rows are slower beyond the margin in both runs, by 3.3% to 8.8%: the ridge at 8 px both ways and the torus at 1 px. The others move across the margin between runs.
- **Load.** The load average was 43 at the start of the run and 86 at the end, so the times are noisy. The triangle counts are exact.

**Hand-made levels.** Nothing in the engine, its tools or its docs makes discrete levels for a user. So the hand-made levels are the old bench simplifier, `simplify.ts`, run on the whole mesh at each cut's triangle count (`hand.ts`, called as `quality/old.ts` calls it). It keeps open-border and seam vertices, so it stops at 576 triangles on the ridge for cuts of 287 and 144, and at 386 on the tube. On those two fixtures each τ runs twice: over all levels, and over the levels before the first unequal one (ridge 0 to 4, tube 0 to 5), which is the like-for-like row. A count within two triangles is equal, since `simplify()` removes two a collapse.

**Gate.** The cuts must beat the hand-made levels against the full mesh: a lower mean difference, and no more pixels over 8/255. Coverage outside the silhouette band, ceil(the largest projected error drawn) + 1 pixels wide, is reported as missing plus extra. The frame time of the cuts may be at most 1 + m times the hand-made levels', where m is the larger of 0.03 and twice the deviation from 1 of a second hand-made run against the first (A/A).

Frame time is the median of 90 frames per set (nine interleaved rounds), each frame alone inside an `EXT_disjoint_timer_query_webgl2` query, after a one-pixel `readPixels` that waits for the GPU. On ANGLE's Metal backend a query around back-to-back frames also counts the queue ahead of it: in a batch of ten, the medians by position grew from 2.5 to 18.75 ms. `gl.finish()` returns before the GPU is done in Chrome, so CPU time around it read 0 to 0.1 ms. The batch clock, ten frames between two `readPixels`, is the cross-check.

The machine was shared and busy: the load average went from 43 to 86 during the default run. Absolute times are noisy; the ratios within a run are the result. Default run, whole-view promise:

| Fixture | τ px | Levels | Triangles, cuts / hand-made | Mean difference | PSNR dB | Pixels over 8/255 | Off outside the band | Frame time, cuts / hand-made (A/A) | Result |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Ridge | 1 | 0–4 | 108,239 / 108,234 | 0.009 / 0.010 | 55.8 / 55.5 | 4,439 / 6,153 | 0 / 0 | 1.015 (0.995, margin 0.03) | **Pass** |
| Ridge | 1 | all 7, 5 and 6 unequal | 109,386 / 111,110 | 0.008 / 0.010 | 55.9 / 55.4 | 4,497 / 5,961 | 0 / 0 | 0.992 (1.006, margin 0.03) | **Pass** |
| Ridge | 8 | 0–4 | 110,543 / 110,538 | 0.228 / 0.298 | 39.3 / 37.8 | 58,507 / 133,167 | 0 / 0 | 1.008 (1.021, margin 0.042) | **Pass** |
| Ridge | 8 | all 7, 5 and 6 unequal | 111,690 / 113,414 | 0.203 / 0.262 | 39.7 / 38.2 | 58,680 / 121,703 | 0 / 0 | 0.966 (1.009, margin 0.03) | **Pass** |
| Sphere | 1 | all 7 | 118,690 / 118,690 | 0.008 / 0.020 | 53.9 / 49.7 | 3,111 / 6,543 | 0 / 0 | 0.860 (0.995, margin 0.03) | **Pass** |
| Sphere | 8 | all 7 | 120,608 / 120,608 | 0.069 / 0.165 | 45.0 / 39.5 | 27,710 / 50,620 | 0 / 0 | 0.930 (1.018, margin 0.036) | **Pass** |
| Torus | 1 | all 8 | 119,946 / 119,946 | 0.006 / 0.016 | 55.5 / 50.8 | 2,652 / 6,228 | 0 / 0 | 0.851 (1.015, margin 0.03) | **Pass** |
| Torus | 8 | all 8 | 126,196 / 126,196 | 0.088 / 0.242 | 42.5 / 36.3 | 31,543 / 65,344 | 0 / 0 | 0.910 (1.012, margin 0.03) | **Pass** |
| Tube | 1 | 0–5 | 110,558 / 110,556 | 0.006 / 0.016 | 58.4 / 52.0 | 1,252 / 4,444 | 0 / 0 | 0.949 (0.984, margin 0.032) | **Pass** |
| Tube | 1 | all 8, 6 and 7 unequal | 111,707 / 112,484 | 0.005 / 0.017 | 58.5 / 49.3 | 1,138 / 4,418 | 0 / 14 | 0.989 (1.001, margin 0.03) | **Pass** |
| Tube | 8 | 0–5 | 110,558 / 110,556 | 0.056 / 0.115 | 46.1 / 41.8 | 14,359 / 25,132 | 0 / 0 | 1.004 (0.998, margin 0.03) | **Pass** |
| Tube | 8 | all 8, 6 and 7 unequal | 112,282 / 113,060 | 0.059 / 0.141 | 45.9 / 39.5 | 15,250 / 29,461 | 0 / 516 | 1.005 (0.999, margin 0.03) | **Pass** |

Every gate row passes with the whole-view promise. On four rows the cuts' frame time is above the hand-made levels' by 0.4% to 1.5%, inside the A/A margin, so "no more frame time" holds within the measurement's noise, not strictly. That run passed 54 checks and failed 2: the ridge's corner checks, from the one-sided picture that is now a report drawn with both sides. With `promise=viewCentre` (two rounds, load 77 to 72) that page passed the same 54 and failed the same 2. The page as committed, rerun at load 32 rising to 145, passed all 48 of its checks. It reproduced every image number in this table to within one pixel and passed all 12 time gates.

Earlier runs, with what is now the view-centre conversion:

- The τ sweep (0.25, 1, 8, 64 and 200 px, three rounds of ten timed frames per set) passed the image gate on all 30 rows and the time gate on 28.
- The two time failures were on the ridge: levels 0–4 at 0.25 px, 1.046 against a margin of 0.03, and all levels at 1 px, 1.093 against 0.062. The ridge alone at those two τ, rerun with 15 rounds at load 7 to 8, passed all four rows: levels 0–4 at 0.991 and 0.984, all levels at 0.974 and 0.964, with margins of 0.03 to 0.054.
- At τ = 200 px on the tube, the cuts' mean difference was 0.155 against 0.804 at equal counts.
- On one sweep row, the ridge's levels 0–4 at 200 px, the cuts had the lower mean difference and fewer pixels over 8/255 (1,404,668 against 2,176,249) but the lower PSNR: 23.3 against 23.6 dB. PSNR is reported, not gated.

Absolute times at τ = 1 px, noisy, medians with p10 to p90:

| Fixture | Levels | Full mesh ms | Cuts ms | View-centre cuts ms | Hand-made ms | Batch clock, cuts / hand-made |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| Ridge | all | 1.73 (1.28–2.13) | 1.59 (1.03–2.04) | 1.50 (1.14–2.06) | 1.60 (1.19–1.85) | 1.047 |
| Ridge | 0–4 | 1.48 (1.33–2.20) | 1.45 (1.24–2.17) | 1.49 (1.18–2.17) | 1.43 (1.29–2.18) | 1.000 |
| Sphere | all | 3.90 (3.35–4.44) | 2.92 (2.38–3.25) | 2.82 (2.56–3.33) | 3.40 (3.05–3.87) | 0.911 |
| Torus | all | 3.12 (2.77–3.48) | 2.05 (1.85–2.30) | 1.96 (1.67–2.22) | 2.41 (2.23–2.77) | 0.923 |
| Tube | all | 3.35 (2.40–3.95) | 3.04 (2.45–3.25) | 3.01 (2.73–3.45) | 3.08 (2.89–3.64) | 0.994 |
| Tube | 0–5 | 3.62 (3.27–4.85) | 3.23 (2.96–4.98) | 3.35 (3.00–6.14) | 3.40 (2.93–4.81) | 0.887 |

**The cuts and the levels in use.** Errors are object-space distances; the timing camera is the first path camera.

| Fixture | Radius | Cut triangles and error, from cut 1 | Hand-made triangles | Instances on each level from 0 at the timing camera, whole view, τ = 1 px; 8 px |
| --- | ---: | --- | --- | --- |
| Ridge | 17.259 | 9,211 at 0.116, 4,604 at 0.299, 2,300 at 0.640, 1,149 at 1.17, 287 at 2.16, 144 at 2.99 | 9,210, 4,604, 2,300, 1,148, 576, 576 | 3 3 3 3 4 3 2; 3 3 4 2 4 3 2 |
| Sphere | 1.106 | 10,236 at 0.000741, 5,116 at 0.00237, 2,558 at 0.00649, 640 at 0.0210, 320 at 0.0384, 160 at 0.0726 | 10,236, 5,116, 2,558, 640, 320, 160 | 3 3 3 3 3 4 2; 3 3 3 4 2 4 2 |
| Torus | 1.404 | 9,996 at 0.00112, 4,994 at 0.00409, 2,496 at 0.00852, 1,248 at 0.0202, 624 at 0.0374, 312 at 0.0722, 156 at 0.125 | 9,996, 4,994, 2,496, 1,248, 624, 312, 156 | 3 3 3 3 3 4 3 2; 3 4 2 4 2 4 3 2 |
| Tube | 1.132 | 9,212 at 0.000161, 4,606 at 0.000805, 2,302 at 0.00316, 1,150 at 0.00723, 575 at 0.0131, 287 at 0.0249, 144 at 0.0424 | 9,212, 4,606, 2,302, 1,150, 574, 386, 386 | 3 3 3 4 2 4 3 2; 3 3 3 4 3 3 3 2 |

Close up, each level alone from eight sides at 6 radii, the cut has the lower mean difference at every level of every fixture. The hand-made tube at 386 triangles leaves up to 91,302 pixels open that the full mesh covers, and the torus's at 156 leaves 26; no cut leaves any.

**Checks.** Each check has a deliberate fault (`break=`) that fails it. An unknown fault name stops the page with an error that lists the names, and so does an unknown promise. The `level0`, `crack`, `onecut` and `glerror` rows are from the runs before the promise was added; `switch` was run on the page before the corner became a report, and `nocorner` on the page as committed. The corner picture is a report, not a check (above).

| Check | What it requires | Fault | Fails |
| --- | --- | --- | --- |
| τ = 0 | Level 0 everywhere equals the full mesh: to the bit close up, and pixel for pixel in coverage on the path. | `level0`: cut 0 loses its last cluster | τ = 0 and watertight, on all four fixtures |
| Watertight | Each cut alone, close up, leaves no pixel open that the full mesh covers with every sample, outside the band of its projected error. That band also takes in the open border's sliding. Every level of every fixture has at least 17,000 such pixels to test. | `crack`: past a plane at its clusters' mean x, each cut from 1 takes the finer cut's clusters, deciding per cluster rather than per group | Watertight, on all four fixtures at every level from 1, with 74 to 88,784 pixels open per level and none at level 0 |
| Switch, the gate of the whole-view promise | For both promises, every lod.ts level on the path and on the sweep lies between the levels that promise allows at h and at 1.1 h, computed from the errors. | `switch`: both promises' thresholds halve per level, whatever the errors. `nocorner`: the whole-view distances without K | Switch, on all 12 runs under each fault. With `switch`, 150 to 376 path samples and 739 to 1,564 of 1,602 sweep samples fall outside; with `nocorner`, 93 to 166 and 447 to 728 |
| Levels | At least two cuts, and a hand-made level for each cut from 1. | `onecut`: the cut list ends after cut 0 | Levels, on all four fixtures |
| Every level drawn | At least two cuts, and every level drawn somewhere on the path. | `switch` | Every level drawn, on 9 of the 12 runs; the ridge's levels 0–4 at 8 px and the sphere and torus at 1 px still draw every level |
| GL errors | `gl.getError()` after the pixels and two settle draws 100 ms apart reports nothing. | `glerror`: an invalid call before the first settle draw | GL errors, on all 12 runs |

On the path τ = 0 compares the colour too, to the bit, with a second mesh built from the full mesh's own arrays, the copy, as the control. The first runs spawned each instance's meshes in turn. There the copy differed from the full mesh on the sphere's path by 57 summed over the channels, at most 11 of 255, and cut 0 by the same; on the tube cut 0 differed by 10, at most 4, and the copy did not. Those pixels lie where two instances interpenetrate (on the sphere, the two nearest): the two surfaces are at exactly equal depth there, and each sample goes to the instance later in its mesh's instanced draw. The engine does not fix that order, and a spawn moves the instances of the meshes listed after it, so each mesh's draw held the instances in another order. The page now spawns mesh by mesh, the solo instance first, so every mesh's draw lists them in one order, and the copy and cut 0 equal the full mesh on all four paths. `break=interleave` spawns as the first runs did and fails τ = 0 on the sphere and the tube. The table above was measured in the first order. The new order changes only pixels over 8/255 at the precision shown, by 1 to 3: the cuts' on the sphere 8,825 at τ = 1 px (was 8,828) and 50,320 at 8 px (50,319), on the torus 60,672 at 8 px (60,670), and on the tube 3,411 at 1 px over all levels (3,410), 24,788 and the hand-made levels' 222,950 at 8 px over all levels (24,790 and 222,951), 23,415 and 79,773 at 8 px over levels 0–5 (23,417 and 79,774).
