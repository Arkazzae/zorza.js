# Cluster LOD in 0.7.2

Cluster LOD stays a benchmark in 0.7.2. Nothing in the package or the renderer depends on it, and no scene option turns it on. This note says what [`bench/cluster-lod`](../../bench/cluster-lod/README.md) holds for this release and what it measured. The benchmark's README has the commands, the method and every table.

## What the benchmark builds

- **A hierarchy of clusters and groups** (`dag/build.ts`). Clusters hold up to 128 triangles. Each level groups 8 to 32 adjacent clusters, locks only each group's outer border, halves the group and splits the result into new clusters. Borders are found again at every level, so a border locked at one level can collapse at the next. A group that keeps more than 85% of its triangles stops, and its clusters stay drawable at any distance. The 18,432-triangle ridge reduces level by level to a 144-triangle root. The 100,000-triangle torus builds in 1,080 ms, median of five, against 1,636 ms with the earlier simplifier. See [Cluster DAG](../../bench/cluster-lod/README.md#cluster-dag).
- **A quadric simplifier of the benchmark's own** (`dag/simplify.ts`). It collapses edges in order of quadric error, with a normal and a UV term per wedge, and refuses collapses that change topology, flip triangles or fold UVs. A group's own error bounds the two-sided distance between its input and output triangles, and a group's error adds the largest error below it, so every cut lies within the largest error of the groups that made its clusters. Measured densely on the ridge, sphere and torus, the own bound is 1.00 to 1.29 times the measured distance of each group. The [comparison with meshoptimizer](../../bench/cluster-lod/README.md#simplifier-quality) at equal triangle counts is in the repository; its recorded table is for the earlier simplifier.
- **A WebGPU pilot** (`gpu/`). A compute pass culls instances, groups and clusters, appends to buckets with atomics and issues one `drawIndirect` per bucket, at 384 vertices per cluster instance. The frame never waits for a map; a stats read mapped a few frames later grows the capacity. `gpu/parity.html` checks that the WGSL rule selects what the TypeScript selector selects for 1,000 seeded cameras per fixture, outside a band of 0.01% around τ. At `645b9e6d`, on the hierarchy as built before the quadric simplifier, the ridge, sphere and torus agreed on every group and cluster outside the band.
- **Fixed-error cuts on WebGL 2** (`gpu/webgl2.html`). The hierarchy's cuts are written as ordinary meshes and drawn through the engine's discrete LOD, `src/scene/lod.ts`. `gpu/switch.ts` turns a cut's error and τ into discrete LOD thresholds. The default `wholeView` mode uses the visible-corner bound. The `viewCentre` mode uses the axis bound.

## What it measured

Apple M5 (Metal 3), headless Chrome 158, 1920 × 1080, τ = 1 px, on a shared and busy machine. Absolute times are noisy; ratios within a run are the result.

| Case | Result | Details |
| --- | --- | --- |
| WebGPU, 100 instances of a 1,000,000-triangle torus, 4× MSAA | The cluster path took 2.37 ms of GPU time against 37.92 ms for the full mesh, 0.063 times, and 1.45 ms for per-instance fixed cuts, 1.63 times. Its cull took 0.132 ms. Over three runs it took 1.63 to 1.73 times the fixed cuts. | [One run](../../bench/cluster-lod/README.md#one-run) |
| WebGPU, one 999,698-triangle terrain with the camera inside its bound | The cluster path took 0.81 to 1.09 times the full mesh at τ = 1 px under heavy load, and 0.55 times at τ = 4 px. Per-instance levels can only draw the full mesh here. | [One large mesh](../../bench/cluster-lod/README.md#one-large-mesh) |
| WebGPU correctness | At τ = 0 the cluster path is bit-identical to the full mesh at one sample and at 4× MSAA. At 210 random cameras it leaves no pixel of the full mesh uncovered outside the error band. Every deliberate fault the page offers fails a check. | [One run](../../bench/cluster-lod/README.md#one-run) |
| WebGL 2, four fixtures at τ = 1 and 8 px, 4× MSAA | The cuts beat hand-made levels of equal triangle count against the full mesh, with a lower mean difference and fewer pixels over 8/255, on all 12 rows, and stayed within the A/A margin on frame time. A sweep over τ from 0.25 to 200 px passed the image gate on 30 of 30 rows and the time gate on 28; both failures passed on a quieter rerun. | [WebGL 2 cuts](../../bench/cluster-lod/README.md#c7-on-webgl-2) |

**Not met.** The WebGPU cluster path does not beat per-instance fixed cuts. A 384-vertex cluster instance shares no vertices, so a triangle slot costs about 2.4 times an indexed triangle of the fixed cuts. Beating them needs shared vertices in the draw, which moves to the next release with streaming.

## Limits

- Benchmark only: no pack section, renderer option or public API.
- The hierarchy is fully resident. Streaming is deferred.
- The WebGPU pilot has no shadow views and does not use the stock forward material.
- WebGL 2 switches on object distance. C7 checks the threshold conversion against the whole-view or view-center promise. The separate per-cluster diagnostic can report much larger errors close to the eye because it evaluates individual bounds near the depth plane.
- The earlier fixed-border simplifier makes the hand-made levels for the WebGL 2 comparison and the fixed-border tree for the resident terrain diagnostic.

## Earlier paged pilot

The retired index-paging experiment remains reproducible from `c7905336`. It read a 13,060-byte metadata directory and independently addressed index pages. It kept the original vertex and index buffers resident, added a separate index slot per placement and waited for a GPU readback of its selection. The readings below describe that earlier revision.

### One diagnostic replay of the paged pilot

Chrome on Apple Metal, 1280 × 720, default nine-pixel error, 120 measured frames per flight. The four serial WebGPU runs matched all 1,152 CPU selections and all 24 projection comparisons. The middle two columns count placements rendered from replacement geometry and placements using the original while awaiting detail or over budget. The remaining placements selected the complete source directly.

| Serial flight | Replacement | Fallback | Fetched bytes | Peak CPU cache | Largest upload |
| --- | ---: | ---: | ---: | ---: | ---: |
| Ridge | 23 | 49 | 451,644 | 98,232 | 97,488 |
| Ridge, `second=1` | 24 | 48 | 477,216 | 98,232 | 97,488 |
| `scene=three` | 35 | 198 | 691,812 | 98,304 | 116,244 |
| Three, `second=1` | 30 | 202 | 644,208 | 98,268 | 123,624 |

A background ridge run reached seven replacement draws and 65 fallbacks. Arrival order and latency matter. With `frame=29&serial=1`, each backend produced a PNG byte-identical to its own `mode=shared` control, with 12,438 terrain triangles and 74,628 detail bytes. The three failure controls on WebGPU matched `mode=original` at 18,432 triangles.

This experiment relies on private arena access, one static 16-bit mesh and a trusted preparation manifest. It has no production pack extension or renderer switch. Submission still requires a readback. The fallback frequency and extra storage preclude recommending it as a default. A broader silhouette comparison and repeated paired timings remain open.
