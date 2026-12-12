# WebGPU cloud march without a detail density texture

The medium-tier cloud gate uses a static 52³ R8 field, unlit terrain, an opaque building and the pinned orthographic camera at 1920 × 1080 and 2560 × 1664. The timing window uses the stock RGBA16F setup with temporal antialiasing disabled. It compares native volume rendering with the slice stack at matched display-RGB error and with the same backdrop alone. The reference checks whole-frame RGB, the region with dense volume contribution and the occluder silhouette. The official gate counts GPU busy time for the complete frame, including the split forward pass. [Release requirement](../../docs/development/plan-0.7.0.md#performance-gates) · [Benchmark](../volume/README.md)

The earlier h3 profiles identified the march as the most expensive individual pass. The emissive-only integral already removes per-step Beer–Lambert attenuation in this workload. Prior trials moved the MSAA color resolve, reused equal-depth upsample penalties, skipped empty composite neighborhoods and scissored the march. This trial moves the uniform detail-density condition outside the emissive march loop. The no-detail loop samples in box coordinates and avoids computing a world position at every step. The detail-enabled branch keeps the original sampling function. Both loops keep the same jittered positions, step count, opacity cutoff and transmittance calculation. The lit transport loop, scene depth, terrain, target formats, resolution and temporal compositor are shared between the two archives. [Prior trials](070-volume-diagnostics.md#native-ray-optimization)

Both archives use `a0ccaebd7a91712b2eb5104a18b2a4364132f232`. The timing experiment runs one SHA-256 identified shader patch in the candidate archive. It uses hardware WebGPU on h3 with an AMD Ryzen 9 9900X, Radeon AI Pro R9700 (RDNA 4), Linux 6.8.0-142-generic and Chrome 158.0.8127.107. The timing captures start with fresh browser profiles and contain 24 GPU timestamp samples per launch. Per-pass figures summarize the first valid frame whose pass timings the existing harness retains. Whole-frame figures use the median of the full 24-sample window.

## Native GPU timings

| Size | Baseline / trial whole-frame median, ms | Launch 1 delta, µs | Launch 2 delta, µs | Launch 3 delta, µs | Baseline range width, µs |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 0.25138 / 0.25088 | −0.82 | −0.38 | −0.44 | 0.86 |
| 2560 × 1664 | 0.53016 / 0.52434 | −2.86 | −5.82 | −3.20 | 3.68 |

A launch median uses all 24 GPU frames. The table gives the median of three launch medians per variant and the trial-minus-baseline delta for each ordered pair. Launch 1 ran baseline then trial under separate lock acquisitions. The next launches interleaved adjacent trial→baseline and baseline→trial pairs. The lower trial median survived the order reversal at both sizes. All three 1080p deltas and two 1664p deltas are smaller than their baseline repeat range. The ranges here describe three diagnostic launches and carry no validated timing margin.

| Size | Forward A | Volume march | Composite | Forward B | Output |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 0.05672 / 0.05692 | 0.09900 / 0.09792 | 0.03332 / 0.03292 | 0.02740 / 0.02728 | 0.03520 / 0.03508 |
| 2560 × 1664 | 0.14004 / 0.13900 | 0.19076 / 0.18844 | 0.06676 / 0.06804 | 0.06048 / 0.06448 | 0.06808 / 0.06788 |

Per-pass cells report baseline / trial milliseconds, taking the median of the one pass trace retained per launch. The march is the largest individual pass at both sizes. The sampled 1664p composite and forward B pass durations grew even as march time fell. The sampled pass medians and the whole-window median use different observations.

## Matched slices and image checks

| Size | Matched slices | Slice-frame GPU ms | Backdrop GPU ms, baseline / trial | Native RGB / density / silhouette RMSE, both variants | Slice RGB / density / silhouette RMSE |
| --- | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 | 8 | 0.23762 | 0.11904 / 0.11874 | 0.55712 / 0.39969 / 0.67358 | 0.57925 / 0.73673 / 0.68238 |
| 2560 × 1664 | 8 | 0.50804 | 0.25592 / 0.25796 | 0.60576 / 0.72667 / 6.43024 | 0.62213 / 0.75564 / 2.47006 |

Eight was the first match among six, seven and eight tested slice counts at each size under the existing tolerance. Slices and backdrop have one 24-frame timing launch per cell. The matched slice stack was faster than either native median at both sizes. The trial remained 0.01326 ms slower than slices at 1080p and 0.01630 ms slower at 1664p.

Baseline and trial matched decoded display RGB for the native snapshots at both sizes and for the volume-disabled backdrops. The disabled path also kept the forward and output passes and the same target bytes. Both combined WebGPU fixtures passed all 29 probes, including temporal history, opaque occlusion, shadows, clear and rough glass, particle fade and clustered versus flat lights. The three volume-density Node tests passed on both archives. Every browser launch reported zero GPU errors and late compiles.

The small GPU shift leaves the native path behind the matched slices and does not justify maintaining two emissive loops. The patch stays in the archive and the engine keeps its existing march. The official M5 comparison still determines the release gate.

## Reproduction

Build both source archives at the pinned revision and apply the linked patch to the candidate archive. Use the same hardware Chrome flags, window dimensions and private temporary directories for each launch. In the clean and patched trees, use `tools/shot.ts` with the stock volume page and the parameters below. The base workload runner defines the error tolerance. Each Linux browser series uses the shared h3 lock.

```bash
export CHROME=tools/chrome-xvfb.sh CHROME_HEADLESS=0 XVFB_SIZE=2880x1800
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
flock --close ~/zorza-bench/bench.lock node --input-type=module -e 'import {build,SOURCE_DIRS} from "./tools/build.ts"; await build({root:process.cwd(),outDir:"dist",dirs:[...SOURCE_DIRS,"bench/volume","bench/harness"]})'
flock --close ~/zorza-bench/bench.lock node --test test/render/volume-density.test.ts

width=1920
height=1080
lane=volume
slices=1
params="backend=webgpu&tier=medium&workload=cloud&width=$width&height=$height&lane=$lane&slices=$slices"
flock --close ~/zorza-bench/bench.lock node tools/shot.ts --page bench/volume/index.html \
  --mode plain --size "${width}x${height}" --frames 1 --url-params "$params"
```

Append `&quality` for reference-image error. Use `lane=slices` and the selected slice count for the matched comparator. Use `lane=backdrop` for the volume-disabled probe. For the larger case use 2560 × 1664. The combined browser fixture uses `examples/volume-check/index.html` at 400 × 320 with `backend=webgpu&tier=medium&taa=1&glass=1&locals=1&shadow=1&fade=1`.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m11-cloud-detail/`.
