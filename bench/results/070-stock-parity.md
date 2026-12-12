# 0.7.0 stock renderer parity against v0.6.0

The comparison pins the baseline to `v0.6.0` (`ec9611e1ec3318190520be7695f78928c723dbff`). The 0.7.0 plan asks for the stock WebGPU comparison with that tag and for matched settings between candidate backends. R2 schedules 17 frame workloads at two sizes and two cold workloads at those sizes. That gives 38 tag/candidate image cells at the final sizes, plus the separate bundle case. The stock 2D queue has five workloads on each backend and revision, giving ten image pairs. [Release requirements](../../docs/development/plan-0.7.0.md#release-checks) · [Qualification matrix](../qualification-070.md)

## Existing evidence

| Evidence | Actual coverage |
| --- | --- |
| M1 Mac baseline | All five stock 2D cases ran on both backends on the tag and matched Canvas2D and PixiJS. The separate seven-draw 2D example also matched across the tagged backends. The strict 3D preflights stopped before timing. [Baseline](070-baseline.md) |
| 0.6.0 historical baseline | The archived h3 matrix covers 0.5.2 → 0.6.0, including three-frame images, shadow masks and viewer controls. The 0.6.0 M5 parity matrix compares WebGL 2 and WebGPU at that release. [h3 report](060-m1-baseline-h3.md) · [M5 report](060-gl-parity-m5.md) |
| Stock materials | Six Khronos fixtures per backend matched the tag's RGB hashes on the M5 at `bbcd9c9` and `93ee731`. These fixtures cover alpha, transmission, attenuation and material volume without a scene density volume. [Coverage](070-m11-volumes.md) |
| Stock parts of opt-in feature fixtures | h3 observed exact images for eight ordinary sprites and one 3D pillar on both backends at `75a8661`. These runs measured sampled JS allocation. The M3 disabled path separately matched the tag's stock image. [Allocation controls](070-browser-allocations.md#stock-controls-and-timer-disabled-follow-up) · [Shape controls](070-m3-shapes.md) |
| Stock controls in the installed room | Six room states per backend at `77644de` matched the tag in image hashes, draw calls, pipeline counts and warmed byte snapshots. The fixture establishes these counts for its room workload. [Installed room report](../gi/README.md) |

## h3 diagnostic

The six frame-180 pairs at 960 × 540 matched decoded RGB byte for byte. The candidate was `69152428`, before the direct-shader change in `c7d7074f`. Chrome 158.0.8127.107 used forced WebGPU on the Radeon AI Pro R9700 with RADV. All 12 launches completed.

Each pair encoded two render passes and zero compute passes. Draw and pipeline counts and warmed GPU resource counts and bytes were identical in every pair. Both revisions recorded zero late compiles and zero GPU errors. The census estimates allocated sizes from WebGPU descriptors. [Census implementation](../harness/census.ts)

| Scene | Draws | Pipelines | Buffers | Textures | GPU bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| `static10k` | 301 | 35 | 19 | 17 | 52,864,395 |
| `instances100k` | 5 | 35 | 19 | 15 | 34,069,147 |
| `lights500` | 67 | 35 | 21 | 15 | 20,918,735 |
| `materials` | 3,871 | 33 | 19 | 270 | 1,451,211,263 |
| `blend` | 32 | 33 | 19 | 15 | 19,970,627 |
| `ambient` | 301 | 35 | 19 | 20 | 57,102,539 |

The 3D images and counts at the two final resolutions are still due in R2. The h3 sample covers the merged mesh flight, moving instances, clustered lights, material variation, alpha blending and environment lighting. Full release-size coverage still needs those workloads, the remaining eleven frame workloads and the two cold-load images. The release-size census needs all 17 frame workloads.

## 2D pipeline and pass calls

The Node probe creates one ordinary textured sprite through each tree’s public 2D API with the repository’s fake graphics devices. Both revisions recorded the same calls and engine byte counters on a warmed frame. WebGPU created two pipelines at startup, one for the device probe and one for the sprite canvas. WebGL 2 linked two programs, for the sprite and presentation. Neither path compiled another variant while drawing. The fake devices record API calls and validate object use. The browser comparison below covers pixels. [Probe source](../../test/tools/stock-2d-pipelines-070.ts)

| Backend | Sprite draws | Warmed render passes | Buffer bytes | Texture bytes | Target bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | 1 | 1 | 7,632 | 68 | 0 |
| WebGL 2 | 1 | 2 | 7,616 | 68 | 12,288 |

On WebGPU the probe counts `beginRenderPass` calls. On WebGL 2 it counts draws grouped by consecutive framebuffer targets, including the presentation draw.

## h3 stock 2D browser captures

All five stock cases matched `v0.6.0` byte for byte at `69152428` on both backends. The two backends also matched each other in each case. Each of the 80 stock Zorza launches reported one sprite batch, zero late compiles and zero GPU errors. Texture and instance uploads and allocated target bytes matched the tag in every case. The WebGL 2 targets used 451,584 bytes at 448 × 252 and 1,806,336 bytes at 896 × 504. WebGPU drew directly to the canvas.

The ANGLE GL attempt stopped because Chrome did not expose a hardware renderer on h3. With ANGLE Vulkan, the forced WebGL 2 canvas reported Radeon AI Pro R9700 (RADV GFX1201) for both revisions in all five pairs. WebGPU used the same hardware adapter. Both lanes ran under the h3 lock with Chromium profiles, temporary directories and caches on `/srv/storage`. Free space on the system partition fell by 168 KiB during the successful WebGL 2 batch, and neither batch recorded a disk-full error.

## Reproduce the functional comparison

Use a separate candidate checkout, a clean tag checkout and the standard browser setup for the host. On h3 run browser invocations under `flock --close ~/zorza-bench/bench.lock`. The two trees share the candidate harness and scene inputs. The steps below capture representative 3D paths at 960 × 540 and all stock 2D cases on both backends.

```bash
baseline=/absolute/path/to/clean-v0.6.0
node test/tools/stock-2d-pipelines-070.ts "$baseline"
node tools/bench.ts --suite render --zorza-tree "zorza-060=$baseline" \
  --scenes static10k,instances100k,lights500,materials,blend,ambient \
  --engines zorza,zorza-060 --capped-only --quick --reps 1 --no-heap \
  --census --res 960x540 --out m1-r2

# Use the host's Chrome flags. Set CHROME_FLAGS_WEBGL2 when WebGL 2
# requires different flags. Run each size separately to pin the flags.
tag_2d=()
candidate_2d=()
for backend in webgpu webgl2; do
  flags=${CHROME_FLAGS:-}
  if [[ $backend == webgl2 ]]; then flags=${CHROME_FLAGS_WEBGL2:-$flags}; fi
  for scene in surface448 surface896 patch896 atlas1000 atlas10000; do
    tag_report="/tmp/m1-r2-tag-$backend-$scene.json"
    candidate_report="/tmp/m1-r2-candidate-$backend-$scene.json"
    CHROME_FLAGS="$flags" node bench/render2d/run.ts --engine-root "$baseline" --no-pixi --reps 1 \
      --backends "$backend" --cases "$scene" --out "$tag_report"
    CHROME_FLAGS="$flags" node bench/render2d/run.ts --engine-root "$PWD" --no-pixi --reps 1 \
      --backends "$backend" --cases "$scene" --out "$candidate_report"
    tag_2d+=(--tag-2d "$tag_report")
    candidate_2d+=(--candidate-2d "$candidate_report")
  done
done

node bench/quality/stock-parity-070.ts \
  --render bench/.runs/m1-r2/render/raw/runs.json \
  "${tag_2d[@]}" "${candidate_2d[@]}" \
  > /tmp/m1-r2-stock-parity.json
```

The [comparison reader](../quality/stock-parity-070.ts) accepts repeated `--render` inputs from the R2 queue and resolves each saved PNG relative to the checkout or `--root`. It pairs launches within a source at the same backend, frame, dimensions, repetition and mode. It hashes decoded RGB and reports nonzero differences with the existing 6.17 covered RGB mean and 18.46 local limits. Late compiles and GPU errors are recorded with the workload. At the second size the capped and uncapped captures share a filename. The reader credits the final writer and reports separate coverage for images and resource counts. For 2D, it verifies repeated stock Zorza hashes and compares draw counts, upload bytes and target bytes.

For timing, use the [M5 qualification queue](../qualification-070.md) and its calibrated controls. The 960 × 540 launch diagnostic uses one repetition and does not add coverage at the two final sizes.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-stock-parity-h3-2d.json` and `bench/results/070-stock-parity-h3-render.json`.
