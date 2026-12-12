# 0.7.0 2D paired benchmarks

Run a case with a pinned engine commit, fresh Chrome profiles, and the same output on each path. The default strict runner rejects launches that exceed the machine health limits. Since `e28904c`, two Zorza sequences calibrate the A/A margin and a separate pair verifies it. Earlier three-sequence reports shared a control between calibration and verification. Diagnostic runs record the raw measurements.

```sh
node bench/render2d/features.ts --case cameras --backend webgpu --ref 854f4f3
node bench/render2d/features.ts --case targets --backend webgl2 --ref 854f4f3
node bench/render2d/features.ts --case data448 --backend webgpu --ref 854f4f3
node bench/render2d/features.ts --case data896 --backend webgl2 --ref 854f4f3
node bench/render2d/features.ts --case hooks --backend webgpu --ref 854f4f3
```

Use `--reps 1 --diagnostic` to check a workload and its output hashes before reserving nine pairs. The data rows stage the `v0.6.0` RGBA path, the candidate colour map path, PixiJS 8.22 and Canvas2D. The contour row renders the same 896 × 504 `r32float` field through Zorza's sprite hook, PixiJS's custom mesh shaders and a CPU Canvas2D loop. It takes GPU timings in a separate phase after the capped CPU frames. The camera row uses one camera update per capped frame, followed by repeated 60-step sweeps for CPU measurement at microsecond scale.

## macOS timing evidence

On Apple M5, Chrome 158.0.8127.36, forced WebGPU Metal, the contour diagnostic matched the Canvas2D reference exactly by SHA-256. Native and PixiJS launches each recorded 24 GPU samples. The native GPU median varied from 0.0655 to 0.1311 ms across the three same-engine controls, and PixiJS recorded 0.0655 ms. Capped-frame p99 was 16.8 ms across all paths. The controls and sample count leave the GPU comparison unqualified.

The strict camera run accepted zero launches. Its three attempts at the first launch recorded 2.19, 1.71 and 1.69 foreign CPU cores, and 22%, 13% and 11% idle GPU use. These readings exceeded the quiet-machine thresholds of 0.5 CPU cores and 10% idle GPU use. See the [camera diagnostic](070-2d-cameras.md), [target and readback diagnostic](070-2d-targets.md) and [colour-map correctness](070-2d-data.md).

## Linux timing evidence

On Ryzen 9 9900X, Radeon RDNA 4, Chrome 158.0.8127.107, the strict contour WebGPU run accepted three full groups before group four's repeated control exceeded the foreign CPU limit. Native median GPU busy time was 0.00892 ms and PixiJS recorded 0.00900 ms. The two native controls recorded 0.00876 and 0.00880 ms. Native CPU time was 0.619 ms and Canvas2D recorded 0.428 ms. The GPU difference is small relative to the controls. Both output hashes matched.

## Additional Mac diagnostic launches

All four cases matched output on Apple M5, Chrome 158.0.8127.36. These runs recorded battery power and do not qualify for the performance gate.

| Workload | Native result | Comparison |
|---|---:|---|
| 448 × 252 colour map, WebGPU mean CPU time | 0.119 ms | 1.135 ms for the 0.6.0 RGBA path, 0.896 ms for PixiJS, 0.389 ms for Canvas2D |
| 500 labels and zoom sweep, WebGPU mean CPU time | 1.22 µs | 1.33 µs for the CSS viewport |
| 3× capture, WebGL 2 median readback after fence polling change | 4.40 ms | 6.10 ms for PixiJS, 2.30 ms for Canvas2D raw RGBA |
| 896 × 504 contour hook, WebGL 2 median GPU time | 0.359 ms | 0.160 ms for PixiJS |

The colour map submitted 225,792 bytes per update, compared with 451,584 for the RGBA paths. Capped-frame p99 was 16.8 ms in the WebGL 2 capture and contour launches. The sampled WebGL 2 contour CPU cost was 0.212 ms, compared with 0.590 ms for Canvas2D.

## Resuming a strict comparison

If machine health stops the run, use `--resume /path/to/earlier-report.json` in the same pinned checkout on the same host. The runner retains completed clean groups and reruns the incomplete group in its declared order. The new report includes the earlier stop and invalidated incomplete samples. Candidate and baseline revisions, fixture revision, vendor versions, hardware, browser flags and output hashes must continue to match. For an older pinned checkout whose original runner lacks `--resume`, copy the updated runner into `bench/render2d/features-resume.ts` there and invoke that file. Keep the original runner and fixture files at the measured revision.

## WebGL 2 contour presentation cost

On Apple M5, the native contour, Pixi's direct contour and Pixi's contour through an sRGB render texture and full-screen presentation pass produced the same digest. The last lane decodes the sRGB texture and applies the same display transfer as Zorza's linear-blend path. The direct Pixi case can write the binary red and blue contour values straight to the canvas because the fixture has no translucent overlap and each channel is either zero or one.

| 896 × 504 contour, 24 GPU samples | Median GPU time | Mean CPU time |
|---|---:|---:|
| Zorza | 0.236 ms | 0.239 ms |
| PixiJS direct | 0.164 ms | 0.449 ms |
| PixiJS sRGB render texture and presentation | 0.275 ms | 0.771 ms |

The direct Pixi comparison still applies to the release workload. The matched-path profile measures the cost of the presentation work separately from the contour itself. The Mac launches were on battery.

## Split WebGL 2 contour timings on Linux

On h3, Chrome 158.0.8127.107 and Radeon WebGL 2, four counterbalanced launch groups compared the direct Pixi mesh, Pixi through the matching sRGB path, and Zorza before and after a hook-only submission change. All sixteen launches produced the same 896 × 504 RGBA digest with zero GPU errors. The split timer queries use a pre-uploaded field on all lanes. The first interval includes setup through the contour draw; the second includes the transition and presentation draw. These intervals came from a separate series from the whole-paint timer.

| Path | Whole-paint GPU time | Frozen contour phase | Frozen presentation phase |
|---|---:|---:|---:|
| Zorza | 0.01788–0.02392 ms | 0.01116–0.01144 ms | 0.00932–0.00936 ms |
| PixiJS direct | 0.02220–0.03080 ms | 0.01336–0.01368 ms | One draw |
| PixiJS matched sRGB target | 0.03524–0.03776 ms | 0.02236–0.02244 ms | 0.02278–0.02296 ms |
| Zorza hook submission change | 0.01780–0.02392 ms | 0.01120–0.01126 ms | 0.00932–0.00936 ms |

The split confirmed one contour draw and one sRGB presentation draw for Zorza. The hook-only change skips rebinding the already bound scene buffer, setting an optimized-out derivative uniform, and reselecting texture unit zero when the hook has no extra samplers. Mean CPU submission and upload time fell from 0.104–0.174 to 0.089–0.114 ms in the four paired diagnostic groups. GPU timings were effectively unchanged. The presentation draw transfers the linear-blended target's exact sRGB bytes to the default framebuffer. Direct Pixi can skip this work for the binary opaque fixture and remains the official comparator. The earlier Mac loss and the Linux diagnostics leave the formal GPU gate open.

The stock WebGL 2 fixture passed 14 checks on both builds and its screenshots had the same SHA-256. The hook fixture passed eight checks on each hardware backend, including texture parameters, derivatives and capture. Fourteen focused renderer and hook tests passed.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-2d-hooks-h3-partial.json`, `bench/results/070-2d-mac-diagnostics.json`, `bench/results/070-2d-webgl-contour-phases-h3.json` and `bench/results/070-2d-webgl-srgb-profile.json`.
