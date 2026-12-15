# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**15 December 2026. Development preview through `cc4ce85a`.** The package still declares 0.7.1. The release decision, version change, tag and publication are pending.

## Evidence checkpoints

| Revision | Scope |
| --- | --- |
| `94ae80be` | Published 0.7.1 reference for API, image and startup comparisons. |
| `631435d7` | The earlier Apple M5 GPU manifest passed 162/162 page runs. Some pages reported pending or skipped subchecks. The final-readback error checks came later. |
| `cff36f83` | Ten clean 900-frame heap windows on Linux AMD covered five scenes on both backends. |
| `d00fb4d7` | [CI passed 4/4 jobs](https://github.com/Arkazzae/zorza.js/actions/runs/49450584706), including 54/54 installed-package checks. All 102 model hashes on AMD matched 0.7.1. Separate runs covered the [project generator](../guides/init.md), [offline playground](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/start/playground.md), GI, cluster LOD, [moving portal cut](status-0.7.2.md#combined-scene), uncapped rendering and cold load. |
| `ffd8dc22` | Build, type checking and architecture passed after changes to benchmarks, tests, tooling and the [2D guide](../guides/2d.md#draw-a-square-in-javascript). The engine and shader sources match `d00fb4d7`. |
| `cc4ce85a` | Since `12280297`, adds [pack workers](../reference/api/pack.md#packing-on-workers), publishes a prepared scene edit when no frame comes and refuses a negative uniform or attachment offset scale on an instance that cannot mirror. Removes the offline playground and the unpublished `zorzajs/simple` entry. On Apple M5 with Node 26.13.0, Node passed 3,405 of 3,422 tests with 17 skipped and no failures. Type checks including the cluster LOD benchmark, architecture, the error-code table and offline shader validation passed. The package build and all 55 installed-package checks passed. [CI passed 4/4 jobs](https://github.com/Arkazzae/zorza.js/actions/runs/49560067447). No GPU manifest run or other part of the full qualification was repeated. |

Focused temporal and ASTC checks now cover the corresponding sources at `a26f44aa`. `50dea9e0` applies the exact normalized Brotli startup ceilings. `e315e5e1` lowered both 3D start Brotli ceilings by 54 B and `7b2d5c70` lowered the first-frame ceilings to the measured sizes. `8e58bd52` then raised the 18 3D first-frame rows by 316 B minified for the negative-scale refusal, with the four start bundles unchanged. At `cc4ce85a` all four starts and 20 first-frame entries measure exactly at these ceilings. Full qualification is still in progress.

See the [verification record](status-0.7.2.md#verification-scope) for sample counts, controls and limits. [Earlier integration checkpoints](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/development/state-0.7.2.md#evidence-checkpoints) include the interim fixes and narrower runs.

## Work to verify

Use the [qualification procedure](status-0.7.2.md#release-qualification) on one clean candidate. Record the fixture, camera, inputs, backend and hardware with each result. Keep skipped subchecks, noisy runs and known failures visible.

### Rendering and geometry

- **Temporal views.** The [focused flight and trail checks](status-0.7.2.md#temporal-flight-and-trails) passed with the render trees in `a26f44aa`. Native 4K WebGPU met the rail variance limit at lower contrast, still above the historical minimum. The motion fixtures recorded smaller WebGPU trails. Residual trails can still be visible. On 15 December 2026 the release owner moved them, and the repeat of the two-resolution flight, moving-light and occlusion checks, to 0.7.4.
- **Glass, water and atmosphere.** Measure glass roughness 0, 0.5 and 1 across scales and odd viewports. Allow at most three codes from full scale and four between backends. Check depth edges, fallback reflections, light transport and resource counts after teardown. On 15 December 2026 the release owner moved the repeat of the [combined scene review](../../examples/confluence-check/README.md#review-a-moving-portal-cut) to 0.7.4.
- **GI and cluster LOD.** The [room bake and WebGPU instance criteria](status-0.7.2.md#gi-and-cluster-lod) passed at `d00fb4d7`. On 15 December 2026 the release owner moved the repeat of the room check to 0.7.4. The timings against discrete levels and on terrain are separate diagnostics. Cluster selection and GI proxy cuts stay in the benchmark. Keep the ray count and total triangle budget with each proxy result.
- **Materials and geometry.** Retain the independent matcap ramp, nonempty coverage and one-code tolerance. Check moving-camera updates on the 84,000-triangle fixture inside a hysteresis band. The target is zero allocation and a median cost at most 10% of rebuilding. Check delayed and failed preparations, convergence, caps and shared edges. Preserve the 0.7.1 extrusion byte fixture and the three.js shape comparison.
- **Scene edits and negative scale.** Since `63a31225` a prepared scene edit publishes by itself after 50 ms when no frame comes. `80287941` and `df909964` refuse a negative uniform scale, and a negative attachment offset scale, on an instance whose mesh `SceneOptions.stretch` does not list. Node tests cover both. No GPU page has run them. That the refusal allocates nothing rests on reading the code and one manual count. No test in the tree checks it.

### Packer and package

- **Texture formats.** The [single-thread encoding check](status-0.7.2.md#texture-encoding) passed all seven ETC2/EAC profiles. The revised ASTC encoder preserved the tested bytes. It met the KTX limit in 12/30 PSNR-matched profiles and 8/30 at fixed `medium`. On 15 December 2026 the release owner moved the ASTC time limit to 0.7.4. Test malformed and over-budget inputs, cancellation, alpha-preserving variants, native uploads and fallback images separately.
- **Pack workers.** The [pack workers check](../../examples/pack-worker-check/README.md) passed when run by hand in Chrome 158, in an opaque-origin frame and a same-origin frame. Its two manifest cases, `pack-worker-check` and `pack-worker-check-origin`, have not run through `tools/gpu-pass.ts`. No other browser or phone has run the page. An independent review of how the workers handle hostile input is in progress.
- **Startup.** At `d00fb4d7` all four starts met the limits exactly. All [20 first-frame workloads](status-0.7.2.md#first-frame) met the byte and import-round limits. The later 3D WebGPU start at `f052e825` was 42 B over the normalized Brotli ceiling. The import order fix in `89f9761e` restored 4/4 starts and 20/20 first-frame entries under the exact rule in `50dea9e0`. Recheck both tables with the same async entry point and the controls for optional GPU block uploads. Report latency separately.

### 2D, physics and device coverage

- **2D.** Compare one texture, 16 and 17 textures, label edits, groups, clipped panels, masks, camera-aware input and pose sync. Measure upload bytes for a single changed label as well as allocations and draws. On 15 December 2026 the release owner moved the repeat of the timed [PixiJS comparison](../../bench/render2d/pixi-compare/README.md) to 0.7.4.
- **Physics.** Check energy, locks, thin bodies and joint allocations. Review the [anchor and contact trade-off](status-0.7.2.md#physics-diagnostics) and extreme centre-of-mass offsets. The five added benchmark scenes have single-seed diagnostics for all 22 supported adapter combinations.
- **Replays.** Node, Chrome, Firefox and the JavaScriptCore shell each matched 539 digests from 17 scenes at `d00fb4d7`. Safari itself remains unverified. On 15 December 2026 the release owner moved Safari browser replays to 0.7.4. They run with `node tools/replay-browsers.ts --browsers safari` on a Mac with Safari automation enabled.
- **Devices.** No phone test result is recorded. On 15 December 2026 the release owner moved phone tests to 0.7.4. With a connected Android phone and adb, they run with `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` after a build. Desktop emulation cannot establish phone support. iOS requires a separate check.
- **Cross-engine measurements.** The [WebGL 2 pilot](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host) at `fbadc1ff` confirmed hardware rendering with `XC_GL_PROFILE=h3`. One repetition left all 12 comparisons undecided. On 15 December 2026 the release owner moved the timed cross-engine comparison to 0.7.4. It verifies each engine variant's image before timing and stays separate from the 0.7.1 workloads.

## Before release

Record a clean source run, installed tarball, GPU manifest at 300 intervals and all 51 reference models per backend on the same candidate. On 15 December 2026 the release owner moved the five render workloads, heap windows and cold load to 0.7.4, so 0.7.2 makes no speed claim. Review the experimental API boundaries, including temporal views, tessellation and budgeted atmosphere updates, with the release owner. Update the [evidence table](status-0.7.2.md#verification-scope) and [upgrade notes](release-notes-0.7.2.md#changes-for-existing-scenes) before changing the version.
