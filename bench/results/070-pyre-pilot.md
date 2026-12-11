# Packaged Pyre 0.7.0 pilot

Pyre revision `5a78c3a` ran in an isolated copy with a tarball built from Zorza `854f4f3`. The package still carried the development tree's `0.6.0` version string and vendored 81 reachable files. The archive's SHA-1 was `8e964501a027ce33572381a77cc2169b397f658f`. The activity checkout and its tracking branch remain untouched. [Opt-in adapter patch](070-pyre-pilot/adapter.patch) · [Raw results](070-pyre-pilot/report.json)

The `?pilot=070` presenter maps pressure, heat, velocity and lifetime with an `r32float` range palette, draws vector overlays through one shape batch, captures through Zorza and switches the solo, shared and worker clocks to the fixed stepper. The original CPU matter painter still handles material shimmer, optics, decor and its spatial glow. The underlying matter paths cannot express all four effects through one material-index and shade palette. The scalar lookup was exercised in the direct presenter. Worker-fed presentation uses worker-composed RGBA frames with the optional overlay and capture paths. The live activity continues to use its original viewport. The camera audit below exercises the input path separately.

On Apple M5, Chrome 158.0.8127.36, forced WebGPU Metal and WebGL 2:

- All five captured inspection views matched the original RGBA bytes, with a maximum per-channel error of zero. Both backends encoded the same 3× heat PNG as the Canvas2D composition. A separate seeded board rendered the velocity, flow and gravity overlays into capture.
- The section fixture retained state hash `1937280654` through the presenter comparisons. All 595 tests passed, including original save/golden fixtures, new scalar equivalence and the new worker trace reproduced at matching ticks.
- An actual local Stellarr shared room ran a WebGPU host and a forced WebGL 2 guest. At paused tick 10 both peers matched the upstream 0.6.0 simulation hash `886618661`. The guest's water edit retained tick 10 and changed both peers' hashes to `770282031`, the value independently reproduced from the original simulation.

Single-run diagnostics in milliseconds. Heat paint uses ten in-page samples. “Capture bytes” measures the 3× readback plus construction of an ImageData-backed output canvas. PNG columns include encoding.

| Backend | Original RGBA heat paint | GPU palette heat paint | Capture bytes | GPU capture + PNG | Original Canvas2D + PNG |
|---|---:|---:|---:|---:|---:|
| WebGPU | 1.55 | 0.90 | 3.80 | 9.70 | 9.40 |
| WebGL 2 | 0.90 | 0.60 | 13.80 | 19.20 | 10.00 |

The unchanged 192 × 108 minimap copy took less than 0.1 ms at the timer's resolution when the CPU painter had already produced its mirror. With the scalar presenter, lazily creating the CPU mirror and copying it to the minimap took a median of 0.8 ms on WebGPU and 0.7 ms on WebGL 2. This work runs when the minimap is visible, at most ten times per second.

The timings are diagnostic. Paired capture qualification and adoption of the optional live camera migration remain pending.

To reproduce, apply the patch to a copy of the named Pyre revision and install a locally packed engine from the named Zorza commit:

```sh
git apply /path/to/adapter.patch
cd pyre
pnpm add --ignore-scripts /path/to/zorzajs-0.6.0.tgz
pnpm typecheck
pnpm test
node tools/build.mjs --bench
PYRE_BASELINE=/path/to/original-pyre/src node test/pilot070-shared.mjs
```

Open the built `pilot070.html?backend=webgpu` and `pilot070.html?backend=webgl2` in the shot harness. To try the opt-in presenter in the activity, open `index.html?pilot=070`.


## Audit of the five opt-in changes

| Migration | Isolated verification |
|---|---|
| Scalar views | Heat, pressure, speed and lifetime matched the original CPU raster byte for byte. Matter retained the CPU painter for shimmer, optics, decor and spatial glow. |
| Overlays | The seeded board rendered the flow, velocity and gravity arrows using the declared shape batch. Hardware WebGPU and WebGL 2 also displayed both rounded ends of the rubber band, left its square corner clear, and omitted the band from capture. [Overlay checks](070-pyre-pilot/round-band-h3.json) |
| Capture | 3× heat PNG output matched the original Canvas2D composition on hardware WebGPU and WebGL 2. |
| Camera and anchors | The packaged helpers passed an isolated browser input replay using Pyre's stage-input module and its original viewport transform as the reference. The live activity still uses its CSS sheet and DOM integration. |
| Stepper | The opt-in solo, shared and worker clocks kept caps of 17, 8 and 16 steps. The worker trace reproduced the original state at every compared tick. The two peers in the shared-room fixture preserved the baseline hashes before and after the edit. |

The camera page draws a real camera-controlled board using the installed package. The browser driver sends mouse and touch through Chrome's input pipeline and compares brush cells, fit/clamp/zoom placement, minimap fractions, and caption and inspector anchors with the legacy calculations. It exercises mouse press and drag, Ctrl-wheel zoom, middle-button pan, touch tap and drag, long press, translated two-finger pinch, and mouse and touch minimap presses. The floating-point camera uses Pyre's fractional CSS scaling.

Chrome 158.0.8127.107 on h3 passed all four hardware lanes at 960 × 560 CSS px and DPR 1.25, and 390 × 700 CSS px and DPR 1.6. Across 1,148 assertions, all 24 sampled brush cells matched exactly. Maximum placement drift was 0.000031 CSS px. This diagnostic uses a dedicated page. Live activity hit-testing and caption editing after a compositor switch, and comparative camera timing in the activity, are still outside the evidence. The regular production build continues to vendor 81 modules and excludes the camera page. [Camera audit patch](070-pyre-pilot/camera-audit.patch) · [Hardware reports](070-pyre-pilot/camera-h3.json)

Apply the supplemental patch after the adapter from the root of the isolated Pyre copy. Build the developer fixture and run its browser driver with a Zorza checkout for the browser harness.

```sh
git apply /path/to/adapter.patch
git apply /path/to/camera-audit.patch
cd pyre
pnpm add --ignore-scripts /path/to/zorzajs-0.6.0.tgz
pnpm typecheck
node tools/build.mjs --bench
ZORZA_ROOT=/path/to/zorza.js node test/pilot070-camera.mjs
```

The Linux browser run used the Xvfb wrapper with `CHROME_HEADLESS=0` and `CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"`.

## Packed Pyre flow and gravity overlays

The supplemental adapter submits each uniform-style flow or gravity overlay in one `pushSegments` call. It preserves Pyre's two-segment arrow, including the angled barb. The velocity view still uses per-segment alpha. The browser check exercised 3,472 segments per flow or gravity overlay on a seeded board at tick 4. Direct drawing and presentation of the worker-format arrays each matched the scalar shape path byte for byte. The board retained hash `3952016378`, and the independent Section scene retained hash `1937280654`.

Hardware WebGPU and WebGL 2 passed on both the historical `854f4f3` package and the `29b6570` `0.7.0-dev` package. This uses the packed segment API available in both versions. The candidate's independently qualified `pushArrows` allocation result applies to its own arrow geometry. Apply the supplemental patch after the camera audit patch and run the same `pilot070.html` fixture on each backend. [Packed overlay patch](070-pyre-pilot/packed-overlay.patch) · [Hardware reports](070-pyre-pilot/packed-overlays-h3.json)

## Independent browser lanes

The paired runner prepares the fixed activity revision and candidate tarball outside both repositories. Each launch has one presenter, one forced backend and a matching Section scene replay. A/A controls, browser telemetry, state and image checks apply independently per backend. The camera, overlay and shared-room scripts remain separate functional checks. [Preparation and strict M5 commands](../pyre/README.md)

The h3 dry run used installed candidate `7e07fe7`, Chrome 158.0.8127.107 and hardware AMD RDNA 4. Preparation passed all 595 Pyre tests. All four fresh CPU and pilot launches reproduced hash `1937280654` at tick 0 and `3382404699` at tick 144, with identical 192 × 108 minimap pixels and 3× PNG bytes. First and final compile counts and GPU error counts were zero. Single-pair paint medians improved from 1.50 to 1.20 ms on WebGPU and from 1.20 to 0.90 ms on WebGL 2. Minimap refresh and total PNG export became slower in both pairs, and the 16.8 ms frame p99 matched. These are dry-run observations. The strict M5 pairs and adoption decision remain open.

### Apple M5 presenter checks

The prepared `e01e6fe9` site and its installed candidate tarball reproduced their h3 hashes on the AC-powered M5. Chrome 158.0.8127.36 ran one CPU/pilot pair per backend. All four launches reproduced the same tick-144 world hash, minimap and 3× PNG. Each reported zero GPU errors and late compiles.

| Backend and presenter | Paint median | Minimap mean | End-to-end PNG median | Frame interval p99 |
| --- | ---: | ---: | ---: | ---: |
| WebGPU CPU | 1.10 ms | 0.020 ms | 4.2 ms | 16.8 ms |
| WebGPU pilot | 0.80 ms | 0.950 ms | 6.7 ms | 16.8 ms |
| WebGL 2 CPU | 0.90 ms | 0.015 ms | 4.1 ms | 16.8 ms |
| WebGL 2 pilot | 0.60 ms | 0.880 ms | 10.9 ms | 16.8 ms |

These are diagnostic pairs in CPU-first order. Background CPU ranged from 0.66 to 1.25 cores during the four launches. A separate strict WebGPU attempt stopped after three dirty CPU-presenter launches and sealed zero pairs. The pilot reduced paint time in these observations while minimap refresh and PNG export took longer. Adoption still requires the counterbalanced M5 series. [Raw launch windows, replay hashes, screenshots, telemetry and input pins](070-pyre-pilot/m5-e01e6fe9-presenters.tar.gz)
