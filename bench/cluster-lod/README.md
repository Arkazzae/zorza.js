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
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/webgl2.html --size 1920x1080 --frames 2 --timeout 900 \
  --url-params "keep=1"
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

`webgl2.html` runs the engine's WebGL 2 backend (here ANGLE on Metal, Apple M5) at 1920 × 1080 with 4× MSAA (tier medium). It draws the fixed-error cuts of `cuts.ts` as ordinary meshes and lets the engine's discrete LOD, `src/scene/lod.ts`, pick each instance's cut. For each fixture and τ it places instances three to a level, spread over each level's band of distances, and walks a camera back along a path. At each path camera it draws the full mesh, the cuts and the hand-made levels; one `LodState` picks the level for both sets, so every instance draws the same level index in both.

**What lod.ts takes.** lod.ts switches on a sphere's projected height, h = H / tan(fov/2) · r / √(d² − r²), which depends only on the centre's distance d, against two thresholds per level (`switchUp`, and `switchDown` below it for hysteresis). C4's `accepts()` takes a cut whose error e projects to at most τ: e / c · P · √(1 + ρ²) ≤ τ, with c = depth − r the nearest depth, P = H / (2 tan(fov/2)) and ρ = (off-axis distance + r) / c. That depends on where the sphere is in the view, and τ = 0 has no finite threshold, so lod.ts cannot express C4 exactly. `switch.ts` converts on the view axis:

- D_k is the distance at which cut k's error projects to exactly τ on the axis: c = D_k − r solves τ²c⁴ − e_k²P²c² − e_k²P²r² = 0, and is at least the near plane.
- `switchUp[k − 1]` is lod.ts's own height at D_k, and `switchDown[k − 1]` is that over 1.1.
- On the axis lod.ts then never draws a coarser cut than `accepts()` allows, and at most the 1.1 band finer. Off the axis `accepts()` is stricter and lod.ts is not, so lod.ts switches to a coarser cut earlier there.
- τ = 0 cannot be given to lod.ts. With no finite switch distance, every instance stays at level 0.

The page measures how far lod.ts's level strays from `accepts()` over the path's instances and over a sweep along the axis, out and back (801 steps per fixture). Each sphere is also moved, at its distance, to the view's centre, top edge, side edge and corner, where `accepts()` is stricter. "Coarser" counts samples where lod.ts drew a coarser cut than `accepts()` allows. Its worst is that cut's projected error by C4's measure, over τ, left out where the moved sphere reaches the near plane and `accepts()` takes level 0. "Finer" counts samples where lod.ts kept a finer cut than needed; the last column is the smallest projected error, over τ, of a cut it left unused. "As placed" pools the path's instances, which stand across the view, with the sweep's spheres on the axis. Default run, four fixtures; the sweep run below gave the same rows at τ = 1 and 8 px:

| τ px | Sphere at | Samples | lod.ts coarser | at the near plane | worst, error / τ | levels | lod.ts finer | levels | unused cut, at least error / τ |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | as placed | 3,924 | 23 | 0 | 1.60 | 1 | 254 | 1 | 0.75 |
| 1 | view centre | 3,924 | 0 | 0 | – | – | 287 | 1 | 0.75 |
| 1 | top edge | 3,924 | 1,305 | 0 | 4.69 | 1 | 0 | – | – |
| 1 | side edge | 3,924 | 3,168 | 2 | 573.58 | 2 | 0 | – | – |
| 1 | corner | 3,924 | 3,355 | 14 | 550.83 | 2 | 0 | – | – |
| 8 | as placed | 3,924 | 175 | 15 | 64.04 | 2 | 292 | 1 | 0.70 |
| 8 | view centre | 3,924 | 0 | 0 | – | – | 417 | 1 | 0.70 |
| 8 | top edge | 3,924 | 2,208 | 6 | 51.08 | 2 | 0 | – | – |
| 8 | side edge | 3,924 | 3,656 | 127 | 418.63 | 3 | 0 | – | – |
| 8 | corner | 3,924 | 3,664 | 205 | 463.49 | 3 | 0 | – | – |

At the view's centre lod.ts is never coarser than `accepts()`, at any τ from 0.25 to 200 px in the sweep run, and at most one level finer, where the cut it left unused projects to at least 0.69 τ. Off the axis lod.ts switches to a coarser cut earlier, and by more the nearer the switch distances are. A far-field bound for the corner is 1 + tan²(fov/2) · (1 + aspect²) = 2.24 times τ, but the switch distances here are close. D_1 to D_K, in radii:

| Fixture | τ = 1 px | τ = 8 px |
| --- | --- | --- |
| Ridge | 7.7, 18.2, 37.7, 68.1, 124.8, 172.4 | 2.1, 3.3, 5.7, 9.4, 16.5, 22.4 |
| Sphere | 2, 3.3, 6.9, 19.8, 35.4, 65.9 | 1.3, 1.5, 2, 3.5, 5.4, 9.2 |
| Torus | 2.1, 4, 7.1, 15.2, 27.3, 51.8, 88.9 | 1.3, 1.7, 2, 3, 4.4, 7.4, 12 |
| Tube | 1.4, 2, 3.9, 7.4, 12.4, 22.7, 38 | 1.1, 1.3, 1.6, 2.1, 2.7, 3.9, 5.7 |

At the nearest of these distances, a sphere moved to the side edge or the corner has its nearest point a fraction of its radius in front of the eye. C4's measure divides by that point's depth twice, once for the error and once in the radial term, so the worst ratio is set by how near the point gets: 574 τ at τ = 1 px, two levels, and up to 908 τ, five levels, at 64 px in the sweep. Where it reaches the near plane `accepts()` takes level 0 and the ratio has no finite value; those samples are counted apart. The instances as placed reach 1.60 τ at τ = 1 px, 64 τ at 8 px and 330 τ at 64 px. So the measured worst is the answer, not the bound: for near objects off the axis, a height that depends only on distance cannot express C4.

**Hand-made levels.** Nothing in the engine, its tools or its docs makes discrete levels for a user. So the hand-made levels are the old bench simplifier, `simplify.ts`, run on the whole mesh at each cut's triangle count (`hand.ts`, called as `quality/old.ts` calls it). It keeps open-border and seam vertices, so it stops at 576 triangles on the ridge for cuts of 287 and 144, and at 386 on the tube. On those two fixtures each τ runs twice: over all levels, and over the levels before the first unequal one (ridge 0 to 4, tube 0 to 5), which is the like-for-like row. A count within two triangles is equal, since `simplify()` removes two a collapse.

**Gate.** The cuts must beat the hand-made levels against the full mesh: a lower mean difference, and no more pixels over 8/255. Coverage outside the silhouette band, ceil(the largest projected error drawn) + 1 pixels wide, is reported as missing plus extra. The frame time of the cuts may be at most 1 + m times the hand-made levels', where m is the larger of 0.03 and twice the deviation from 1 of a second hand-made run against the first (A/A).

Frame time is the median of 90 frames per set (nine interleaved rounds), each frame alone inside an `EXT_disjoint_timer_query_webgl2` query, after a one-pixel `readPixels` that waits for the GPU. On ANGLE's Metal backend a query around back-to-back frames also counts the queue ahead of it: in a batch of ten, the medians by position grew from 2.5 to 18.75 ms. `gl.finish()` returns before the GPU is done in Chrome, so CPU time around it read 0 to 0.1 ms. The batch clock, ten frames between two `readPixels`, is the cross-check.

The machine was shared and busy: the load average went from 15 to 36 during the default run and from 36 to 25 during the sweep. Absolute times are noisy; the ratios within a run are the result.

| Fixture | τ px | Levels | Triangles, cuts / hand-made | Mean difference | PSNR dB | Pixels over 8/255 | Off outside the band | Frame time, cuts / hand-made (A/A) | Result |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| Ridge | 1 | 0–4 | 108,239 / 108,234 | 0.034 / 0.041 | 49.3 / 48.3 | 12,905 / 20,696 | 0 / 0 | 0.970 (0.972, margin 0.056) | **Pass** |
| Ridge | 1 | all 7, 5 and 6 unequal | 109,386 / 111,110 | 0.029 / 0.035 | 49.8 / 48.4 | 12,424 / 18,495 | 0 / 0 | 0.985 (0.986, margin 0.03) | **Pass** |
| Ridge | 8 | 0–4 | 110,543 / 110,538 | 0.586 / 0.792 | 34.5 / 33.2 | 151,521 / 379,039 | 0 / 12 | 1.002 (0.990, margin 0.03) | **Pass** |
| Ridge | 8 | all 7, 5 and 6 unequal | 112,841 / 114,566 | 0.536 / 0.723 | 34.7 / 33.3 | 153,411 / 356,771 | 0 / 9 | 0.977 (0.973, margin 0.054) | **Pass** |
| Sphere | 1 | all 7 | 118,690 / 118,690 | 0.021 / 0.051 | 49.9 / 45.7 | 8,828 / 17,924 | 0 / 0 | 0.895 (1.007, margin 0.03) | **Pass** |
| Sphere | 8 | all 7 | 136,292 / 136,292 | 0.140 / 0.366 | 40.5 / 34.9 | 50,319 / 103,576 | 0 / 0 | 0.930 (1.010, margin 0.03) | **Pass** |
| Torus | 1 | all 8 | 119,946 / 119,946 | 0.018 / 0.045 | 50.7 / 45.5 | 7,271 / 15,150 | 0 / 0 | 0.895 (1.000, margin 0.03) | **Pass** |
| Torus | 8 | all 8 | 139,322 / 139,322 | 0.196 / 0.652 | 37.7 / 30.6 | 60,670 / 148,468 | 0 / 18 | 0.967 (1.010, margin 0.03) | **Pass** |
| Tube | 1 | 0–5 | 110,558 / 110,556 | 0.014 / 0.045 | 53.8 / 47.1 | 3,630 / 13,025 | 0 / 0 | 1.001 (1.018, margin 0.036) | **Pass** |
| Tube | 1 | all 8, 6 and 7 unequal | 111,707 / 112,484 | 0.013 / 0.050 | 54.1 / 44.1 | 3,410 / 13,154 | 0 / 298 | 1.002 (0.992, margin 0.03) | **Pass** |
| Tube | 8 | 0–5 | 117,468 / 117,466 | 0.091 / 0.312 | 43.7 / 36.3 | 23,417 / 79,774 | 0 / 0 | 0.945 (1.016, margin 0.032) | **Pass** |
| Tube | 8 | all 8, 6 and 7 unequal | 119,192 / 119,970 | 0.100 / 0.657 | 43.2 / 31.6 | 24,790 / 222,951 | 0 / 12,881 | 1.008 (1.024, margin 0.048) | **Pass** |

Every row passes. On four rows the cuts' frame time is above the hand-made levels' by 0.1% to 0.8%, inside the A/A margin, so "no more frame time" holds within the measurement's noise, not strictly. The τ sweep (0.25, 1, 8, 64 and 200 px, three rounds of ten timed frames per set) passed the image gate on all 30 rows and the time gate on 28. The two that failed are on the ridge: levels 0–4 at 0.25 px, 1.046 against a margin of 0.03, and all levels at 1 px, 1.093 against 0.062. The ridge alone at those two τ, rerun with 15 rounds at load 7 to 8, passed all four rows: levels 0–4 at 0.991 and 0.984, all levels at 0.974 and 0.964, with margins of 0.03 to 0.054. At τ = 200 px on the tube the cuts' mean difference is 0.155 against 0.804 at equal counts. On one sweep row, the ridge's levels 0–4 at 200 px, the cuts have the lower mean difference and fewer pixels over 8/255 (1,404,668 against 2,176,249) but the lower PSNR, 23.3 against 23.6 dB; PSNR is reported, not gated.

Absolute times at τ = 1 px, noisy, medians with p10 to p90:

| Fixture | Levels | Full mesh ms | Cuts ms | Hand-made ms | Batch clock, cuts / hand-made |
| --- | --- | ---: | ---: | ---: | ---: |
| Ridge | all | 1.49 (1.37–2.13) | 1.30 (1.21–1.67) | 1.32 (1.20–1.53) | 0.986 |
| Ridge | 0–4 | 1.43 (1.22–2.06) | 1.29 (1.14–1.55) | 1.33 (1.20–1.45) | 0.953 |
| Sphere | all | 4.68 (4.29–5.11) | 3.66 (3.26–3.93) | 4.09 (3.74–4.40) | 0.957 |
| Torus | all | 3.66 (3.42–4.22) | 2.63 (2.36–3.17) | 2.94 (2.46–3.23) | 0.989 |
| Tube | all | 4.00 (3.39–6.38) | 3.43 (3.02–6.03) | 3.42 (3.10–4.12) | 1.025 |
| Tube | 0–5 | 3.81 (3.38–4.51) | 3.40 (2.74–4.46) | 3.39 (3.09–4.63) | 1.019 |

**The cuts and the levels in use.** Errors are object-space distances; the timing camera is the first path camera.

| Fixture | Radius | Cut triangles and error, from cut 1 | Hand-made triangles | Instances on each level from 0 at the timing camera, τ = 1 px; 8 px |
| --- | ---: | --- | --- | --- |
| Ridge | 17.259 | 9,211 at 0.116, 4,604 at 0.299, 2,300 at 0.640, 1,149 at 1.17, 287 at 2.16, 144 at 2.99 | 9,210, 4,604, 2,300, 1,148, 576, 576 | 3 3 3 3 4 3 2; 3 3 4 3 3 3 2 |
| Sphere | 1.106 | 10,236 at 0.000741, 5,116 at 0.00237, 2,558 at 0.00649, 640 at 0.0210, 320 at 0.0384, 160 at 0.0726 | 10,236, 5,116, 2,558, 640, 320, 160 | 3 3 3 3 3 4 2; 4 3 2 4 3 3 2 |
| Torus | 1.404 | 9,996 at 0.00112, 4,994 at 0.00409, 2,496 at 0.00852, 1,248 at 0.0202, 624 at 0.0374, 312 at 0.0722, 156 at 0.125 | 9,996, 4,994, 2,496, 1,248, 624, 312, 156 | 3 3 3 3 3 4 3 2; 4 3 3 3 3 3 3 2 |
| Tube | 1.132 | 9,212 at 0.000161, 4,606 at 0.000805, 2,302 at 0.00316, 1,150 at 0.00723, 575 at 0.0131, 287 at 0.0249, 144 at 0.0424 | 9,212, 4,606, 2,302, 1,150, 574, 386, 386 | 3 3 3 4 2 4 3 2; 3 4 3 3 3 3 3 2 |

Close up, each level alone from eight sides at 6 radii, the cut has the lower mean difference at every level of every fixture. The hand-made tube at 386 triangles leaves up to 91,302 pixels open that the full mesh covers, and the torus's at 156 leaves 26; no cut leaves any.

**Checks.** Each has a deliberate fault (`break=`) that fails it. An unknown name stops the page with an error that lists the names.

| Check | What it requires | Fault | Fails |
| --- | --- | --- | --- |
| τ = 0 | Level 0 everywhere equals the full mesh: to the bit close up, and pixel for pixel in coverage on the path. | `level0`: cut 0 loses its last cluster | τ = 0 and watertight, on all four fixtures |
| Watertight | Each cut alone, close up, leaves no pixel open that the full mesh covers with every sample, outside the band of its projected error, which also takes in the open border's sliding. Every level of every fixture has at least 17,000 such pixels to test. | `crack`: past a plane at its clusters' mean x, each cut from 1 takes the finer cut's clusters, deciding per cluster rather than per group | Watertight, on all four fixtures at every level from 1, with 74 to 88,784 pixels open per level and none at level 0 |
| Switch | Every lod.ts level on the path and on the sweep lies between the on-axis `accepts()` levels at h and at 1.1 h, computed from the errors. | `switch`: thresholds that halve per level, whatever the errors | Switch, on all 12 runs |
| Levels | At least two cuts, and a hand-made level for each cut from 1. | `onecut`: the cut list ends after cut 0 | Levels, on all four fixtures |
| Every level drawn | At least two cuts, and every level drawn somewhere on the path. | `switch` | Every level drawn, on all 12 runs |
| GL errors | `gl.getError()` after the pixels and two settle draws 100 ms apart reports nothing. | `glerror`: an invalid call before the first settle draw | GL errors, on all 12 runs |

On the path the colour of level 0 is not compared, because the engine draws two meshes of the same bytes apart at a few pixels of far instances. A second mesh built from the full mesh's own arrays differs from it on the sphere's path by 57 summed over the channels, at most 11 of 255; on the tube a mesh of the source's bytes and order, taken from the DAG's arrays, differs by 10, at most 4, where the copy does not. Close up both are exact.
