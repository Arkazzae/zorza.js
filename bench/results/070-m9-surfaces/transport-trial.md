# M9 half-settled board upload transport

The 896 × 504 fixture writes 225,792 cells over the top 252 rows on every draw. Each native chunked lane uploads 256 complete tile-marked rows, 458,752 bytes. Full RG8 uploads 903,168 bytes. Canvas2D recolours and submits the 252-row dirty rectangle. The instrumented fixture preserves every cell store and verifies every output pixel against the same CPU reference. [Prior phase and bounded-view diagnostics](../070-m9-surfaces.md)

The trial leaves the engine and game sources at the pinned revision. For this full-width WebGPU workload it records the contiguous region writes during the synchronous flush. It then snapshots the same contiguous bytes by submitting either one `writeTexture` or one `writeBuffer` and an immediate `copyBufferToTexture` through a reused buffer. Both submissions happen before drawing. The staging buffer occupies an additional 903,168 bytes. The browser-only trial does not run for WebGL 2 or the moving-patch fixture.

The original 24 warm-up and 72 frame timings are unchanged. The separate 72-frame profiling window breaks out cell stores, mark-dirty, flush and draw. A clock around each region write and the replacement submission estimates upload time. Coalescing and bookkeeping are the remainder of flush time. The instrumented phase costs and the end-to-end frame timings come from different frames.

## h3 results

Pin `da32f470c1a731d452f04ee764ccf7b9a1e2515c`, Chrome 158.0.8127.107 under Xvfb, Ryzen 9 9900X and hardware Radeon AI PRO R9700 with RADV. The following entries are milliseconds per frame, shown as group 1 / group 2. Each lane started in a fresh Chrome profile. The second group used the first group’s reverse launch order.

| WebGPU lane | Cell stores | Mark dirty | Coalesce and bookkeeping | Upload submission | Total flush | Draw | CPU frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native chunks | 0.336 / 0.332 | 0.013 / 0.011 | 0.015 / 0.014 | 0.182 / 0.187 | 0.197 / 0.201 | 0.057 / 0.029 | 0.643 / 0.672 |
| Combined writeTexture | 0.317 / 0.268 | 0.013 / 0.011 | 0.008 / 0.010 | 0.161 / 0.154 | 0.169 / 0.164 | 0.040 / 0.046 | 0.554 / 0.553 |
| Staged buffer copy | 0.304 / 0.336 | 0.015 / 0.007 | 0.014 / 0.014 | 0.181 / 0.189 | 0.194 / 0.203 | 0.039 / 0.035 | 0.524 / 0.579 |
| Full RG8 | 0.310 / 0.268 | 0 / 0 | 0 / 0 | 0.271 / 0.271 | 0.271 / 0.271 | 0.053 / 0.040 | 0.687 / 0.615 |
| Canvas2D dirty | 0.285 / 0.344 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0.042 / 0.038 | 0.471 / 0.508 |

The staged frame beat full RG8 in both groups. It cost 0.053 ms and 0.071 ms more than dirty Canvas2D. Its separately timed flush changed by −0.003 ms and +0.001 ms relative to ordinary chunks, so the overall change lacked a matching transport improvement. Combined `writeTexture` saved 0.028 ms and 0.038 ms in flush and still took longer than dirty Canvas2D. Mark and coalesce together account for at most 0.028 ms on the native WebGPU lane. The upload submission and cell stores account for most of the measured frame work.

| WebGL 2 lane | Cell stores | Mark dirty | Coalesce and bookkeeping | Upload submission | Total flush | Draw | CPU frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Native chunks | 0.321 / 0.351 | 0.013 / 0.017 | 0.013 / 0.011 | 0.037 / 0.044 | 0.050 / 0.056 | 0.035 / 0.031 | 0.442 / 0.506 |
| Full RG8 | 0.322 / 0.322 | 0 / 0 | 0 / 0 | 0.035 / 0.054 | 0.035 / 0.054 | 0.042 / 0.025 | 0.439 / 0.453 |
| Canvas2D dirty | 0.403 / 0.347 | 0 / 0 | 0 / 0 | 0 / 0 | 0 / 0 | 0.038 / 0.043 | 0.501 / 0.476 |

The native WebGL 2 lane beat Canvas2D in the first group and lost in the reverse group. The full-upload lane was faster in both. The WebGL 2 submission phase was much smaller than the WebGPU submission phase, despite matching the same output. WebGL 2 kept its shipping upload path throughout.

All 16 launches wrote 225,792 cells, verified the full 451,584-pixel image and reported the same SHA-256. Chunked and full RG8 byte totals were identical across their respective transports. All hardware launches reported zero GPU errors and late compiles.

The alternative transport stays archived. These diagnostic groups offer no reason to adopt staging for M9 or change the WebGL 2 path. The formal M5 timing comparison remains open.

## Reproduction

Apply the trial patch with `git apply --unidiff-zero` in a checkout at the pinned source revision. Build and launch sequentially under the h3 benchmark lock. Use the host’s scratch directory on `/srv/storage` for `TMPDIR` and browser caches.

```bash
node --input-type=module -e 'import {build, SOURCE_DIRS} from "./tools/build.ts"; await build({root:process.cwd(), outDir:"dist", dirs:[...SOURCE_DIRS, "bench/render2d/workloads", "bench/harness"]})'
node tools/shot.ts --root dist --page bench/render2d/workloads/index.html --mode plain --size 896x504 --frames 1 \
  --url-params 'fixture=chunks&backend=webgpu&timings=chunks&width=896&height=504&surface-transport=staged'
```

For the WebGPU controls, change `surface-transport` to `native` or `combined`. To run either comparator, set `timings=full` or `timings=canvas2d`. For WebGL 2, use `backend=webgl2` and keep the native transport.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m9-surfaces/`.
