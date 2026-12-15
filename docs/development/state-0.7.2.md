# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**15 December 2026. Development preview for 0.7.2.** The package still declares 0.7.1. The release decision, version change, tag and publication are pending.

## Evidence checkpoints

| Revision | Scope |
| --- | --- |
| `94ae80be` | Published 0.7.1 reference for API, image and startup comparisons. |
| `631435d7` | Earlier Apple M5 GPU manifest passed 162/162 page runs. Some pages reported pending or skipped subchecks. The 51 model PNGs on each backend matched 0.7.1 by combined digest. |
| `8881166a` | CI passed 4/4 jobs. Chrome and Firefox each matched 539 replay digests across 17 scenes. The Mac quality rerun again matched 0.7.1 for all 51 PNGs per backend. Against three.js and Babylon.js, each backend recorded 47 agreements, three reference disagreements and one Zorza difference (`PotOfCoalsAnimationPointer`). |
| `3b3cd6e2` | CI passed 4/4 jobs and 53/53 installed-package checks. The GPU runner now captures validation errors reported during the final canvas readback. [CI run](https://github.com/Arkazzae/zorza.js/actions/runs/49443256258) |
| `8031255b` | The focused AMD GI and output run passed 8/8. All three receiver variants passed 25/25 checks, including the limited WebGL 2 profile fixed in `f20bffa5`. |
| `fbadc1ff` | Type checking, architecture and the local standalone ZIP checks passed. The one-repetition `static10k` pilot completed 14/14 hardware WebGL 2 launches on AMD. |
| `cff36f83` | [CI passed 4/4 jobs](https://github.com/Arkazzae/zorza.js/actions/runs/49447738736), including 53/53 installed-package checks. On an AMD Radeon AI Pro R9700 the PNG hashes for all 51 models matched the 0.7.1 reference on WebGPU and all 51 matched on WebGL 2. |

The [playground](../start/playground.md), [project generator](../guides/init.md) and [simple scene entry](../reference/api/simple.md) followed `cff36f83`. They need their own qualification.

Earlier checkpoints through `567b3dab` are listed in the [previous state record](https://github.com/Arkazzae/zorza.js/blob/3b3cd6e2/docs/development/state-0.7.2.md#where-we-are).

## Changes since `8881166a`

- The adapter reports effective MSAA after the WebGL sample limit. The plain JavaScript cube passed four Chrome smoke launches across WebGPU, WebGL 2 and two build paths. See the [verification record](status-0.7.2.md#verification-scope).
- The EAC RG11 search and ASTC ranking changes preserve the encoded bytes in the checked vectors. The single-thread P45 rerun at `ac7e26c4` passed 7/7 ETC2/EAC cases. ASTC passed 13/30 against PSNR-matched KTX and 8/30 at fixed `medium`. The ASTC limit remains open. [Texture encoding record](status-0.7.2.md#texture-encoding)
- The standalone browser ZIP workflow validates the extracted files and attaches the checked archive to future GitHub releases on `release.published`. The README links to six examples. [Standalone workflow](../../.github/workflows/standalone.yml) · [Gallery](../../README.md#gallery)

## Work to verify

Use the [qualification procedure](status-0.7.2.md#release-qualification) on one clean revision. Keep the fixture, camera, inputs, backend and hardware with each result. The full GPU manifest at `631435d7` and the two-backend macOS image comparison at `8881166a` are historical checkpoints.

### Rendering and geometry

- **Material presets.** The revised 10 km matcap reference passed in the [focused AMD run](status-0.7.2.md#verification-scope). Keep the independent ramp, nonempty coverage and one-code tolerance in the full pass.
- **Glass, atmosphere and temporal views.** Measure roughness 0, 0.5 and 1 across scales and odd viewports. Allow at most three codes from full scale and four between backends. Check depth edges, resource counts after teardown, the [combined scene's moving cuts](../../examples/confluence-check/README.md) and the two-resolution rail comparison. The Apple 4K native-scale WebGPU flight missed the rail variance criterion, and visible temporal residue in the moving-light test remains open.
- **GI.** Compare the serial and worker fields, including visibility and probe offsets, with changing lights and geometry, bounce generations and stale replies. Keep setup, transfer and solve costs separate. Repeat the Cornell edge tests and the [room measurements](../../bench/gi/README.md). The limited WebGL 2 receiver fix passed the focused AMD rerun at `8031255b`.
- **Geometry.** Measure moving-camera updates on the 84,000-triangle fixture inside a hysteresis band. The target is zero allocation and a median cost at most 10% of rebuilding. Check delayed and failed preparations, convergence and cap behaviour. Retain the 0.7.1 extrusion byte fixture and the three.js shape comparison.
- **Cluster LOD.** Check instance ordering and the zero-error image before interpreting the WebGL 2 comparison. Record the corner experiment separately from the whole-view cost. Keep the [simplification, selection and proxy conditions](plan-0.7.2.md#2-cluster-lod-hierarchy-and-selection) with their measurements.

### Packer and package

- Replay malformed and over-budget inputs across Draco, Basis, Zstandard, KTX2 and meshopt. Exercise cancelled encoder jobs and verify alpha-preserving variants on both backends. Compare output bytes, warnings, statistics and contents with the available reference corpus. The AMD adapter at `bda9eada` lacked native ASTC and ETC2 support. Its BC and image fallback paths worked. The Mac compression checks passed separately. The [single-thread ASTC time limit](status-0.7.2.md#texture-encoding) remains open.
- The four starts and [ten first-frame workloads per backend](status-0.7.2.md#first-frame) at `57af1c49` exactly match their limits. Recheck after changes with the same async entry point and the controls for optional GPU block uploads. Linux CI passed at `57af1c49` and `06d6f639`. The installed package passed 53/53 at `3b3cd6e2`. First-frame timing under load remains open.

### 2D, physics and device coverage

- **2D.** Compare one texture, 16 and 17 textures, label edits, groups, clipped panels, masks, camera-aware input and pose sync. Measure upload bytes for a single changed label as well as allocations and draws. Repeat the [PixiJS comparison](../../bench/render2d/pixi-compare/README.md) on the final build.
- **Physics.** Recheck energy, locks, thin bodies and joint allocations. Review the [larger peak anchor gap and final body overlap](status-0.7.2.md#physics-diagnostics) alongside the lower angular errors. The five added benchmark scenes have single-seed diagnostics for all 22 supported adapter combinations.
- **Replays.** At `57af1c49`, [Linux CI](status-0.7.2.md#verification-scope) matched all 539 digests from 17 scenes in Node, Chrome and Firefox. Chrome and Firefox also matched at `8881166a`. Safari remains unverified. Run `node tools/replay-browsers.ts --browsers safari` on a Mac with Safari automation enabled.
- **Devices.** Phone tests are pending. `tools/shot.ts` supports `--cdp` and `--device android` with adb. After a build, run `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` on a connected phone. A fake endpoint or an adb shim provides no hardware evidence. The Android path does not cover iOS.
- **Cross-engine measurements.** Review PlayCanvas per-instance colour against the grouped control. Verify parity and the hardware renderer before using the [paired analysis](../../tools/bench/cross-engine.ts) for three.js, Babylon.js and PlayCanvas. Through `4c3f61b9`, the renderer checks used recorded data and dry runs. The [WebGL 2 pilot](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host) at `fbadc1ff` confirmed hardware rendering with `XC_GL_PROFILE=h3`. One repetition leaves all 12 speed comparisons undecided. Image parity and the full comparison remain open.

## Before release

Record a clean source run, the installed tarball, GPU manifest, reference images, workloads, heap and cold-load results against a single candidate. Preserve failures and noisy measurements. Review the experimental API boundaries, including temporal views, tessellation and budgeted atmosphere updates, with the release owner. Update the [evidence table](status-0.7.2.md#verification-scope) and [upgrade notes](release-notes-0.7.2.md#changes-for-existing-scenes) before changing the version.
