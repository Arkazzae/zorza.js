# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**15 December 2026. Development preview through `89f9761e`.** The package still declares 0.7.1. The release decision, version change, tag and publication are pending.

## Evidence checkpoints

| Revision | Scope |
| --- | --- |
| `94ae80be` | Published 0.7.1 reference for API, image and startup comparisons. |
| `631435d7` | The earlier Apple M5 GPU manifest passed 162/162 page runs. Some pages reported pending or skipped subchecks. The final-readback error checks came later. |
| `cff36f83` | Ten clean 900-frame heap windows on Linux AMD covered five scenes on both backends. |
| `d00fb4d7` | [CI passed 4/4 jobs](https://github.com/Arkazzae/zorza.js/actions/runs/49450584706), including 54/54 installed-package checks. All 102 model hashes on AMD matched 0.7.1. Separate runs covered the [project generator](../guides/init.md), [offline playground](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/start/playground.md), GI, cluster LOD, [moving portal cut](status-0.7.2.md#combined-scene), uncapped rendering and cold load. |
| `ffd8dc22` | Build, type checking and architecture passed after changes to benchmarks, tests, tooling and the [2D guide](../guides/2d.md#draw-a-square-in-javascript). The engine and shader sources match `d00fb4d7`. |

Focused temporal and ASTC checks now cover the corresponding sources at `a26f44aa`. `50dea9e0` applies the exact normalized Brotli startup ceilings. Measured startup and first-frame budgets pass with the source trees in `89f9761e`. Full qualification is still in progress.

See the [verification record](status-0.7.2.md#verification-scope) for sample counts, controls and limits. [Earlier integration checkpoints](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/development/state-0.7.2.md#evidence-checkpoints) include the interim fixes and narrower runs.

## Work to verify

Use the [qualification procedure](status-0.7.2.md#release-qualification) on one clean candidate. Record the fixture, camera, inputs, backend and hardware with each result. Keep skipped subchecks, noisy runs and known failures visible.

### Rendering and geometry

- **Temporal views.** The [focused flight and trail checks](status-0.7.2.md#temporal-flight-and-trails) passed with the render trees in `a26f44aa`. Native 4K WebGPU met the rail variance limit at lower contrast, still above the historical minimum. The motion fixtures recorded smaller WebGPU trails. Residual trails can still be visible. On 15 December 2026 the release owner moved them to 0.7.4. Repeat the two-resolution flight, moving-light and occlusion checks on the final candidate.
- **Glass, water and atmosphere.** Measure glass roughness 0, 0.5 and 1 across scales and odd viewports. Allow at most three codes from full scale and four between backends. Check depth edges, fallback reflections, light transport and resource counts after teardown. Repeat the [combined scene review](../../examples/confluence-check/README.md#review-a-moving-portal-cut) after rendering changes.
- **GI and cluster LOD.** The [room bake and WebGPU instance criteria](status-0.7.2.md#gi-and-cluster-lod) passed at `d00fb4d7`. The timings against discrete levels and on terrain are separate diagnostics. Cluster selection and GI proxy cuts stay in the benchmark. Keep the ray count and total triangle budget with each proxy result.
- **Materials and geometry.** Retain the independent matcap ramp, nonempty coverage and one-code tolerance. Check moving-camera updates on the 84,000-triangle fixture inside a hysteresis band. The target is zero allocation and a median cost at most 10% of rebuilding. Check delayed and failed preparations, convergence, caps and shared edges. Preserve the 0.7.1 extrusion byte fixture and the three.js shape comparison.

### Packer and package

- **Texture formats.** The [single-thread encoding check](status-0.7.2.md#texture-encoding) passed all seven ETC2/EAC profiles. The revised ASTC encoder preserved the tested bytes. It met the KTX limit in 12/30 PSNR-matched profiles and 8/30 at fixed `medium`. On 15 December 2026 the release owner moved the ASTC time limit to 0.7.4. Test malformed and over-budget inputs, cancellation, alpha-preserving variants, native uploads and fallback images separately.
- **Startup.** At `d00fb4d7` all four starts met the limits exactly. All [20 first-frame workloads](status-0.7.2.md#first-frame) met the byte and import-round limits. The later 3D WebGPU start at `f052e825` was 42 B over the normalized Brotli ceiling. The import order fix in `89f9761e` restored 4/4 starts and 20/20 first-frame entries under the exact rule in `50dea9e0`. Recheck both tables with the same async entry point and the controls for optional GPU block uploads. Report latency separately.

### 2D, physics and device coverage

- **2D.** Compare one texture, 16 and 17 textures, label edits, groups, clipped panels, masks, camera-aware input and pose sync. Measure upload bytes for a single changed label as well as allocations and draws. Repeat the [PixiJS comparison](../../bench/render2d/pixi-compare/README.md) on the final build.
- **Physics.** Check energy, locks, thin bodies and joint allocations. Review the [anchor and contact trade-off](status-0.7.2.md#physics-diagnostics) and extreme centre-of-mass offsets. The five added benchmark scenes have single-seed diagnostics for all 22 supported adapter combinations.
- **Replays.** Node, Chrome, Firefox and the JavaScriptCore shell each matched 539 digests from 17 scenes at `d00fb4d7`. Safari itself remains unverified. On 15 December 2026 the release owner moved Safari browser replays to 0.7.4. They run with `node tools/replay-browsers.ts --browsers safari` on a Mac with Safari automation enabled.
- **Devices.** No phone test result is recorded. On 15 December 2026 the release owner moved phone tests to 0.7.4. With a connected Android phone and adb, they run with `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` after a build. Desktop emulation cannot establish phone support. iOS requires a separate check.
- **Cross-engine measurements.** The [WebGL 2 pilot](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host) at `fbadc1ff` confirmed hardware rendering with `XC_GL_PROFILE=h3`. One repetition left all 12 comparisons undecided. Verify each engine variant's image before a timed comparison. Keep this separate from the 0.7.1 workloads.

## Before release

Record a clean source run, installed tarball, GPU manifest at 300 intervals, all 51 reference models per backend, five render workloads, heap and cold load on the same candidate. Review the experimental API boundaries, including temporal views, tessellation and budgeted atmosphere updates, with the release owner. Update the [evidence table](status-0.7.2.md#verification-scope) and [upgrade notes](release-notes-0.7.2.md#changes-for-existing-scenes) before changing the version.
