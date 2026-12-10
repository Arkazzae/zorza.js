# 0.7.0 2D paired benchmarks

Run a case with a pinned engine commit, fresh Chrome profiles, and the same output on each path. The default strict runner rejects launches that exceed the machine health limits. It uses three separate Zorza sequences to calibrate and independently verify the A/A margin. A diagnostic run records raw measurements without a gate verdict.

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

On Ryzen 9 9900X, Radeon RDNA 4, Chrome 158.0.8127.107, the strict contour WebGPU run accepted three full groups before group four's repeated control exceeded the foreign CPU limit. Native median GPU busy time was 0.00892 ms and PixiJS recorded 0.00900 ms. The two native controls recorded 0.00876 and 0.00880 ms. Native CPU time was 0.619 ms and Canvas2D recorded 0.428 ms. The GPU difference is small relative to the controls. Both output hashes matched. [Partial Linux results](070-2d-hooks-h3-partial.json)
