# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**15 December 2026. Integration through `567b3dab`.** The checkout still declares 0.7.1. The release decision, version change, tag and publication remain separate.

## Where we are

| Revision | What it identifies |
| --- | --- |
| `94ae80be` | The published 0.7.1 reference for API, image and startup comparisons. |
| `41979141` | [Previous handoff](https://github.com/Arkazzae/zorza.js/blob/41979141/docs/development/state-0.7.2.md). The [verification record](status-0.7.2.md#verification-scope) tracks later integration failures and reruns. |
| `832bf4ab` | The focused AMD run passed the revised matcap and weather checks. Label edits preserve the unchanged span of the GPU buffer. |
| `9ae49cf0` | The temporal allocation probe passed. All 51 WebGPU image hashes on h3 matched `94ae80be`. The Node suite still had seven physics failures. |
| `a8fdcc54` | Includes GI settlement and worker benchmarks, a PixiJS fixture, moving portal controls, live sprite event routing and recovery from failed glyph uploads. All 53 installed-package checks passed. |
| `852d20b8` | Lowered all four [startup limits](status-0.7.2.md#startup-bytes) and added first-frame limits for ten workloads per backend using measurements from `a8fdcc54`. |
| `77358218` | Coupled cone corrections to the anchor reaction. All 59 focused tests passed, including the seven prior failures. Node and Chrome matched 539 replay digests across 17 scenes. |
| `57af1c49` | The macOS Node suite recorded 3,277 passes, six skips and no failures. The six skipped tests passed separately with `--expose-gc`. All 53 installed-package checks passed. |
| `4c3f61b9` | On macOS, the combined digest of 51 WebGPU images matched 0.7.1. All six focused GPU runs passed for 2D, worker GI and Confluence. |
| `06d6f639` and `567b3dab` | The corrected TAA fixture passed 22 checks. The hook fixture now warms its readback context on a painted image. The 16.67 ms first-frame check failed intermittently in paired trials. |

## Work to verify

Use the [qualification procedure](status-0.7.2.md#release-qualification) on one clean revision. Keep the fixture, camera, inputs, backend and hardware with each result. At this checkpoint, the earlier full GPU run and the macOS WebGL 2 comparison were in progress.

### Rendering and geometry

- **Material presets.** The revised 10 km matcap reference passed in the [focused AMD run](status-0.7.2.md#verification-scope). Keep the independent ramp, nonempty coverage and one-code tolerance in the full pass.
- **Glass, atmosphere and temporal views.** Measure roughness 0, 0.5 and 1 across scales and odd viewports. Allow at most three codes from full scale and four between backends. Check depth edges, resource counts after teardown, the [combined scene's moving cuts](../../examples/confluence-check/README.md) and the two-resolution rail comparison.
- **GI.** Compare the serial and worker fields, including visibility and probe offsets, with changing lights and geometry, bounce generations and stale replies. Keep setup, transfer and solve costs separate. Repeat the Cornell edge tests and the [room measurements](../../bench/gi/README.md).
- **Geometry.** Measure moving-camera updates on the 84,000-triangle fixture inside a hysteresis band. The target is zero allocation and a median cost at most 10% of rebuilding. Check delayed and failed preparations, convergence and cap behaviour. Retain the 0.7.1 extrusion byte fixture and the three.js shape comparison.
- **Cluster LOD.** Check instance ordering and the zero-error image before interpreting the WebGL 2 comparison. Record the corner experiment separately from the whole-view cost. Keep the [simplification, selection and proxy conditions](plan-0.7.2.md#2-cluster-lod-hierarchy-and-selection) with their measurements.

### Packer and package

- Replay malformed and over-budget inputs across Draco, Basis, Zstandard, KTX2 and meshopt. Exercise cancelled encoder jobs and verify alpha-preserving variants on both backends. Compare output bytes, warnings, statistics and contents with the available reference corpus.
- The four starts and [ten first-frame workloads per backend](status-0.7.2.md#first-frame) at `57af1c49` exactly match their limits. Recheck after changes with the same async entry point and the controls for optional GPU block uploads. Linux CI passed at both `57af1c49` and `06d6f639`.

### 2D, physics and device coverage

- **2D.** Compare one texture, 16 and 17 textures, label edits, groups, clipped panels, masks, camera-aware input and pose sync. Measure upload bytes for a single changed label as well as allocations and draws. Repeat the [PixiJS comparison](../../bench/render2d/pixi-compare/README.md) on the final build.
- **Physics.** Recheck energy, locks, thin bodies and joint allocations. Review the [larger peak anchor gap and final body overlap](status-0.7.2.md#physics-diagnostics) alongside the lower angular errors. The five added benchmark scenes have single-seed diagnostics for all 22 supported adapter combinations.
- **Replays.** At `57af1c49`, [Linux CI](status-0.7.2.md#verification-scope) matched all 539 digests from 17 scenes in Node, Chrome and Firefox. Safari remains unverified. Run `node tools/replay-browsers.ts --browsers safari` on a Mac with Safari automation enabled.
- **Devices.** `tools/shot.ts` supports `--cdp` and `--device android` with adb. After a build, run `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` on a connected phone. A fake endpoint or an adb shim provides no hardware evidence. The Android path does not cover iOS.
- **Cross-engine measurements.** Review PlayCanvas per-instance colour against the grouped control. Verify parity and the hardware renderer before using the [paired analysis](../../tools/bench/cross-engine.ts) for three.js, Babylon.js and PlayCanvas. Run the [WebGL 2 pilot](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host) with `XC_GL_PROFILE=h3` on h3. The renderer checks through `4c3f61b9` have only been exercised with recorded data and dry runs.

## Before release

Record a clean source run, the installed tarball, GPU manifest, reference images, workloads, heap and cold-load results against a single candidate. Preserve failures and noisy measurements. Review the experimental API boundaries, including temporal views, tessellation and budgeted atmosphere updates, with the release owner. Update the [evidence table](status-0.7.2.md#verification-scope) and [upgrade notes](release-notes-0.7.2.md#changes-for-existing-scenes) before changing the version.
