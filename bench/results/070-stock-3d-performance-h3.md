# S5 soft particles on h3

At 1920 × 1080 with 4× MSAA, `particles` draws 20 plumes of 5,000 live particles and a separate soft particle. All four WebGPU engines recorded the same plume counts and soft setting, run the shared closed-form positions, and sample depth rendered by their own backend. `particles100k` is a different scene in which each engine simulates its own particle system. Native `shadows` and `post` still have unresolved reference image differences in the F2 documentation. S5 `particles` is in the F2 manifest. [F2 scene rules](../render.md#collecting-the-macos-release-data)

## Screen against the pinned engines

Zorza.js `2f65acec`, Three.js 0.187.0, Babylon.js 9.38.0, PlayCanvas 2.24.3. h3 used Chrome 158.0.8127.107, AMD Ryzen 9 9900X, Radeon AI Pro R9700 (RADV), and a private Xvfb per launch. The fixed quiet calibration returned 2.985 ms CPU and 0.049 ms GPU. We ended the screen after its first complete repetition to let other work use the host lock. All 12 launches in that repetition were clean. None of the engine rows dropped a capped frame.

| Engine | Capped CPU mean (ms) | Uncapped CPU mean (ms) | Uncapped CPU excluding WebGPU API time (ms) | Capped GPU busy p50 (ms) | Uncapped GPU busy p50 (ms) | Uncapped FPS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Zorza | 0.1447 | 0.0366 | 0.0312 | 0.2499 | 0.2400 | 9,900 |
| Three.js | 0.3587 | 0.1589 | 0.1459 | 0.2358 | 0.2327 | 4,114 |
| Babylon.js | 0.4661 | 0.2198 | 0.2057 | 0.2934 | 0.2790 | 2,885 |
| Babylon.js FAST | 0.2594 | 0.0947 | 0.0851 | 0.3179 | 0.2996 | 5,353 |
| PlayCanvas | 0.3584 | 0.1903 | 0.1798 | 0.2948 | 0.2768 | 3,376 |

Every capped p99 was 16.67 ms. The fastest uncapped CPU was Zorza's. Three.js recorded the lowest GPU busy time in both modes. S5 uses a 1:1 render scale. GPU busy is the median union of GPU pass timestamps across 240 measured frames. CPU uses the mean sync plus render time across 480 frames. The `null` floor is also in the raw data. [Screen raw launches](070-stock-3d-performance-h3/s5-screen.json.gz)

## Opaque colour resolve for depth-only particle frames

The representative capped Zorza frame in the GPU trace spent 0.0733 ms in forward A, 0.0266 ms in the depth resolve, 0.1248 ms in forward B and 0.0344 ms in output. The forward A pass resolved 4× MSAA colour to a 1920 × 1080 opaque texture with an 11,058,620-byte mip chain. Soft particles sample the resolved depth. Opaque colour is used by transmissive surfaces and explicit colour capture. The candidate uses the existing depth split for the particle request and allocates or resolves opaque colour only when the render pass also requests that capture.

## Independent uncapped comparison

Three new counterbalanced repetitions used the same scene, resolution, settings and engine adapters. All nine launches passed strict calibration, replay and GPU health. The baseline engine tree was `c06b57c3ac2b0bc5` and the candidate tree was `2e4327e269f012f9`.

| Engine | GPU busy p50 by repetition (ms) | GPU busy median (ms) | CPU median (ms) | Uncapped FPS median | Uncapped p99 median (ms) |
| --- | --- | ---: | ---: | ---: | ---: |
| Zorza baseline | 0.2431 / 0.2452 / 0.2402 | 0.2431 | 0.0431 | 8,146 | 0.470 |
| Zorza candidate | 0.2226 / 0.2204 / 0.2172 | 0.2204 | 0.0405 | 8,264 | 0.385 |
| Three.js | 0.2336 / 0.2310 / 0.2294 | 0.2310 | 0.1626 | 3,854 | 0.665 |

Across paired repetitions the candidate spent 9.6% less GPU busy time than the baseline and 4.7% less than Three.js (median paired changes, three of three in both cases). The representative uncapped forward A pass in the first repetition fell from 0.0715 to 0.0510 ms. The same trace retained the depth resolve (0.0258 → 0.0270 ms), forward B and output. Every resource census found 11,058,620 fewer texture bytes and the same buffer count in bytes. [Independent uncapped raw launches](070-stock-3d-performance-h3/s5-candidate-gpu.json.gz)

## Independent capped comparison

Two counterbalanced repetitions used the same scene and window settings at 60 Hz. All six launches were clean. Every lane reported frame p99 of 16.67 ms with zero dropped frames and zero GPU errors.

| Engine | Capped CPU median (ms) | Capped GPU busy median (ms) |
| --- | ---: | ---: |
| Zorza baseline | 0.1547 | 0.2479 |
| Zorza candidate | 0.1438 | 0.2262 |
| Three.js | 0.3986 | 0.2353 |

The candidate was faster on the CPU and GPU in both pairs. The timed baseline and candidate produced identical frame 180 screenshots in the first repetition. [Independent capped raw launches](070-stock-3d-performance-h3/s5-candidate-capped.json.gz)

## Pixel and behaviour checks

The regular wall passes the S5 look judge against Three.js and Babylon.js at frames 60, 180 and 420 for both Zorza builds. All eight Zorza baseline/candidate image pairs match across the full decoded RGB buffer, including the hard control and the frame 60 replay of both modes. The soft probe reduced display luma by 21.21, 32.92 and 60.62 levels in both builds, above the two-level threshold. The pinned references also passed each probe. [RGB hashes and depth probes](070-stock-3d-performance-h3/s5-regular-pixels.json)

The shifted wall also passes at frames 60, 180 and 420 against both references. All eight baseline/candidate RGB hashes match again. On the half facing the near panel the candidate reduces display luma by 28.73, 39.78 and 66.05 levels. The far half matches the hard control on all three frames. [Shifted wall hashes and paired probes](070-stock-3d-performance-h3/s5-shifted-pixels.json)

The local full test suite on `27c19c71` with the candidate passed 2,047 tests with four skipped. The focused run passed 58 particle, split, direct, view, transmissive and volume tests. The particle regression test checks the depth resolve and absence of an opaque colour allocation before and after resize, and verifies that explicit colour capture still allocates its target. Type checking passed.

These are 1080p h3 WebGPU diagnostics. F2 still requires the M5, both planned resolutions, the full backend matrix and the independent nine-pair A/A replay against the validated margins. [F2 protocol](../render.md#collecting-the-macos-release-data)
