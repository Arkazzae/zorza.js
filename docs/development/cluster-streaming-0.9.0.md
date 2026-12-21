# Cluster streaming by group in 0.9.0

This record covers [C1](plan-0.9.0.md#c1-cluster-lod-runtime-and-streaming): paging clusters by group through [`ClusterGroupStream`](../reference/api/cluster-lod.md#page-by-group). All runs use one Linux host with a GeForce RTX 4070 SUPER and Chrome 158 under gamescope. **Every timing here is preliminary.** The host ran other builds at the same time, at a load average between 20 and 55.

Whole-level `ClusterStream` is unchanged and remains the control.

## Residency

A group is split only when the pages of its input clusters are resident and every group consuming its outputs may be split too. The [residency tests](../../test/cluster-lod/paged.test.ts) read the drawn triangles back from stand-in GPU buffers.

- With late, missing, corrupt and reordered pages, no frame has an open edge. Sampled frames equal an exhaustive cut computed from the delivered pages.
- At zero error with every page resident, the drawn triangles equal the source triangles byte for byte. Their order differs.
- A budget for a third of the pages settles without further reads. After slots are reused, the draws still equal the exhaustive cut.
- Settled frames [allocate nothing](../../test/cluster-lod/paged-alloc.test.ts) under default inlining. With a smaller inlining budget the cut traversal of every cluster mesh boxes numbers, paged or not.

## Pictures

The [check page](../../examples/cluster-stream-check/README.md) passed 14/14 on WebGPU and on WebGL 2.

- At zero error the lit picture equals the ordinary mesh.
- While reads arrive late, fail or come back short, the picture equals that of a fully resident copy held to the same eligible groups. No pixel differs. Unlit surfaces under fog make colour follow depth, in 8 bits.
- The second run pans at 50% temporal scale over a budget for a quarter of the pages, with a moving instance. It saw 25 evictions from 99 slots, and no pixel differed.
- A control run without the shared eligibility differed in 233 and 240 frames, so the comparison can fail.

The velocity pass is compared only with the resident copy through the same traversal. No test holds it to an absolute motion reference.

## Dense geometry

The [production runner](../../bench/cluster-lod/gpu/production.ts) draws 100 instances of a million-triangle mesh, or a 999,698-triangle terrain with the camera inside. Occlusion is off. `mode=paged` pages the same mesh by group.

WebGPU at 1920 × 1080, 60 frames. GPU time is the median, CPU time the median and 95th percentile.

| Fixture | Mode | GPU (ms) | CPU (ms) | Triangles | Draws | Buffer MB |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| field | full | 6.43 | 0.2 / 0.5 | 100,000,000 | 1 | 57.1 |
| field | fixed | 0.377 | 0.2 / 0.3 | 2,563,622 | 6 | 79.9 |
| field | cluster | 0.295 | 0.6 / 0.8 | 1,586,266 | 1,239 | 57.1 |
| field | paged, 96 MiB | 0.282 | 0.7 / 1.1 | 1,586,266 | 761 | 63.4 |
| terrain | cluster | 0.185 | 0.5 / 0.6 | 331,203 | 172 | 57.2 |
| terrain | paged, 96 MiB | 0.188 | 0.6 / 0.9 | 329,367 | 138 | 61.2 |

Cluster and paged stay under half the full-mesh GPU time and below the fixed cuts on the field.

The field under smaller budgets, 120 frames. The cluster control draws a median of 1,595,044 triangles on this longer path.

| Budget | Buffer MB | Resident / slots | Triangles | Fallback updates |
| --- | ---: | --- | ---: | ---: |
| 24 MiB | 23.1 | 63 / 127 | 1,595,044 | 31, then none |
| 16 MiB | 14.7 | 63 / 80 | 1,595,044 | 31, then none |
| 9 MiB | 7.4 | 39 / 39 | 1,531,814 | 144 and growing |

The view needs 63 pages. At 9 MiB they do not fit, and the cut stays coarser. At 96 MiB every page has a slot, so the paged mesh uses more GPU memory than the control. It saves memory only with a smaller budget.

On WebGPU, frames that carried an upload took at most 3.8 ms of CPU time at an interval of 16.8 ms. `peakUpdateMs`, which times only the copy into the pool, reached 4.3 ms.

**The WebGL 2 GPU times from these runs are unusable.** The fixed-cut control, which does not use the cluster traversal, took a median 15.9 ms against 6.8 ms for the full mesh. WebGL 2 triangle and draw counts match WebGPU. Retime on a quiet machine.

## Commands

```sh
export CHROME=$PWD/tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_BIN=$HOME/.local/share/zorza-browsers/chrome-stable/chrome-linux64/chrome
# WebGPU. For WebGL 2 use CHROME_FLAGS="--ignore-gpu-blocklist --use-angle=gl" and backend=webgl2.
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"

node --test "test/cluster-lod/**/*.test.ts"
node tools/build.ts
node tools/shot.ts --page examples/cluster-stream-check/index.html --size 660x1100 --frames 2 --timeout 90 \
  --url-params "backend=webgpu"

node bench/cluster-lod/gpu/prepare-production.ts .shots/production
CHROME_FLAGS="$CHROME_FLAGS --enable-webgpu-developer-features" node tools/shot.ts --root .shots/production \
  --page bench/cluster-lod/gpu/production.html --size 1920x1080 --frames 2 --timeout 85 \
  --url-params "backend=webgpu&fixture=field&mode=paged&frames=60&budgetMiB=96"
```

`mode` is `full`, `fixed`, `cluster` or `paged`, and `fixture` is `field` or `terrain`. `budgetMiB` applies to `paged`.

## Limits

- Shadows and picking use the root cut, the coarsest one, so a shadow can differ from the silhouette seen up close.
- Scene GI refuses a paged mesh.
- A scene edit that adds or replaces a paged mesh is refused.
- The first frame of a scene, and a move within the arena, writes every resident slot at once, past `uploadBytesPerFrame`.
- Each page carries its own vertices, so borders repeat between pages.
- Not run: Firefox, Metal, Safari, phones and a timing on a quiet machine.
