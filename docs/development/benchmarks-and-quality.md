# Benchmarks and quality

Quick guide for engine developers: which suite to run after a change, and where the full methodology lives.

## Suite documentation

| Suite | Full specification |
| --- | --- |
| Overview, CLI flags, Linux setup | [bench/README.md](../../bench/README.md) |
| Render benchmark (CPU/GPU/heap/load) | [bench/render.md](../../bench/render.md) |
| Physics suite, `bench-physics.ts`, `pile-gate.ts` | [bench/physics/README.md](../../bench/physics/README.md) |
| Visual quality suite (45 glTF cases) | [bench/quality/README.md](../../bench/quality/README.md) |
| 0.5.0 performance release plan & gates | [Plan 0.5.0](plan-0.5.0.md) |

CI runs none of these suites (the render and quality suites need a hardware GPU and take minutes to hours). On Linux, configure the gamescope wrapper in [GPU testing](gpu-testing.md) before running browser suites.

## When to run what

| What you changed | Run |
| --- | --- |
| Rendering or material feature | Quality suite on affected models before and after:<br>`node tools/bench.ts --suite quality --models A,B --tolerance-from <run>` |
| Culling, sorting, uploads, instancing, shadows, or lights | `node tools/bench.ts --quick --suite render` on a quiet machine, plus `tools/shot.ts` on affected viewer scenes |
| Code on the per-frame path | `tools/shot.ts` (`heap.growthBytes` over 300 frames) and the render suite's 900-frame heap window |
| Asset packing or pack reader | `node tools/bench.ts --suite render --scenes load --engines zorza` and `node tools/pack.ts --inspect` |
| Physics solver, narrow phase, or sleeping | `npm test`, `node tools/bench-physics.ts`, and `node test/physics/pile-gate.ts --json` before/after + `--compare` |
| Publishable speed claim | `node tools/bench.ts --strict` on an idle machine (both render and physics suites) |

## Verification gate

Per [ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules), a rendering or material change is ready to merge when:

1. Every quality-suite model listed for the feature has verdict `agrees` against both three.js and Babylon.js.
2. Zero previously agreeing models regress.
3. Any `*` (packer/reader warning) or `†` (disputed-tile) agreements are reviewed and documented.
4. `tools/shot.ts` reports zero console/GPU errors, zero `lateCompiles`, and flat heap growth over 300 frames.
