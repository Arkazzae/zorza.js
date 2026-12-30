# Benchmarks and quality

Quick map for deciding which suite to run after a change. Full commands, flags, and methodology live under [`bench/`](../../bench/README.md):

- Overview, flags, and Linux setup: [bench/README.md](../../bench/README.md)
- Render suite (CPU, GPU, heap, load): [bench/render.md](../../bench/render.md)
- Physics suite, `bench-physics.ts`, and `pile-gate.ts`: [bench/physics/README.md](../../bench/physics/README.md)
- Visual quality suite (51 cases, including ambient and HDR lighting): [bench/quality/README.md](../../bench/quality/README.md)
- 2D suites and options: [renderer](../../bench/render2d/README.md) and [physics](../../bench/physics2d/README.md)
- Published reports by workload: [results index](../../bench/results/README.md)
- 0.8.0 release checks: [plan, section 11](plan-0.8.0.md#11-checks-carried-from-072); [0.7.0 qualification commands](../../bench/qualification-070.md)

CI doesn't run any of these suites because the GPU runs need real hardware and take minutes to hours. On Linux, configure the gamescope wrapper in [GPU testing](gpu-testing.md) first.

## When to run what

| What you changed | What to run |
| --- | --- |
| Rendering or material feature | Quality suite on the affected models before and after: `node tools/bench.ts --suite quality --models A,B --tolerance-from <run>` |
| Culling, sorting, uploads, instancing, shadows, or lights | `node tools/bench.ts --quick --suite render` on a quiet machine, plus `tools/shot.ts` on affected viewer scenes |
| Anything on the per-frame path | `tools/shot.ts` (`heap.growthBytes` over 300 frames) and the render suite's 900-frame heap trace |
| Packing or pack reader | `node tools/bench.ts --suite render --scenes load --engines zorza` and `node tools/pack.ts --inspect` |
| Physics solver, narrow phase, or sleeping | `npm test`, `node tools/bench-physics.ts`, and `node test/physics/pile-gate.ts --json` before/after + `--compare` |
| Publishable speed numbers | `node tools/bench.ts --strict` on an idle machine |

## Merge gate for rendering changes

> [!IMPORTANT]
> Per [ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules), a rendering or material feature is ready when every quality-suite model for it hits `agrees` against both three.js and Babylon.js, zero previously agreeing models regress, any `*` or `†` marks are reviewed, and `tools/shot.ts` reports zero errors, zero `lateCompiles`, and flat heap growth over 300 frames.

## Relative base in an opaque sandbox

Measured with the installed package and Vite 8.4.0 in `tools/serve.ts --mode opaque`: a build with Vite's default `base: '/'` is blocked before any script runs. The `base: './'` build starts on WebGPU, and on WebGL 2 when WebGPU is unavailable. [Running in restrictive embeds](../guides/restrictive-embeds.md) gives the setting to game authors.

## 0.9.0 image comparison

The [quality suite](../../bench/quality/README.md) compared the renderer at `93fb925ec` with 0.8.2 (`c07ae3b50`). Both used Chrome 158.0.8127.88 under Linux on an RTX 4070 SUPER, 1280 × 960 pixels, glTF Sample Assets `e124e8d8`, three.js 0.187.0 and Babylon.js 9.38.0. Each backend kept all 51 verdicts. The reference images matched between runs.

| Backend | Agree | Differ | References disagree | Identical Zorza RGB images | Changed pixels above 2/255 | Peak channel change |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| WebGPU | 47 | 1 | 3 | 50/51 | 405 | 76/255 |
| WebGL 2 | 46 | 2 | 3 | 50/51 | 6 | 12/255 |

Only `TextureTransformMultiTest` changed. The pixel counts use the largest absolute channel difference at each of its 1,228,800 pixels. It still agrees on both backends. `PotOfCoalsAnimationPointer` differs on both, as does `EnvironmentAndLights` on WebGL 2. The references disagree for `DispersionTest`, `EnvironmentOrientation` and `EnvironmentSpecular`.

### Frames with both options off

The [frame test](../../test/render/optional-frame.test.ts) uses instrumented devices. It renders 24 frames at 160 × 90 with 4× MSAA, including a cut, with occlusion and upscaling off. The draw and pass sequences, live resource counts, target bytes and texture bytes matched 0.8.2 (`c07ae3b50`) for plain rendering and native TAA.

| Backend | Plain buffers | Plain textures | TAA buffers | TAA textures |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 21 | 14 | 25 | 18 |
| WebGL 2 | 4 | 13 | 7 | 19 |

The existing material uniform grew by 16 bytes for the fade control. The tests saw no new GPU object, synchronous readback, late compilation or device error after startup. The [WebGPU allocation probe](../../test/render/upscale-alloc.test.ts) measured 0.32 bytes per frame on the plain path and 48.32 with native TAA. These tests complement the browser checks. They cannot detect a fault specific to a driver.

### Candidate comparison on 30 December

We repeated all 51 comparisons per backend using 0.8.2 (`c07ae3b50`, engine tree `cd72aea14ea08d7a`) and the 0.9.0 candidate (`efe5e74ef`, engine tree `1375b688f6aec90f`). These runs used Chrome for Testing 156.0.8078.4 with ANGLE on GL on the RTX 4070 SUPER. The model revision, reference engine versions, resolution and image criteria were the same as above.

All 102 overall verdicts and every per-reference verdict matched the baseline. The 204 reference RGB hashes matched between versions. The only changed Zorza image on each backend was `TextureTransformMultiTest`. Of the 8,425 changed pixels on WebGPU and 8,107 on WebGL 2, the counts above 2/255 and the peak changes matched the table above. That case still agreed with both references. The existing model differences and disagreements between references remained.

## Cloth step cost

The [small sheet comparison](../../test/cloth/compare.ts) on a Core i7-12700K used Node 26.15.0 on Linux. It placed 20 sheets of 12 × 16 points three metres apart in the same wind. Each solver warmed up for 120 ticks. The order alternated over eight rounds of 120 ticks at 60 Hz. The times cover the CPU simulation without drawing or joint uploads.

| Solver | Ticks | Median, ms | p95, ms |
| --- | ---: | ---: | ---: |
| Original development version at `93fb925ec` | 960 | 0.753 | 0.845 |
| Adaptive, cotton preset | 960 | 0.640 | 0.729 |

To repeat, run `node test/cloth/compare.ts <checkout>` on an idle machine with a separate checkout of `93fb925ec`. These sheets swing freely. Contact between folds and collisions with bodies do more work. The [cloth guide](../guides/cloth.md#keep-folds-apart) explains the limits on separating layers.

The [allocation probe](../../test/cloth/alloc-probe.ts) warms each case for 900 steps, then takes the lowest heap increase across six batches of 300 steps. Three runs gave the same readings. These are bytes per step after warmup. They exclude loading and transient costs while the JavaScript engine optimizes code.

| No wall | Box | Patches | Simulation | Moving body and changing detail | Free sheet |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 11.52 | 0.85 | 0.85 | 17.71 | 92.59 | 30.40 |

### Moving curtain

At `33bc99f13`, the [curtain](../../examples/cloth-folds-check/main.ts) drew four meshes with a half-strength shadow. Wind uncovered all 228 sampled points on the floor on each backend. Each transition between simulation detail levels changed zero pixels at the switch. Removing the sheet cleared its shadow and adding it again restored the initial image.

| Chrome 158, RTX 4070 SUPER | WebGPU | WebGL 2 |
| --- | ---: | ---: |
| [Basic cloth checks](../../examples/cloth-check/main.ts) | 13/13 | 13/13 |
| Curtain checks | 8/8 | 8/8 |
| Pixels changed by wind | 50,897 | 51,215 |
| GPU errors during the curtain checks | 0 | 0 |
| Late compiles during the curtain checks | 0 | 0 |

The [composition check](../../examples/compose-check/index.html) also passed the quick test on both backends. Run the three pages from a built checkout with `node tools/gpu-pass.ts --only cloth-check,cloth-folds-check,compose-check`.

For a longer check, we sampled the page heap after garbage collection every 300 frames for 3,000 frames, then ran the usual 300-frame window in [the capture tool](../../tools/shot.ts). The JavaScript heap fluctuated after frame 1,500 on both backends. ArrayBuffer storage stayed flat from frame 300 to 3,000. The final window added 25,436 bytes on WebGPU and 3,256 bytes on WebGL 2, including 4,096 bytes of ArrayBuffer storage on each. These are page totals. The allocation probe above measures the solver separately.

### Retained memory in skinned200

On `6e9640631`, Chrome 158 and an RTX 4070 SUPER, we ran five consecutive windows of 300 frames in the same page. Each backend had three fresh launches, then three more with heap snapshots. The [heap check](../../tools/bench/heap-windows.ts) compares the totals after garbage collection at the end of windows one and five.

| Backend | Median growth | Largest step in windows 3–5 | Median growth with snapshots | ArrayBuffer storage after each window |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 206.6 kB | 12.5 kB | 207.2 kB | 5,610,688 bytes |
| WebGL 2 | 145.6 kB | 10.5 kB | 145.5 kB | 5,463,479 bytes |

Both results called for inspection. WebGL 2 grew in every window. In all six snapshot pairs, V8 instruction streams accounted for the largest increase. The other leading retainers were code, deoptimisation data and lists of dependent code. ArrayBuffer storage stayed constant across the five windows in every launch. We found no growing collection of scene objects. No window reported a GPU error or lost device or context.

Build the render benchmark with `node tools/bench.ts --build-only --suite render --engines zorza,zorza-webgl2`. Then run the following for each engine with the [browser flags for its backend](gpu-testing.md).

```sh
engine=zorza # Use zorza-webgl2 for WebGL 2.
node tools/bench/heap-windows.ts run --root . --out ".shots/heap-$engine" \
  --engines "$engine" --scenes skinned200 --launches 3 --windows 5 --frames 300
```

For the second set of launches, add `--snapshots` and give `--out` a new directory.

### Candidate heap traces

At `efe5e74ef`, Chrome 156.0.8078.4 with ANGLE on GL on the RTX 4070 SUPER completed 16 render launches, including four retries. Every launch passed the image and browser checks. Eight recorded low GPU clocks or other load, so these runs supply no timing claims.

The nine capped launches measured 900 frames each. The table shows retained bytes after forced collections, including every retry. The backing stores of ArrayBuffers stayed the same size in all nine windows. A positive change in one window warrants a longer trace to establish whether growth continues. These whole-page readings include browser and application work.

| Scene | WebGPU, bytes | WebGL 2, bytes |
| --- | ---: | ---: |
| static10k | 89,936 | 22,176 and 27,016 |
| instances100k | 24,412 and 30,056 | 19,780 and 19,092 |
| skinned200 | 21,128 | 20,920 |

```sh
node tools/bench.ts --quick --suite render --scenes static10k,instances100k,skinned200 --engines zorza,zorza-webgl2 --no-load --out candidate-render
```
