# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**14 December 2026. Candidate under test at `832bf4ab`.** The checkout still declares 0.7.1. The release decision, version change, tag and publication remain separate.

## Where we are

| Revision | What it identifies |
| --- | --- |
| `94ae80be` | The published 0.7.1 reference for API, image and startup comparisons. |
| `41979141` | The [previous handoff](https://github.com/Arkazzae/zorza.js/blob/41979141/docs/development/state-0.7.2.md). It already included whole-view cluster cuts, the benchmark GI proxy, temporal fixes, texture runtime support and initial decoder limits. Its historical tests covered several earlier revisions. |
| `c8b72c66` | Integration of worker GI, pack budgets, decoders, texture encoding, production diagnostics, first-frame checks, material presets, glass and volume fixes, tessellation, extrusion, physics, 2D and test infrastructure. [Results at this revision](status-0.7.2.md#verification-scope) include a stale diagnostics table and a failed WebGPU matcap check. |
| `98eefbb8` | Regenerated diagnostics, tighter KTX2 and block checks, five additional physics scenes, 2D panels, tiling, clipping and masks, shader coverage, and a deterministic cluster LOD equal-depth control. |
| `8d380b9e` | The GPU manifest includes the worker GI fixture. The revised matcap check compares samples on the same shaded fragment. It failed on AMD on both backends at this revision. |
| `832bf4ab` | Changed label uploads cover only the modified span. The matcap comparison now accounts for bilinear sampling, and the weather fixture checks silhouettes at both march resolutions. Acute bevels, locked hinges and replay selection have new guards. The qualification runner checks its inputs on resume and remote device setup preserves existing Android mappings. |

## Work to verify

Use the [qualification procedure](status-0.7.2.md#release-qualification) for the combined candidate. A check on one branch or an earlier commit covers only that revision. Keep the fixture, camera, inputs, backend and hardware with each result.

### Rendering and geometry

- **Material presets.** The revised 10 km matcap reference passed in the [focused AMD run](status-0.7.2.md#verification-scope). Keep the independent ramp, nonempty coverage and one-code tolerance in the full pass.
- **Glass, atmosphere and temporal views.** Measure roughness 0, 0.5 and 1 across scales and odd viewports. Allow at most three codes from full scale and four between backends. Check depth edges, resource counts after teardown, the combined scene's moving cuts and the two-resolution rail comparison.
- **GI.** Compare the serial and worker fields, including visibility and probe offsets, with changing lights and geometry, bounce generations and stale replies. Keep setup, transfer and solve costs separate. Repeat the Cornell edge tests and the [room measurements](../../bench/gi/README.md).
- **Geometry.** Measure moving-camera updates on the 84,000-triangle fixture inside a hysteresis band. The target is zero allocation and a median cost at most 10% of rebuilding. Check delayed and failed preparations, convergence and cap behaviour. Retain the 0.7.1 extrusion byte fixture and the three.js shape comparison.
- **Cluster LOD.** Check instance ordering and the zero-error image before interpreting the WebGL 2 comparison. Record the corner experiment separately from the whole-view cost. Keep the [simplification, selection and proxy conditions](plan-0.7.2.md#2-cluster-lod-hierarchy-and-selection) with their measurements.

### Packer and package

- Replay malformed and over-budget inputs across Draco, Basis, Zstandard, KTX2 and meshopt. Exercise cancelled encoder jobs and verify alpha-preserving variants on both backends. Compare output bytes, warnings, statistics and contents with the available reference corpus.
- Keep package tests for readable CLI errors, full development messages and production codes. Recheck the ten first-frame workloads after integration. The earlier 69-file count came from a top-level-await fixture. The grouped fixture with an async entry point gives the [measured counts](status-0.7.2.md#first-frame). Use the same entry pattern when comparing revisions.
- Review measured startup and first-frame budgets on the final tree. Retain the positive and negative checks for optional GPU block uploads.

### 2D, physics and device coverage

- **2D.** Compare one texture, 16 and 17 textures, label edits, groups, clipped panels, masks, camera-aware input and pose sync. Measure upload bytes for a single changed label as well as allocations and draws. Compare the same image against PixiJS.
- **Physics.** Check hinge energy, locked axes, thin bodies and allocations for each joint. Run the eleven original scenes plus terrain, triangle mesh, compound, ragdoll and character scenes. Record adapter gaps and compare like-for-like geometry, body counts and steps.
- **Replays.** Node and Chrome matched on the candidate. Firefox and Safari remain unverified. Run `node tools/replay-browsers.ts --browsers chrome,firefox,safari` where those browsers and their automation drivers are available. Compare the 539 recorded hashes from 17 scenes. Name the engines actually run.
- **Devices.** `tools/shot.ts` supports `--cdp` and `--device android` with adb. After a build, run `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` on a connected phone. A fake endpoint or an adb shim provides no hardware evidence. The Android path does not cover iOS.
- **Cross-engine measurements.** Review PlayCanvas per-instance colour against the grouped control. Verify parity and the hardware renderer before using the [paired analysis](../../tools/bench/cross-engine.ts) for three.js, Babylon.js and PlayCanvas. Reject software-rendered WebGL results.

## Before release

Record a clean source run, the installed tarball, GPU manifest, reference images, workloads, heap and cold-load results against a single candidate. Preserve failures and noisy measurements. Review the experimental API boundaries, including temporal views, tessellation and budgeted atmosphere updates, with the release owner. Update the [evidence table](status-0.7.2.md#verification-scope) and [upgrade notes](release-notes-0.7.2.md#changes-for-existing-scenes) before changing the version.
