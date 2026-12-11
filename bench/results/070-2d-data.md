# 0.7.0 data textures and colour maps

Chrome 158.0.8127.36 on Apple M5 passed all 18 data texture checks on forced WebGPU and WebGL 2. Each of `r8`, `rg8`, `r16uint` and `r32float` matched its CPU reference byte for byte after a full upload and a padded bottom-right region upload. The fixture also covers emission palette scaling, replacing a live sprite's palette, and interpolating palette colours in linear light.

## M5 qualification on AC, 11 December 2026

The 448 × 252 WebGPU runner accepted zero launches in three quiet-machine checks. Each check sampled repeatedly with Chrome closed. Thermal and power checks passed. The two independent-control runs required both CPU and idle-GPU telemetry. No A/A margin or performance verdict was produced.

| Candidate | Wait limit | Foreign CPU at timeout | Idle GPU at timeout |
| --- | ---: | ---: | ---: |
| [`142b7bd`](070-baseline/mac-data448-ac-preflight.json) | 180 s | 0.70 cores | 15% |
| [`e28904c`](070-baseline/mac-data448-ac-independent-preflight.json) | 360 s | 2.66 cores | 14% |
| `696edda` | 240 s | 1.41 cores | 21% |

The release limits are 0.5 foreign CPU cores and 10% idle GPU use. At the final timeout, the largest CPU consumers were macOS media analysis, WindowServer and Codex.

A later attempt at `73a42ae` reached three quiet prelaunch windows on AC. The launches themselves recorded 0.86, 0.76 and 1.03 foreign CPU cores, so the first control supplied no accepted sample. A one-time display-sleep request briefly turned off the display at 01:31:53 local time. macOS recorded it turning on one second later.

The timing fixture recolours every cell of a 448 × 252 or 896 × 504 board on every frame. Zorza's colour-map path uploads two bytes per cell. Its stock RGBA path, PixiJS 8.22.0 and Canvas2D apply the same mapping on the CPU and consume four bytes per cell. Generation of test input is outside the timing window. Timed CPU work includes colouring, upload and draw. The displayed bytes must match the independent CPU output before the runner reports timings.

The release-machine comparison, nine clean pairs, first-frame and capped p99 qualification remain pending.

```sh
node tools/build.ts
cp bench/.vendor/node_modules/pixi.js/dist/pixi.min.mjs dist/examples/2d-data-check/
for backend in webgpu webgl2; do
  node tools/shot.ts --page examples/2d-data-check/index.html --url-params "backend=$backend" --frames 1
  for width in 448 896; do
    for variant in map rgba pixi canvas2d; do
      node tools/shot.ts --page examples/2d-data-check/index.html --mode plain --size 896x504 --frames 1 \
        --url-params "backend=$backend&timings=$variant&width=$width"
    done
  done
done
```

## WebGPU render-pass timestamps

The separate timestamp diagnostic runs the exact-output board at each size on Apple M5, Chrome 158.0.8127.36, forced WebGPU Metal. Each variant completed 72 samples. Times exclude upload and presentation. The battery-powered launches do not qualify for the performance gate.

| Output | Colour map | 0.6.0 RGBA |
|---|---:|---:|
| 448 × 252 | 0.066 ms | below the timestamp resolution |
| 896 × 504 | 0.459 ms | 0.066 ms |

The colour map performs its data and palette lookups in the render pass. [Raw GPU diagnostic](070-2d-data-gpu-diagnostic.json)

## Linux 448 × 252 strict attempt

Seven complete clean WebGPU groups ran on Ryzen 9 9900X, Radeon RDNA 4, Chrome 158.0.8127.107. The eighth group stopped before its baseline RGBA launch when the host exceeded the foreign CPU limit for 300 seconds. All accepted outputs matched by digest.

| Painter | Mean CPU time, median of runs |
|---|---:|
| Zorza colour map | 0.153 ms |
| Zorza 0.6.0 RGBA | 0.399 ms |
| PixiJS | 0.422 ms |
| Canvas2D | 0.260 ms |

The complete A/A validation replay and performance verdict remain pending after this attempt. Capped-frame p99 was 16.8 ms on every path. [Partial Linux results](070-2d-data448-h3-partial.json)

## Complementary Linux 448 × 252 strict comparison

The resumed run preserved the seven accepted groups and reran the unfinished group. It completed all nine clean groups on the same host, browser and pinned revisions. All painters produced the same SHA-256 digest. Independent A/A validation and the nine-run A/A replay tied for CPU, capped-frame p99 and first frame.

| Painter | Mean CPU time, median of runs | CPU verdict vs. colour map | First frame | Capped-frame p99 |
|---|---:|---|---:|---:|
| Zorza colour map | 0.153 ms | A/A tied | 4.2 ms | 16.8 ms |
| Zorza 0.6.0 RGBA | 0.393 ms | Colour map won | 4.1 ms | 16.8 ms |
| PixiJS 8.22.0 | 0.422 ms | Colour map won | 6.9 ms | 16.8 ms |
| Canvas2D | 0.247 ms | Colour map won | 2.3 ms | 16.8 ms |

All first-frame and capped-frame p99 comparisons tied under the calibrated rule. The Mac release gate remains pending. The report retains the original interrupted attempt and telemetry summaries. [Linux qualification results](070-2d-data448-h3.json)

## Complementary Linux 896 × 504 strict comparison

The same Linux host and pinned revisions completed nine clean hardware WebGPU groups at the larger board size. Two rejected launches were retried after foreign CPU exceeded 0.5 cores. All accepted outputs matched byte for byte. Independent A/A validation and the nine-run A/A replay tied for CPU, capped-frame p99 and first frame.

| Painter | Mean CPU time, median of runs | CPU verdict vs. colour map | First frame | Capped-frame p99 |
|---|---:|---|---:|---:|
| Zorza colour map | 0.369 ms | A/A tied | 7.2 ms | 16.8 ms |
| Zorza 0.6.0 RGBA | 1.003 ms | Colour map won | 9.1 ms | 16.8 ms |
| PixiJS 8.22.0 | 1.046 ms | Colour map won | 7.2 ms | 16.8 ms |
| Canvas2D | 0.594 ms | Colour map won | 3.0 ms | 16.8 ms |

All first-frame and capped-frame p99 comparisons tied under the calibrated rule. The Mac release gate remains pending at both sizes. [Linux qualification results](070-2d-data896-h3.json)

## Installed WebGL 2 diagnostics on h3

The expanded upload fixture tests each initial texture, then rewrites it with different bytes and reads it back before the region upload. The region touches the bottom-right texel and reads two rows from a typed-array view with its own offset, an additional byte offset and padding. The odd `rg8` stride exercises WebGL 2's row-by-row path. The other formats exercise its whole-pixel row stride. The 16-bit and float paths explicitly reject misaligned offsets and strides. The index cases retain out-of-range bytes and the 16-bit maximum. The scalar range case includes NaN, both infinities and out-of-range finite values, plus a separate linear-light interpolation check.

The first forced WebGL 2 launch had already passed all 28 checks when the final CDP screenshot stalled. It reported the hardware RADV renderer, no GPU errors and zero channel difference for each format. The screenshot failed when the browser was stopped. [Original page state and interrupted runner output](070-2d-data-gl-post-readiness.json)

The diagnostic used a scratch copy of `tools/shot.ts` with its final screenshot block removed. The copy keeps readiness checks, GPU error collection, the adapter probe, machine telemetry and frame collection. The fixture still reads every rendered byte in each run, and the timing code is unchanged. The production M5 runner stays unchanged. To reproduce the collector change from the tested revision, run the following in a scratch checkout.

```sh
python3 - <<'PY'
from pathlib import Path
src = Path('tools/shot.ts')
text = src.read_text()
start = text.index('    // ---- screenshot of the canvas area ----')
end = text.index('    // Files are served', start)
src.with_name('shot-data-gl-scratch.ts').write_text(text[:start] + text[end:])
PY
```

A clean npm consumer installed the tarball built from `253ed9d5` and resolved the example's `zorzajs/2d` import through that package's export. The only test overlay was the expanded fixture at `e21d1bf`. The two hardware backends each passed 28/28 checks, with zero GPU errors and late compiles. The CPU reference matched all four formats exactly, including the nearest range lookup. The separate linear-light range interpolation fits the one-code-value tolerance.

For cost, the same Chromium 158.0.8127.107 process configuration forced WebGL 2 with ANGLE Vulkan on the Radeon AI Pro R9700 (RDNA 4). Each row summarizes three independent launches with 24 warm-up frames and 72 measured frames per launch. The groups rotate renderer order. Zorza's CPU-coloured RGBA path uses the tagged 0.6.0 renderer (`ec9611e1`). PixiJS uses the pinned 8.22.0 minified artifact. Canvas2D includes colouring plus `putImageData`. The SHA-256 of every final image agreed across all four renderers within each size. The native map transferred 225,792 and 903,168 data bytes per frame at the two sizes. The RGBA paths transferred 451,584 and 1,806,336 bytes.

| Board | Painter | Mean CPU time, median of runs (ms) | First frame (ms) | Capped p99 (ms) |
| --- | --- | ---: | ---: | ---: |
| 448 × 252 | Colour map | 0.046 | 0.9 | 16.8 |
| 448 × 252 | Zorza 0.6.0 RGBA | 0.215 | 10.1 | 16.8 |
| 448 × 252 | PixiJS | 0.501 | 7.3 | 16.8 |
| 448 × 252 | Canvas2D | 0.239 | 1.6 | 16.8 |
| 896 × 504 | Colour map | 0.078 | 3.2 | 16.8 |
| 896 × 504 | Zorza 0.6.0 RGBA | 0.558 | 8.3 | 16.8 |
| 896 × 504 | PixiJS | 1.765 | 9.3 | 16.8 |
| 896 × 504 | Canvas2D | 0.617 | 3.0 | 16.8 |

The installed map had the lowest mean CPU time in every diagnostic group. At 896 × 504, Canvas2D's median first frame was 0.2 ms earlier. Observed foreign CPU use was at most 0.44 cores and idle GPU use was 3%. These diagnostics establish ordinary h3 costs and leave the M5 independent-control and nine-pair qualification open. [Per-launch timings, hashes and hardware checks](070-2d-data-gl-h3.json)
