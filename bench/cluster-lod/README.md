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

```sh
node tools/build.ts --out .shots/clod-gpu-dist
node bench/cluster-lod/gpu/prepare.ts .shots/clod-gpu-dist
export CHROME_FLAGS=--enable-webgpu-developer-features
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/parity.html --size 256x256 --frames 2 --timeout 180
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 960x540 --frames 2 --timeout 900 \
  --url-params "run=check&cameras=210"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 1920x1080 --frames 2 --timeout 900 \
  --url-params "run=time&msaa=4"
node tools/shot.ts --root .shots/clod-gpu-dist --page bench/cluster-lod/gpu/page.html --size 1920x1080 --frames 2 --timeout 900 \
  --url-params "run=time&msaa=4&fixture=terrain&layout=terrain"
```

The developer-features flag removes Chrome's 100 µs rounding of timestamps. Add `msaa=1` for one sample, and `clusterCull=0` to turn off (c)'s per-cluster frustum test. `break=` sets a deliberate fault. An unknown name, or a fault whose line no longer occurs exactly once in its shader, stops the page with an error. Every fault fails a check:

| Fault | Check that fails |
| --- | --- |
| `decode`, `lastTriangle` | τ = 0 equals (a) |
| `parentTau` | cracks |
| `shortcut`, `radial` | cull parity |
| `nogrow` | overflow recovery |
| `validation` | GPU error count |

### One run

**Setup.**
- Apple M5 (Metal 3), headless Chrome 158, 1920 × 1080, τ = 1 px.
- Fixture `field`: a 1,000,000-triangle bumpy torus. There are 100 instances in a 10 × 10 grid 3.2 apart, and every tenth one turns.
- The source triangles in the frustum outnumber the output pixels 48 to 1.
- Each mode ran 120 frames: three rounds of 40, interleaved between modes, with no two frames overlapping.
- Times are medians of timestamp-query GPU time, with p10 to p90 in brackets. No timestamp was rounded to 100 µs at 4× MSAA, and 1 of 960 was at one sample.
- The machine was shared. The load average was 9 to 12 when the runs started, and desktop Chrome and Brave processes used up to 18% of a core. No other headless Chrome was seen.

| Mode | Triangles submitted / drawn | Draws | 4× MSAA ms | 1 sample ms |
| --- | ---: | ---: | ---: | ---: |
| (a) full | 100,000,000 | 1 | 31.12 (30.73–32.31) | 28.44 (28.18–30.65) |
| (b) levels | 60,479,192 | 3 | 19.50 (18.79–20.78) | 16.08 (15.75–16.78) |
| (c) cluster | 42,471,616 / 36,481,567 | 2 | 31.45 (30.62–32.41) | 26.05 (25.63–27.07) |
| (c) cull pass | | | 0.168 (0.167–0.172) | 0.167 (0.167–0.179) |

(c) submits 331,810 cluster instances, so 14% of its triangle slots are collapsed padding.

An earlier 4× MSAA run with other GPU work on the machine was slower overall: 47.70, 27.21 and 45.72 ms. The ratios between modes were within 6% of this run.

**Gates.**

| Gate | Result |
| --- | --- |
| No `mapAsync` on the frame path | **Pass**, reading C6 as no map that the frame waits for, because C6 asks for a delayed read. The only maps were the runtime's un-awaited stats reads, one per cluster frame. |
| One draw per bucket | **Pass**, 2 draws for 2 buckets. |
| Cull pass at most 0.5 ms | **Pass**, 0.168 ms. |
| (c) at most half of (a) | **Fails.** (c) is 1.01 × (a) at 4× MSAA and 0.92 × at one sample. |
| (c) below (b) | **Fails.** (c) is 1.61 × (b) at 4× MSAA and 1.62 × at one sample. |

**Why (c) is slow.** A triangle slot in (c) costs about twice a triangle in (a). The diagnostic (f) draws the triangles of (a) without an index buffer, through the same vertex stage as (a). At τ = 0 and one sample:

| Mode | Triangles | ms |
| --- | ---: | ---: |
| (a) | 100,000,000 | 29.46 |
| (f) | 100,000,000 | 60.28 |
| (c) | 100,675,520 slots | 59.47 |

So the cost is the three unshared vertex runs per triangle that a 384-vertex instance has by construction. The pulling itself adds nothing.

**Why the cut is large.** The builder's group error is the longest collapse distance. The first cut halves the triangles at error 0.0132, twice the source's mean edge length of 0.0065. At τ = 1 px that keeps edges below a pixel: 36.5 million triangles for 0.86 million covered pixels.

**At τ = 4 px** (not the gate, 4× MSAA):

| Mode | Triangles | ms |
| --- | ---: | ---: |
| (a) | 100,000,000 | 32.63 |
| (b) | 19,172,152 | 7.17 |
| (c) | 9,849,585 drawn (12,074,176 slots) | 11.13 |

(c) takes 0.34 × the time of (a) but 1.55 × that of (b). A tighter builder error would shrink (b) as much as (c), because both use the same errors. (c) submits 0.70 × the triangles of (b) at τ = 1 px and 0.63 × at τ = 4 px, at about twice the cost per triangle. Beating (b) needs shared vertices in the draw, which is a change to C6.

**Image difference against (a).** The comparison used three frames of the path and RGB channels. A one-pixel band around the silhouette of (a) was excluded from the coverage comparison.

| Comparison | 4× MSAA mean difference (of 255) | 4× MSAA PSNR | 1 sample mean difference | 1 sample PSNR |
| --- | ---: | ---: | ---: | ---: |
| (c) against (a) | 0.103–0.111 | 50.7–50.9 dB | 0.053–0.058 | 52.1–53.4 dB |
| (b) against (a) | 0.047–0.052 | 53.8–54.2 dB | 0.020–0.022 | 55.5–57.6 dB |

Neither mode left a pixel uncovered, or covered an extra one, outside the band. (b) is closer to (a) because it picks a level for the nearest point of the whole instance.

**Correctness** (`run=check`, 960 × 540, four instances, both buckets):
- At τ = 0, (c) is bit-identical to (a) at one sample and at 4× MSAA, at 4 cameras.
- At 210 random cameras with τ from 0.3 to 1 px, 207 of which saw geometry, (c) leaves no pixel of (a) uncovered and covers none extra outside the band. At the median camera the cut held 38% of the four instances' source triangles.
- The cull matches the TypeScript selector with culling off: 40 cameras, 160 instances, 68 of them on the coarse shortcut and 465,662 pairs, with no difference.
- A 32-pair capacity overflows on frame 0 and grows to 20,096. From frame 1 the image equals a run with ample capacity. The case waits for each frame's work to finish, so the delayed read lands before the next frame. A loop that does not wait recovers a few frames later.
- The GPU error count is 0, read after two more draws 100 ms apart.

**Sizes.**
- The `field` pool takes 28,694,916 bytes, against 28,000,000 for the source at 32 bytes a vertex and 12 a triangle.
- At the timing camera the visible list takes 2 × 379,616 × 8 bytes and the per-group accept bits 437,600 bytes.

**Not built.** Shadow views, the stock forward material and the present pilot's number are not in this pilot. Mode (b) uses the fixed-error cuts, not `src/scene/lod.ts`.

### One large mesh

This is a measurement for the record, not a gate.

**Setup.**
- Fixture `terrain` (`gpu/terrain.ts`): 999,698 triangles, 707 × 707 squares of 1 m, with hills from 6 m to 320 m in wavelength.
- One instance. The camera walks along the diagonal at 0.5 m a frame, its eye 3 m (three squares) above the ground and the target on the ground 150 m ahead.
- Near plane 0.05 m. 1920 × 1080, τ = 1 px. Same protocol and machine as above: three interleaved rounds of 40 frames per mode, timestamp medians with p10 to p90 in brackets, a shared machine at load 4 to 8.

The camera is inside the mesh's sphere, so the one level that (b) picks for the whole mesh from its nearest point is the finest by construction. That makes (b) the same draw as (a).

| (c) cluster test | Samples | (a) ms | (c) ms | (c) cull ms | (c) triangles drawn / slots |
| --- | ---: | ---: | ---: | ---: | ---: |
| on | 4 | 0.895 (0.829–0.985) | 1.778 (1.638–2.209) | 0.029 | 816,107 / 859,392 |
| on | 1 | 0.592 (0.561–0.948) | 1.303 (1.070–1.930) | 0.028 | 816,107 / 859,392 |
| off | 4 | 1.219 (1.133–1.341) | 2.663 (2.505–2.859) | 0.036 | 999,698 / 1,053,312 |
| off | 1 | 0.906 (0.850–1.195) | 1.996 (1.914–2.858) | 0.036 | 999,698 / 1,053,312 |

Absolute times vary up to 50% between runs under this load. Within a run, (c) takes 1.99 to 2.20 times as long as (a).

At τ = 1 px today's builder gives this mesh no LOD at all. With the cluster test off, (c) draws every source triangle. Its image equals (a) to the bit, so the 18% that (c) saves with the test on is frustum culling alone.

The reason is the builder's error. The first cut's error is 2.27 m, 2.3 squares, and at 988 pixels per unit of depth it projects to 1 px only beyond 2,244 m, three times the terrain's width.

At τ = 4 px (4× MSAA), (c) draws 619,709 triangles with the cluster test on and 803,300 with it off. It still takes 1.73 times as long as (a): 2.216 against 1.284 ms. Its image differs from (a) by 0.003 to 0.008 of 255 on average, and no pixel is lost or gained outside the band.

This is the case per-instance levels cannot serve. It needs a tighter group error before it can show what the cluster path saves. The C6 draw scheme, with no vertex sharing, also pays twice per triangle here.
