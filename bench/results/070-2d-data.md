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
