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
