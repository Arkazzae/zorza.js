# M3 debug CPU diagnosis on h3

The workload renders 2,000 moving packed segments at 896 × 504. The baseline uses `db4c3ba69e8a26f8c404eebc5de1b6ed469ba2b3`. The isolated trial writes records directly in `ShapeBatch.pushSegments` and resolves the shared style once per push. The trial leaves `pushArrows` as it was. Debug calls `pushSegments` without a style. All ten phase captures match the exact expected debug image and share pixel hash `c86930fe95be988a39232adab1f8874997c57f43157ac443a1c53b910d058358`.

Phase timings separate coordinate generation, record or path preparation, and the engine submission call or Canvas fill. The timed launch averages each phase over the same 72 warmed frames. The independently timed full draw includes the diagnostic clock reads.

| Backend and lane | Coordinates, ms | Records or path, ms | Render or fill, ms | Full CPU mean, ms |
| --- | ---: | ---: | ---: | ---: |
| WebGPU baseline | 0.0042 | 0.0403 | 0.0986 | 0.1472 |
| WebGPU inline trial | 0.0028 | 0.0417 | 0.0986 | 0.1444 |
| Canvas2D, WebGPU group | 0.0056 | 0.0903 | 0.0417 | 0.1403 |
| WebGPU Pixi | 0.0111 | 0.1153 | 0.8083 | 0.9347 |
| WebGPU retained 0.6.0 | 0.0111 | 0.0917 | 0.1708 | 0.2778 |
| WebGL 2 baseline | 0.0042 | 0.0472 | 0.0458 | 0.1014 |
| WebGL 2 inline trial | 0.0014 | 0.0319 | 0.0458 | 0.0847 |
| Canvas2D, WebGL 2 group | 0.0028 | 0.0792 | 0.0403 | 0.1236 |
| WebGL 2 Pixi | 0.0014 | 0.1625 | 0.6556 | 0.8194 |
| WebGL 2 retained 0.6.0 | 0.0069 | 0.0875 | 0.1250 | 0.2194 |

In the WebGPU phase run, the shape records took less than half the time of building the Canvas path. The WebGPU render call took about 99 µs, versus 42 µs for Canvas fill. Inline preparation saved 15 µs in the WebGL 2 phase run and showed no corresponding preparation improvement on WebGPU. The render phase includes engine scene preparation, any upload, and graphics API submission.

## Upload within the render phase

The prepared control reused two alternating shape scenes that already contained the records for even and odd frames. Each scene was uploaded during setup. The forced arm kept its dirty bit set by omitting the backend's call to `batch.uploaded()`. Both arms displayed the same debug pixels, used the same render path and performed zero coordinate or record regeneration during measurement. The retained arm uploaded 0 bytes per frame and the forced arm uploaded 96,000. Each arm ran twice with reversed order.

| Backend | Retained CPU means, ms | Re-upload CPU means, ms | Paired differences, ms |
| --- | --- | --- | --- |
| WebGPU | 0.04306 / 0.05000 | 0.07917 / 0.09444 | 0.03611 / 0.04444 |
| WebGL 2 | 0.03194 / 0.02222 | 0.03611 / 0.03472 | 0.00417 / 0.01250 |

This comparison isolates the full upload path, including the graphics API call and its bookkeeping. It gives a scale of about 40 µs on WebGPU and 8 µs on WebGL 2 for skipping the upload completely. The data do not establish how much a shorter upload would save.

## Full CPU rotations

The uninstrumented draws rotated baseline, inline, Canvas2D, Pixi and the retained 0.6.0 comparison. CPU means are in milliseconds. Each launch passed the same whole-image verification.

| Backend and rotation | Baseline | Inline | Canvas2D | Pixi | Retained 0.6.0 |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU 1 | 0.15000 | 0.10833 | 0.10139 | 0.74444 | 0.23056 |
| WebGPU 2 | 0.15278 | 0.16250 | 0.15139 | 0.88194 | 0.25833 |
| WebGL 2 1 | 0.07639 | 0.07222 | 0.09722 | 0.69722 | 0.19583 |
| WebGL 2 2 | 0.09722 | 0.07222 | 0.13611 | 0.83472 | 0.21667 |

The WebGL 2 baseline was already ahead of all three comparators in both rotations. WebGPU remained behind Canvas2D both before and after the inline trial. The inline trial also changed when accessors on the public style object are called and could change which error surfaces when inputs contain multiple faults. The debug fixture itself passes no style. Its timings supply no basis to add a specialized unstyled path. The exploratory diff is parked on h3 at `~/benchmarks/zorza-bench/m3-segments.dfLs1L/inline.patch`, SHA-256 `f544acee2db410ce1c4b720248f288049c0b57bedafed6c99604bedfc3a09919`. These h3 diagnostics carry no release verdict.

## Full flow control

The separate 448 × 252 control ran all 111,888 arrows with 5,370,624 bytes uploaded per frame. The baseline and trial produced the same hash on both backends. WebGPU CPU means were 1.9208 ms before and 2.0306 ms after, and WebGL 2 means were 1.8833 ms before and 1.9208 ms after. These are single-launch pairs. The trial leaves the arrow implementation unchanged, so the pairs show the scale of between-launch variation without establishing a flow regression. The shape tests passed 6/6 in the isolated trial. Their allocation probe sampled zero bytes for the packed flow rebuild over 600 frames, while the deliberate allocation control produced 1,156,104 sampled bytes. The packed debug heap-growth probe reported 5.840 bytes per frame against its existing threshold of 8.

The measurements used independent h3 Chromium launches with AMD RDNA 4 hardware. Every group ran through its own `flock --close "$HOME/zorza-bench/bench.lock"` acquisition. The phase instrumentation, prepared-upload control and exact launch commands remain in `prepare.py`, `upload.py`, `run.sh` and `upload.sh` under `~/benchmarks/zorza-bench/m3-segments.dfLs1L`.
