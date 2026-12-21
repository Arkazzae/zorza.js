# Zorza.js 0.8.0 plan: carried limits, speed and quality

[0.8.0 implementation and checks](status-0.8.0.md) · [0.7.2 implementation and checks](status-0.7.2.md) · [0.7.2 known limits](release-notes-0.7.2.md#experimental-and-known-limits) · [0.9.0 plan](plan-0.9.0.md) · [Hardware testing](gpu-testing.md) · [Performance rules](plan-0.7.0.md#performance-gates)

**16 December 2026.** The reference is the 0.7.2 release, tag `v0.7.2` at `14809a5f`. The figures below come from the revisions named beside them, and each control is measured again at the release before its change.

On this day the release owner decided that everything in progress ships as one release, 0.8.0, and that it may break the public API. Records from 15 December call this work 0.7.4. The earlier 0.8.0 roadmap, with the temporal upscaler and the path tracer, is now the [0.9.0 plan](plan-0.9.0.md). [Section 18](#18-a-clearer-api-without-old-names) is the API and documentation rewrite, and [section 19](#19-image-quality) the image-quality work.

**18 December 2026.** [Section 20](#20-2d-rendering-against-pixijs) adds the 2D renderer work to 0.8.0. The goal is to beat PixiJS at the same image quality on both WebGPU and WebGL 2. A tie leaves that workload open.

Sections 1 to 5 are the five limits the release owner moved from 0.7.2 on 15 December 2026. Sections 6 to 10 come from an outside reading of `dev` at `3b04707e`. Each was checked against the tree, concerns speed or the quality of an image or a simulation, and is in neither the 0.7.2 limits nor the [0.9.0 plan](plan-0.9.0.md).

Section 11 records the six qualification checks and two timing comparisons carried from 0.7.2. Sections 12 to 17 cover the package size gate, the WebGPU glass limit, allocations the tests do not see, the pack workers' failure handling, a duplicated error link and Chrome's start on the hosted runner. The GPU case manifest at 300 frames and the 51 reference models per backend against 0.7.1 stay [0.7.2 release conditions](status-0.7.2.md#release-qualification).

Speed and quality decide every choice below. The amount of code a design needs is not a reason to pick a smaller one. The package keeps no runtime dependency and no WebAssembly. References are read and never copied, and reference binaries are used as black boxes. Changes must stay within the [startup](../../tools/start-ceiling.json) and [first-frame](../../tools/first-frame-ceiling.json) ceilings. [Section 18](#18-a-clearer-api-without-old-names) records the one-time exception for two WebGL 2 rows. A speed claim needs nine clean matched-quality pairs, eight wins and a median above the A/A noise floor.

## Delivery sequence

| Step | Work | Evidence needed to move on |
| --- | --- | --- |
| 1. Reproduce | Measure the carried controls at the 0.7.2 release revision on the hardware named with them. Use the 0.8.0 object API for section 20. | One failing check per section, kept with its inputs, and a 0.7.2 result for each carried check. |
| 2. Green base | `main` gained eight commits after 0.7.2 (`d13a023a` to `7a3bb715`). At `7a3bb715` nine shader-text tests and 20 of 55 package checks fail: the WebGPU start is 542 B and the WebGL 2 start 189 B over its minified ceiling. Remove the growth, compare the 51 reference models with 0.7.2 before any recorded shader hash changes, and check the water fix on both backends. | Every gate passes on the base, with no ceiling raised. |
| 3. Independent work | Sections 1 to 3, 5 to 10 and 12 to 17 in parallel. Each fix starts from its failing check. Section 12 lands before any change that moves start or first-frame bytes, section 13 among them. | The section's gate, on both backends where it draws. |
| 4. Devices | Section 4. The release owner left phones and Safari out of 0.8.0. | Both named as untested in the release notes. |
| 5. 2D rendering | Reproduce the losses and ties in [section 20](#20-2d-rendering-against-pixijs), optimise the existing paths, then measure each added feature against PixiJS. | Matched images and a win for each workload on each backend. |
| 6. Qualify | Source, installed package, GPU manifest, 51 reference models per backend, replays and the checks of sections 11 and 20 on one clean candidate. | A verification record with the revision of every result. |

## 1. ASTC encoding time

**Result: the gate is not met.** 14 of 30 profiles are within 3× of KTX 4.4.2, against 13 before this work. The worst is 8.65×, against 11.61×. Release notes name this as a known limit. On one thread of a Ryzen 9 9900X, a 1024 × 1024 photo takes about 3 s at 4 × 4 and at 6 × 6, against about 0.5 s for KTX at `medium`.

**Method.** [astc-time.ts](../../bench/texture/astc-time.ts) times one thread of our [encoder](../../src/pack/astc.ts) against KTX-Software 4.4.2, at the first of `medium`, `thorough` and `exhaustive` that reaches our PSNR less 0.15 dB. Each encode loops for at least 0.25 s, and the result is the median of nine alternating pairs. Eight held-out 512 × 512 images, none used for tuning, check every quality change.

Our time divided by KTX's on h3, revision `87cd4649`, with the control `1a867d4e` in brackets:

| Profile | 4 × 4 | 6 × 6 | 8 × 8 |
| --- | ---: | ---: | ---: |
| leaf | 8.65 (8.97) | 5.42 (5.87) | 3.49 (3.77) |
| icon | 1.17 (1.43) | 0.41 (1.17) | 0.33 (0.42) |
| ui | 4.93 (7.06) | 6.93 (11.61) | 4.12 (5.09) |
| social | 5.63 (6.20) | 3.81 (4.04) | 3.00 (3.19), just above 3 |
| photo | 5.96 (5.96) | 6.21 (6.69) | 5.04 (5.48) |
| grey | 1.62 (2.01) | 0.92 (1.16) | 2.85 (3.84) |
| greyalpha | 5.29 (6.14) | 6.16 (7.28) | 3.17 (4.00) |
| mosaic | 3.33 (3.99) | 1.91 (2.28) | 1.32 (1.54) |
| normal | 0.23 (0.24) | 0.15 (0.15) | 0.10 (0.10) |
| normal2 | 0.22 (0.22) | 1.21 (1.21) | 0.98 (0.98) |

**The floor flatters us on six profiles.** KTX's `fast` preset already reaches our PSNR on 4 × 4 icon, social and mosaic, 6 × 6 leaf and mosaic, and 8 × 8 icon. Against `fast` the ratios there are 1.08, 14.4, 6.71, 11.3, 3.05 and 0.31, so 6 × 6 mosaic passes at `medium` and would fail at equal quality.

**What landed.**

- Repeated blocks reuse their bytes, through a table keyed by the texels. The output is the same on every profile. The time falls to 0.65 of the control on 6 × 6 UI and to between 0.38 and 0.74 on icons; noise costs at most 0.5%.
- 4 × 4, 6 × 6 and 8 × 8 search at most three partitions, since four were chosen in at most 0.28% of blocks. PSNR falls by at most 0.030 dB, and no matched preset changes.

**What was tried and dropped.**

- Stopping once a candidate's estimate is above five times the best measured error: held-out 6 × 6 softdot lost 1.12 dB of alpha. The model's error is too wide for a safe margin.
- One partition for blocks that are nearly exact: held-out 4 × 4 uvgrid lost 0.54 dB.
- Reusing line factorisations: same bytes, at most 1% faster.

**Why it stops here.** No function takes more than 17% of the time. The 4 × 4 leaf needs 2.9× and 6 × 6 UI 2.3×, while removing the largest phase whole would give 1.6×. This design does not reach 3× at today's quality on one thread. The next step is another execution, on the GPU or on more threads, and belongs to a later release.

**The other gate lines.** PSNR, matched presets and identical bytes across thread counts hold. ETC2/EAC measured 6 of 7: `furnormal512` took 3.18× BC5's time against a limit of 3, with other work on the host. Its code did not change here. Section 11 repeats it beside 0.7.2 in the same run.

## 2. A start in at most ten files under esbuild

**Result: the gate is met except for the file count.** An application bundled by esbuild 0.28.2 now loads 28 files for WebGPU and 34 for WebGL 2 through frame 30, against 72 and 70 at `94eafeb3`. Its Brotli falls by 7.3% and 4.9%. The target of ten files is missed and stays open.

**Problem.** Through frame 30, Chrome on the Apple M5 loaded 72 files for WebGPU and 68 for WebGL 2 at `d00fb4d7`. The target of ten has been open since 0.6.0, when the count was 41. It was 58 at 0.7.0 (`38e18926`). esbuild makes a chunk for every distinct set of entry points that reaches a module, and the engine loads every optional feature through a dynamic import. At 0.6.0, Vite and Rollup placed the same start in 9 to 11 files.

**What landed.**

- [start-barrels.ts](../../tools/start-barrels.ts) plans the barrels from the import graph of the built package, with no list of module names. A stage is a public entry or the target of a dynamic import. A lazy module's import of a module that its stage has already loaded goes through that stage's barrel, and the stage's root imports its barrel last. The sources keep their direct imports; only `dist/` changes, and the barrels sit in `dist/barrels/`, outside the exports.
- A barrel lists a module only when it has code in every reference start that loads the barrel's root. [start-live.ts](../../tools/start-live.ts) writes that list to `tools/start-live.json` from the package built without barrels. Without the list, a module used only by a lazy feature moved into the start: the volume density and the material slots did in a trial.
- The package build fails on a top-level await, and on a rewrite that changes a line count, loads more through an entry used alone, or adds a module to the static graph of any module.
- `tools/check-package.ts` imports each public entry alone in a fresh Node process. It bundles the four reference starts with esbuild against the installed package, holds their file counts under [esbuild-start-ceiling.json](../../tools/esbuild-start-ceiling.json), and runs each start's files in Node in the order the page loads them. The ceiling keeps four files of headroom until the release.
- `node tools/start-live.ts --check` names each module that differs from the committed list. It runs as a step of the package job; whoever merges into `dev` writes the new list.

**Measured on h3**, Chrome 158 on the Radeon AI Pro R9700, at `94eafeb3` without and with the barrels. Brotli is at quality 9 with chunk hashes zeroed:

| Start | esbuild files | esbuild Brotli | Rollup files | Vite files |
| --- | --- | --- | --- | --- |
| 3D, WebGPU | 72 → 28 | −7.3% | 23 → 23 | 24 → 24 |
| 3D, WebGL 2 | 70 → 34 | −4.9% | 23 → 23 | 24 → 24 |
| 2D, WebGPU | 12 → 11 | −0.6% | 3 → 3 | 3 → 3 |
| 2D, WebGL 2 | 10 → 8 | −0.9% | 2 → 2 | 2 → 2 |
| Volume and an edit, WebGPU | 81 → 37 | −5.8% | 32 → 32 | 33 → 33 |
| Volume and an edit, WebGL 2 | 79 → 43 | −3.9% | 32 → 32 | 33 → 33 |

- **The gate lines.** Two runs agree. All four start limits and all 20 first-frame limits hold. No module joins a start under esbuild, Rollup or Vite, and no entry used alone loads more. The volume program was not used to make the list. The pictures at frame 30 match the base, channel for channel.
- **What rose.** Under Vite the 3D rows grow by 19 to 52 B minified, because the barrels change the order of a chunk's imports and with it the short names the minifier picks. Brotli moves by −80 to +3 B a row. This was accepted when the stage landed: Brotli rises by at most 3 B on any row, and an esbuild application loads far fewer files.

**Why ten files is out of reach.** Most of what is left are files that a lazy feature imports directly from outside any barrel, through a module of its own stage:

| Start | Stage roots | Parallel stages | Direct lazy imports | Other |
| --- | --- | --- | --- | --- |
| 3D, WebGPU, 28 files | 6 | 1 | 21 | 0 |
| 3D, WebGL 2, 34 files | 5 | 0 | 27 | 2 |

Merging those files would move code between stages, which this section rules out. The ten-file target was missed when the stage landed, for this reason.

**Gate.** At most ten files per backend through frame 30 under esbuild, in two agreeing runs. All four startup limits and all 20 first-frame byte and import-round limits hold exactly. No module joins the start. File counts under Vite and Rollup do not rise, and Brotli bytes under esbuild do not rise. No public entry used alone loads a module more than before.

## 3. Residual temporal trails

**Problem.** In the [persistence probe](temporal-0.7.2.md#checking-portal-trails) a trail stays visible after a light goes off or an occluder is removed. At `ea86f04a` the moving-light fixture still showed 10/255 of blue on red at frame eight. `a26f44aa` reduced the four WebGPU eight-frame sums by 1.3% to 39.2%.

**Scope.** This section changes the TAA resolve in [WGSL](../../shaders/taa.wgsl.ts) and [GLSL](../../shaders/gl/taa.glsl.ts), for single-camera and per-view use. That resolve remains WebGL 2's temporal path and WebGPU's fallback in 0.9.0. The 0.9.0 upscaler handles rejection in [its own passes](plan-0.9.0.md#u1-and-u2-zorza-temporal-upscaling).

**Host.** All figures come from a Radeon RDNA4 in Chrome 158, on 17 December 2026. WebGL 2 runs on ANGLE's Vulkan backend. Earlier WebGL 2 figures from that day came from Mesa's llvmpipe software renderer, which `--use-angle=gl` selects under Xvfb, and are not used here.

**Control.** On WebGPU, `a26f44aa` and the 0.8.0 line draw the four cases byte for byte alike. The probe settles 64 frames before the change. Eight-frame sums and frame-eight residuals:

| Case | WebGPU | WebGL 2 |
| --- | --- | --- |
| Single view, shutter | 126,920, 5/255 | 270,848, 44/255 |
| Single view, light | 1,376,083, 5/255 | 1,751,198, 17/255 |
| View through a view, shutter | 1,170,325, 33/255 | 1,395,419, 78/255 |
| View through a view, light | 3,247,385, 18/255 | 3,285,801, 28/255 |

**Causes.** From the frame after the change, 80% to 100% of the residual sits in pixels that were not clipped and blend at the base weight of 0.1.

- **A restarted history converges at 0.1.** When the shutter goes, most of the pixels that stay wrong had their history rejected by the depth test: 298 of 328 on WebGPU. The frame after that keeps 90% of one jittered sample, so the pixel needs dozens of frames to converge.
- **A light that goes off is not noticed.** Depth and motion stay the same, and the clip range holds the old colour.
- **A view seen through another view keeps its trail.** The first resolve rejects the history, but the second one sees only a change of colour. A still portal is never drawn by a pass that can read the first view's state.

**What was tried.**

- *History age.* An `r8unorm` attachment held how many frames each pixel's history holds, 2 bytes per pixel per view. A pixel whose history was rejected restarted at zero and took the running mean, 0.1 / (1 − 0.9^(age + 1)). A cut restarted every pixel settled, so the rails stayed equal to the control.
- *Tile means of the light.* The mean log luminance of 16 × 16 tiles finds the light on the flat and wide-striped bands of a single view. On the finest stripes it finds 17 to 22 of 29 tiles. In a view seen through another view, no threshold finds most of the light without false changes under a moving camera. No tile pass was built.

**Result.** The age helped where a pixel stands still:

- A rail revealed in one frame came closer to its settled picture at every scale and width, on both backends. Its error over ten frames fell from 104.8 to 88.4 (WebGPU, 1920, 100%), from 272.7 to 202.8 (WebGPU, 1920, 50%) and from 124.9 to 72.8 (WebGL 2, 3840, 100%).
- The single-view shutter trail fell from 270,848 to 196,179 on WebGL 2, with the frame-eight residual from 44/255 to 21/255. On WebGPU it fell from 126,920 to 107,701.
- Rails, pans and the light cases stayed equal to the control.

It made a rail crossed by a moving occluder worse. The pixels left behind are still, so a test on motion does not exclude them. The frame-to-frame variance there rose from 6.53 to 13.16 (WebGL 2, 3840, 100%, 3 pixels a frame) and from 2.99 to 4.51 (WebGPU, 1920, 100%). The error rose in three of the 36 cases, from 8.51 to 10.54 at worst (WebGL 2, 3840, 50%, 1 pixel a frame).

**Decision.** The age missed two terms set before the runs: the crossing rail, and the single-view shutter's frame-eight residual on WebGL 2 (21/255 against the 16 allowed). It is dropped, and 0.8.0 ships the resolve unchanged. The trails stay a known limit of 0.8.0, which the 0.9.0 upscaler handles.

**Checks kept.** The persistence probe now settles 64 frames and reports each case by band of the wall. The [motion probe](temporal-0.7.2.md#checking-portal-trails) records the rail revealed, crossed and panned at every scale. The WebGL 2 lookup probe passes on the Radeon; an earlier failure came from the software renderer.

## 4. Phones and Safari

On 17 December 2026 the release owner left phones and Safari out of 0.8.0. Neither is tested for this release, and the release notes say so. Desktop emulation cannot establish phone support, and no phone GPU has uploaded native ASTC or ETC2.

Both checks move to a later release. The tools stay as they are: the [Chrome transport over adb](../reference/tools.md#android-and-devtools-targets), untested on a device, and `node tools/replay-browsers.ts --browsers safari` for the 539 replay digests. Drawing in Safari would need a WebDriver transport in the shot runner.

**Gate.** The release notes name phones and Safari as untested. No text of the release claims support or speed on them.

## 5. Clearcoat over glass

**Problem.** A material with both `clearcoat` and `glass` is refused with [`ZEIH9QZ`](../reference/errors.md#zeih9qz), and a packed glTF coat over transmission loads without its coat.

- Draw the coat as the top layer of the glass material on both backends. Add the coat's GGX highlight and its reflection of the environment. Dim everything beneath it by the coat's Fresnel term: the refracted scene capture, the volume's attenuation and the base specular. This is the layering the opaque path already uses.
- Keep the refraction ray and the glass blur as they are. The coat is thin and adds no second refraction.
- Compile the variant only for a scene that declares such a material, and load its text lazily.
- Remove the refusal and the packer's warning together. The error code stays in the history file.

**Gate.** A fixture of our own sweeps coat strength, coat roughness and glass roughness, with and without a volume. It agrees with three.js and Babylon.js under the [documented tolerance](../../bench/quality/README.md#tolerance-disputed-tiles-and-verdicts), and the backends differ by at most four codes. All 51 reference models keep their 0.7.2 hashes on both backends. The startup ceilings hold.

**Result (17 December 2026).** Met, except for the four codes between the backends. A material with both `clearcoat` and `glass` now draws its coat over the glass on WebGPU and WebGL 2, and the packer keeps the coat. All figures are from h3, with WebGL 2 on the Radeon AI Pro R9700 (ANGLE over Vulkan).
- **Against the references.** The fixture sweeps six coats over four glass roughnesses. Under direct light it agrees with three.js and Babylon.js on both backends: the mean difference is 2.3 and 6.0 on WebGPU, and 2.0 and 6.1 on WebGL 2, within the tolerance of 6.16. Under an environment the two references differ from each other by 10.3, so there is no verdict. They differ as much on the spheres without a coat, so the cause is rough glass, not the coat. Zorza.js stays within 2.7 of three.js there.
- **Between the backends.** 0.55% of the fixture's pixels differ by more than four codes under direct light, and 2.48% under an environment. The spheres without a coat differ in the same way, as the existing glass models do (0.11 to 0.23% of their pixels). The coat adds no difference of its own, and this line of the gate was missed when the stage landed.
- **Reference models.** All 51 draw the same image as before on both backends. `examples/clearcoat-check` passes its 18 checks on each.
- **Size.** The WebGPU start grows by 109 B Brotli and shrinks by 186 B minified; WebGPU first frames grow by 49 to 57 B Brotli and `gi-bake` by 78 B. WebGL 2 is smaller on every row, and 2D does not change. The ceilings hold with more than 2 kB to spare on WebGPU. The rise was accepted when the stage landed.
- **Limits.** Where a coat over glass needs more textures than one shader stage may sample, it is drawn without its normal map, then also without its roughness map, then without the coat, with one console warning per material. In the fallback that blends glass without the scene capture, the coat does not dim the background. An edit cannot add glass to a scene, with a coat or without.

## 6. The last reference model that differs

**Problem.** `PotOfCoalsAnimationPointer` has been the one Zorza difference among 51 models since before 0.7.0. The [0.7.0 preflight](../../bench/results/070-quality-preflight.md) measured a local difference of 20.58 from Babylon.js and did not isolate the cause. The model has three materials: the coals, a copper pot with a coat, and a heat dome with specular, transmission and volume. The coat and the transmission sit on different materials, so section 5 does not cover it.

- Isolate before changing anything. Render the model with each material in turn replaced by a neutral one, on both backends, against both references. Attribute the difference to one material and then to one input.
- The records already name three candidates: an occlusion texture the reader dropped, animation pointers to the coat's textures that the packer skips, and the animated thickness of the dome.
- Fix the cause in the reader or the shader. Changing the tolerance is not a fix.

**Gate.** The model agrees with both references on both backends: 48 agreements and no Zorza difference. The other 50 models keep their hashes, apart from any the same cause affected, and each of those is inspected.

**Result (17 December 2026).** Not a fault, so nothing is changed and the first line of the gate stays unmet on purpose. At `0b18508d` on a Radeon host the model still scores 20.58 (WebGPU) and 20.74 (WebGL 2) against Babylon.js, over the limit of 18.46. With 17 edited copies of the file drawn by all three engines on both backends, the difference comes from the copper pot's normal map alone.

The file has no tangents. glTF 2.0 says in section 3.7.2.1 that a client should then calculate them with MikkTSpace, and the packer does. Both references build the frame from screen-space derivatives instead. With the tangents written into the file, Zorza's picture does not change by a single value, the references move toward it, and the model agrees on both backends. Matching the references would leave the standard and change every normal-mapped model without tangents. [The quality page](../../bench/quality/README.md#normal-maps-on-files-without-tangents) holds the figures.

None of the three named candidates plays a part: the copies without occlusion, without the dome's inputs and without animation leave the deciding tile as it was.

The same run shows a second difference, on WebGL 2 only: `EnvironmentAndLights` is over its limit against Babylon.js by 0.0016 and agrees on WebGPU. The [0.7.0 preflight](../../bench/results/070-quality-preflight.md) already had it, and this section missed it. It is no fault of the shading: the backends differ by the scene colour format and by the multisampled edges, and [the quality page](../../bench/quality/README.md#environmentandlights-on-webgl-2) has the measurement. The suite therefore ends 0.8.0 with 47 agreements on WebGPU and 46 on WebGL 2, three disagreements between the references and these two explained differences.

## 7. Blend order at any distance

**Problem.** Blended draws sort by a 30-bit key that divides [4,096 m](../../src/render/dynamic-draws.ts) into equal steps. Every blended item farther away gets the same key and draws in submission order, so distant transparent surfaces blend in the wrong order. Inside the range the steps are 3.8 µm, finer than a float32 distance can express beyond 32 m.

- Take the key from the bit pattern of the float32 squared distance: its 30 highest bits below the sign, inverted for far first. The pattern of a non-negative float orders as the number does.
- The key then needs no range. Its relative step is the same at one metre and at a thousand kilometres, and the perspective path loses a square root per item.
- An orthographic view keeps its signed distance along the view axis, clamped at zero behind the camera, and takes its key the same way.
- Equal keys keep submission order, as now.

**Gate.** A property test over a million pairs from 1 mm to 10⁹ m gives the key order of the distance order whenever the keys differ. A fixture with three overlapping blended quads at 5, 6 and 7 km draws in the right order on both backends and fails on the control. Sorting 100,000 blended items is no slower in paired runs. The 51 reference models and the replay digests are unchanged, and any changed image is inspected.

**Result (17 December 2026).** Met. The property test and the fixture fail on the control and pass here, the fixture on both backends. Sorting 100,000 blended items is faster in 9 of 9 alternating pairs on h3, by a median of 6.2% (2.124 to 1.989 ms); two runs of the same code differ by at most 0.82%. All 51 reference models draw the same image. Every 3D size row loses 30 B minified and 5 to 28 B Brotli (quality 9).

## 8. Ragdoll anchors with cone limits

**Problem.** Over [six seeds](status-0.7.2.md#physics-diagnostics) of 900 steps with 440 dynamic bodies, the median peak anchor gap rose from 2.41 mm at `36ff8fd8` to 6.06 mm at `d00fb4d7`, and the median deepest final overlap rose from 0.050 to 0.102 mm, while swing and twist errors fell. These are figures from the Linux bench host; the medians recorded for 0.7.2 (2.275 and 6.364 mm) did not repeat there. The ragdoll workload has [no gap threshold](../../bench/physics/README.md#coverage-checks-and-accuracy).

**Cause.** `ea94b35a` projects the cone limits before the anchors. In all six seeds the worst joint is a hinge, an elbow or a knee: the correction of the shoulder or hip opens it, and its own projection does not close it, because it aligns the axes by turning both bodies about their centres of mass. More passes close the anchors, but the [joint projection](../../src/physics/joints.ts) does not see contacts and pushes a torso into the edge of a step. With coupled hinges and eight passes the gap is 1.44 mm and the overlap 0.142 mm.

- **Hinges.** Solve the axis alignment and the anchor of every hinge as one block in the projection, as locked hinges already do. The warm start of a loaded chain must keep its corrective part.
- **Contacts.** Correct joints and contacts in one position loop. After each joint pass, correct the contacts of the jointed bodies, so that the last correction before the next substep is a contact's. The [solver](../../src/physics/solver.ts) already has a position pass for contacts in its `ngs` mode.
- **Time.** Show first that the gate can be met with any number of passes. Then reduce the passes: solve the joints of one ragdoll directly as a tree, in time linear in the number of joints, with loops left to the iterations.
- Sample the deepest overlap every tenth step of the last 300, on both revisions. The final step alone varied from 0.06 to 2.46 mm between seeds.
- Give the ragdoll workload a gap threshold in the benchmark.

**Gate.** Over the six seeds on the bench host, the median peak anchor gap is at most 2.275 mm and the median deepest overlap is no larger than at `36ff8fd8`. Swing and twist errors are no larger than at `d00fb4d7`. No body passes through the floor. `chain20` keeps its joint-gap criterion against Jolt. The step allocates nothing, and its time on `ragdolls` is no higher in nine pairs. Replay digests change only for scenes with hinge or cone-twist joints and are recorded again once.

## 9. The dense 2D pile

**Done.** In the [0.5.0 gate](../../bench/results/050-2d-pile-gate.md) Rapier 2D won all nine pairs over a dense pile of 64 crates. That gate ran before later solver work. Measured again on the Linux bench host at the 0.7.2 release, at the default cap of 32 sweeps, Zorza already won nine of nine pairs in Node by a median of 1.07×. The cap is an upper bound: the solver stops after two quiet sweeps and averages four per tick.

`a2c5e294` packs each manifold into one row and keeps both bodies' velocities in locals during a sweep. Results are bit-identical over 36,000 ticks of the five benchmark scenes, so no replay digest changes. The pile takes 1.20× and the stack of boxes 1.29× less time than before; the other three scenes stay within the noise.

| Gate at `648d2cf8`, the same change | Wins | Median Rapier/Zorza | A/A noise | Deepest overlap, Zorza and Rapier |
| --- | ---: | ---: | ---: | ---: |
| Node 26 | 9 of 9 | 1.35 | 0.19 | 0.50 and 4.83 mm |
| Chrome 158 | 9 of 9 | 1.35 | 0.10 | 0.50 and 4.83 mm |

The host was under load in this run, so the ratios count and the absolute times do not. Every crate was kept and no data was dropped. Replays were not repeated in Firefox and JavaScriptCore.

**Known limits.**

- **Slowest ticks.** The 95th percentile of Zorza's step in Node is 73–87 µs against 74–80 µs for Rapier. For about the first 200 ticks the columns still creep at about 1 mm/s and every tick uses all 32 sweeps. Looser or weighted tolerances, relaxing sweeps after the position update and a solver with fixed substeps were measured: each slowed another scene, raised the mean or missed the 5 mm limit. A shorter settling phase needs a solver that converges a loaded column faster than Gauss–Seidel sweeps do.
- **Lower caps.** At 11 sweeps the pile never comes to rest, every tick uses all 11, and the step takes 1.7× as long as Rapier's. `--zorza-iterations` is a diagnostic option, not a speed setting.

## 10. Time to the first picture

**Problem.** At `d00fb4d7` the generator and playground check recorded [seven blank initial captures](status-0.7.2.md#verification-scope), and reading back after readiness took up to 3.8 s. The record does not say whether the engine presented late or the capture came early. The first-frame limits count bytes and import rounds, not time.

- Attribute before fixing. The offline playground has since left the tree, so use the six generator starters in both languages and the 20 first-frame workloads. For each, record the time of the engine's first submitted frame, the time its GPU work finished and the time of the capture, from navigation start.
- If the engine presents late, give each of the 20 first-frame workloads a ceiling on the time to its first presented frame and remove the cause, whether pipeline compilation, import rounds or uploads. The ceiling starts at the control's median plus the A/A noise and only moves down.
- If the capture came early, fix its readiness wait and keep the measurement.

**Attributed on 17 December 2026: the capture came early, and the WebGPU start is slow beside that.** Figures from the Radeon RDNA4 in Chrome 158, under load and without an exclusive run, so they show shares and not final times.

- The playground said it was running once the starter's module was evaluated. The starters do not await their `main()`, so that came before the engine had asked for an adapter. A capture taken after the first canvas submit was never blank on either backend. A capture at `DOMContentLoaded` was blank in every WebGPU load of a 3D page.
- The 3.8 s is the window in which the old script tried again, not a measured time.
- On WebGPU `createEngine` waits for 32 pipelines before a scene can even request its code: about 420 ms of a 504 ms cold start in the 3D starter. A scene with the default settings draws its first frame with none of the 12 forward variants among them.

**Engine change.** On WebGPU, `createEngine` starts the shared pipelines without waiting. `createScene` waits for the shared passes, the scene's variants, shadows if a light casts them and the effects that are on. The engine skips the twelve fixed forward variants. After the first frame it issues one pipeline per frame for effects left off. Turning an effect on requests its remaining pipelines together.

**Gate.** No blank capture across the twelve starter builds and the 20 workloads on both backends, with the capture taken after the first submit. Every first-frame workload has a recorded time to its first presented frame on both backends and stays under its ceiling. Nine cold pairs show the saving on WebGPU for the 3D, physics and first-person starters and the `scene` workload. The pack workloads and a glTF scene that did match the old set are no slower. Nothing compiles late in any GPU page.

**Result (17 December 2026).** The capture check passed. The [first-picture runner](../../bench/first-picture/run.ts) found a picture after the first canvas submission in 44 of 44 loads at `c969e52d`. Capturing at `DOMContentLoaded` instead failed in 40 of 44. At `172011b3` on `cc93a531`, the check passed in 46 of 46 loads across WebGPU and WebGL 2, including the added `gltf-typical` case.

**Cold WebGPU loads.** Chrome 158 on a Radeon AI Pro R9700 under Linux, `6186f66f` against `6118bafe`, nine pairs per case. Times start at navigation. Presented means the first screencast frame after submission that matches the settled picture. Each time is a median. Savings are medians of the differences within pairs, so subtracting the two time columns can give a different number.

| Case | Milestone | Base (ms) | With change (ms) | Saving (ms) | Pairs won |
| --- | --- | ---: | ---: | ---: | ---: |
| `scene` | GPU finished | 402 | 191 | 211 | 9/9 |
| `scene` | Presented | 406 | 216 | 184 | 9/9 |
| `gltf-typical` | GPU finished | 407 | 203 | 205 | 9/9 |
| `gltf-typical` | Presented | 416 | 230 | 189 | 9/9 |

Presentation savings ranged from 167 to 216 ms for `scene` and 173 to 217 ms for `gltf-typical`. Pairing the base with itself gave differences of −9 to +27 ms and −7 to +43 ms respectively.

**Three-pair observations.** At `a28dd766` the median time until the GPU finished fell from 452 to 226 ms for the 3D starter, 493 to 339 ms for physics and 560 to 322 ms for first person. The `png` case went from 650 to 293 ms and `pack` from 1,242 to 1,035 ms. These are WebGPU observations before the change to one background pipeline per frame.

**Effects and size.** In three loads at `1507ed80`, the slowest CPU frame among frames 2 to 60 took 0.8 to 0.9 ms. One further load at `172011b3` reached 4.4 ms. That revision passed the effects check with no late compilation and the clearcoat checks on both backends. Against `6186f66f`, the WebGPU start grew by 1,979 B minified and 642 B Brotli. WebGL 2 grew by 2 B minified and 8 B Brotli.

**Gate coverage.** The nine-pair result covers `scene` and `gltf-typical` only. The runs do not establish nine-pair savings for the three starters, a timing ceiling for every workload on both backends, unchanged or lower times across pack workloads, or the absence of late compilation on every GPU page.

## 11. Checks carried from 0.7.2

**Problem.** On 15 December 2026 the release owner moved six qualification checks from 0.7.2 to 0.8.0. 0.7.2 ships without them and makes no speed claim. Their criteria are those of the [0.7.2 evidence table](status-0.7.2.md#release-qualification) as of `cb1ca5ab`. Two timing comparisons named on the 0.7.2 state page move with them for the same reason: the 2D comparison with PixiJS and the cross-engine comparison. They are the last two rows.

On 17 December 2026 the release owner cut these checks, because the long form needed about 15 hours of the bench host for each revision. The short form runs once, on the 0.8.0 candidate, with 0.7.2 in the same run as its control, and takes about 20 minutes in all. It looks for a clear regression and backs no speed claim: 0.8.0 makes none from it.

| Check | Short form | What blocks the release |
| --- | --- | --- |
| Render workloads | `static10k`, `skinned200` and `lights500` at 1920 × 1080 on both backends: three alternating pairs against 0.7.2, with a measured window of about 3 s each. | All three pairs slower, with a median beyond the spread of two 0.7.2 runs. Only such a case is measured again, with nine pairs. |
| Cold load | Three alternating pairs of clean launches per backend against 0.7.2. | The same rule. |
| Heap windows | `skinned200` on both backends: five windows of 300 frames in one page. | A case that keeps growing: its smallest growth is above zero, or its median is above its largest single step. It gets heap snapshots, and the record names what holds the memory. |
| GI room | The 702-probe room against `7adbd62d`, as in 0.7.2; it takes under a minute. | The warm bake above 1.00× or the first bake above 1.05×, or different results. |
| Combined scene | The [moving cut review](status-0.7.2.md#combined-scene) once on both backends. | A failed check, or a cut that shows the wrong side. |
| ETC2/EAC encoding time | `node bench/texture/astc-time.ts etc2` on seven rows, 0.7.2 and the candidate alternating in one run. | A row over 3× BC7 or BC5 only on the candidate. |

The short form omits the comparison of 0.7.2 with 0.7.1, resolutions above 1920 × 1080, `instances100k`, `static10k:merge=0` and the combined scene's per-pass timestamps. Section 3 left temporal antialiasing unchanged, so the flight is omitted too.

The short form also skips timings against PixiJS, three.js, Babylon.js and PlayCanvas. The tools for the long form stay in the repository. [Section 20](#20-2d-rendering-against-pixijs) runs the PixiJS comparison separately.

**Gate.** Every row has a result on the candidate, with hardware, browser and revision, and no row blocks the release. The release notes say that 0.8.0 makes no speed claim from these checks.

## 12. A size gate that a version change cannot move

**Problem.** The [package check](../../tools/check-package.ts) compresses each start and first-frame file with Brotli at quality 11 and compares the sum with a ceiling that holds the last measured figure exactly. At quality 11 one changed byte moves a file's compressed size by tens of bytes either way. The production build writes the errors link, which names the package version, into the coded-error class, so the version reaches the measured files. Against the 0.7.1 manifest at `2796ba0d`, the same tree with the version set to 0.7.2 failed 24 of the 55 package checks: +50 B on both 3D starts, +1 B on both 2D starts, +58 B to +98 B on the 18 3D first-frame rows and +2 B on the two 2D first-frame rows. With chunk hashes zeroed, the version digit was the only byte that differed in the measured files. Minified sizes and import rounds did not move.

The quality-11 change of each file with the version digit set to each value, against 1:

| File | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 3D start entry, 136,111 B | +10 | 0 | +50 | +8 | +27 | +2 | +34 | −21 | +3 | +4 |
| Scene first-frame chunk, 152,555 B | +1 | 0 | +98 | +33 | −26 | +83 | +109 | +67 | +64 | +85 |
| 2D start entry, 39,696 B | −5 | 0 | +1 | +2 | −5 | −5 | +7 | +11 | +3 | 0 |

- No patch version but 0.7.1 passes both 3D files. Builds at 0.7.0, 0.7.3 and 0.7.9 failed 18, 22 and 18 checks, and one changed byte in the errors path at 0.7.1 put 20 size rows over their ceilings.
- At quality 9 the same ten digits move each file by at most 1 B.
- Thirty one-byte edits at spread positions moved the 3D start entry by −60 to +124 B at quality 11 (median +39, 22 grew) and by −2 to +8 B at quality 9 (median +1). On the 2D start entry they moved it by −2 to +26 B against 0 to +5 B.
- Zeroing the chunk hashes works as written. Quality 11 makes any edit, not only the version, land tens of bytes from where it would otherwise, and an exact ceiling turns that into a pass or a failure by chance.

The work:

- Keep the minified figure exact. It moves only with content.
- Zero the version in the errors link of the measured files, as the chunk hashes are zeroed, so a version change moves no figure.
- Gate the Brotli figure at quality 9, where the digit sweep moved each file by at most 1 B. Keep quality 11 as served in the report, beside it and not gated.
- Measure the ceilings once in the new unit at the 0.7.2 release revision, as the hash-zeroed unit was introduced. They only move down afterwards. The minified ceilings do not change.

**Gate.** With the version set to each of 0.7.0 to 0.7.9 and 0.8.0 to 0.8.9, and to 0.10.0, every start and first-frame figure equals its value at the release version. Over the ten values of 30 digits spread across the 3D start entry, the scene first-frame chunk and the 2D start entry, the gated Brotli figure of each file moves by at most 1 B. The minified figures stay exact, and all 55 checks pass at the release revision.

**Result.** The package check measures both gated figures with the chunk hashes and the version zeroed, and Brotli at quality 9. At the 0.7.2 release revision all 55 checks pass with the new ceilings. The 24 size rows are identical at 21 versions, 0.7.0 to 0.7.9, 0.8.0 to 0.8.9 and 0.10.0; quality 11 as served still moved by up to 235 B on the WebGPU start. No minified ceiling and no round count changed.

The one-byte limit on other digits was not met. Over 30 spread digits a change moves the 3D start by −2 to +6 B at quality 9 and by −72 to +110 B at quality 11, so a one-character edit can still cost a few bytes.

## 13. WebGPU instance scale next to glass

**Problem.** On WebGPU, the instances a game spawns of a mesh that has a glass or volume-faded static with a mirrored or per-axis scale can take a mirrored or per-axis scale without the mesh in `SceneOptions.stretch`. WebGL 2 refuses them, as the option documents. This is one of the [0.7.2 known limits](release-notes-0.7.2.md#experimental-and-known-limits). A draft that aligns WebGPU measured −8 B minified and +3 B Brotli on the WebGPU start, inside the quality-11 noise of section 12.

- Refuse on WebGPU the instance scales WebGL 2 refuses, with the same error code.
- Land it after section 12, so its start bytes are judged by the gated figure.

**Gate.** Both backends refuse the same calls with the same code and accept them once the mesh is in `SceneOptions.stretch`. Node tests and one GPU page cover a mirrored and a per-axis static, each with glass and with volume fade. The refusal allocates nothing. No start or first-frame figure rises.

**Result (17 December 2026).** Met, except that some figures rise by a few bytes (below). WebGPU now refuses what WebGL 2 refuses. A glass or volume-faded static with a mirrored or per-axis scale still spawns stretch-capable, with its mirror or axes. Once the statics have spawned, the WebGPU scene's stretch list is again the one `SceneOptions.stretch` gives (`renderer.ts`, `stretch-plan.ts`), as WebGL 2 already did (`gl/scene.ts`). A game's own instances of that mesh then keep a uniform scale until the option lists the mesh:
- `spawn` with a mirrored or per-axis scale, `setScale` and a negative `setTransform` scale fail from the same call on both backends (`checkUniformMeshScale`), so with the same text and code;
- with the mesh listed, the same calls are accepted and the instances mirror.

Checks, on h3 against the control, which is the same tree without the change:
- Node tests in `test/render/stretch.test.ts` cover a glass and a volume-faded static, each at scale −1 and at [1, 2, 1], unlisted and listed, on both backends. All 41 tests of the stretch files pass.
- The page `examples/stretch-glass-check` makes the same calls in Chrome, in 32 checks per backend, and draws each scene without GPU errors after a wait. Every check passes on WebGPU (Vulkan) and on WebGL 2. WebGL 2 runs on ANGLE over Vulkan on the AMD Radeon AI Pro R9700 (RADV). On the control, WebGPU fails the 12 refusal checks and WebGL 2 passes.
- The check that refuses allocates nothing when it accepts: equal non-negative components return before any work. A refusal throws, and its error is the only allocation.

**Size.** Against `94eafeb3` the change adds 14 B Brotli (quality 9) to the WebGPU start, 6 B to six WebGPU first frames and 12 B to `gi-bake`, and takes 6 B from `pack` and `pack-variants`. Every WebGPU row is 11 to 19 B smaller minified, and the WebGL 2 and 2D rows do not move. Two other forms measured within 3 B of it. The rise was accepted when the stage landed: a scale that worked on WebGPU and threw on WebGL 2 is worse than 14 B, and every row stays more than 2 kB under its ceiling.

## 14. Allocations the tests do not see

**Problem.** The 0.7.2 work found frame allocations that `npm test` does not catch, and allocation checks that tolerate some:

- `checkYUp` in [the 2D scene](../../src/2d/scene.ts) boxes two numbers per call through `Math.abs` when V8 does not inline it.
- The packed-shapes flow rebuild allocates 16 B a frame.
- [The 2D shapes test](../../test/2d/shapes.test.ts) allows 8 B a frame.
- [The effect setters test](../../test/2d/effect-setters.test.ts) decides by a retry on sampled bytes.
- [The stepper probe](../../test/core/stepper-alloc-probe.ts) and the GI allocation tests keep samplers of their own.

The work:

- Remove the two allocations. `checkYUp` compares against the limit without a call that can box, and the source of the flow rebuild's 16 B is found and removed.
- Move every allocation check onto [the shared exact probe](../../test/allocations/exact-heap.ts), with no allowance and no retry, and remove the private samplers.
- Run each check under `npm test` as it is and with `--max-inlined-bytecode-size=100` and with `--max-inlined-bytecode-size-cumulative=0`, the reduced-inlining flags the stepper test already uses.

**Corrected on 17 December 2026.** `checkYUp` boxes whatever V8 inlines, but only until the optimizing compiler takes the function: 32 B a call for about the first 17,000 calls of `setSpritePoseYUp`. The settled probe starts after that, so the early frames are sampled now as well. The 16 B a frame of the flow rebuild were the arrow margin, boxed for one call. With less inlining every packed shape also boxed its coordinates: 64,000 B a frame in the debug rebuild, which nothing had run with those flags.

**Gate.** Every frame-allocation check runs under `npm test` with the three flag sets, allows no byte and retries nothing. Each check fails on the control with the allocation put back. The 2D shapes test, the effect setters test, the stepper probe and the GI tests use the shared probe.

## 15. Pack workers that fail or drip

**Result: the gate is met.** [The reference](../reference/api/packer.md#packing-on-workers) states each rule.

| Problem in 0.7.2 | What the pool does now |
| --- | --- |
| A failed worker that keeps posting holds memory until the application ends it. | The duty stays with the application, and the development build warns once when a pool has no `onWorkerError`. Dropping the messages in the pool did not hold rss to the closed-port figure (table below). |
| A builder that sends only minimum batches could hold one build for 17.8 days at the default options. | A builder that has not prepared its build 60 minutes after the request fails, whatever it sends and whatever the budget. A build that starts again on another port gets as long again. |
| A batch larger than `bandTexels` made an honest worker time out. | The builder that sent it fails, and the honest worker stays. |
| A builder that answered `other` to every build was never reported. | The build starts again once on another port. If that port prepares it, the first fails and is reported once. |
| Inputs with inherited fields or class getters were refused. | The pool reads each documented field by name, once, at `build()`. The packs match `buildPack` byte for byte. |
| The pool trusted a typed array's own `byteLength` and `buffer` on a same-thread port. | It reads them through the built-in accessors. |

Memory that 24,708 messages of 32 KiB from a failed worker added to rss, in three fresh Node processes on h3:

| Variant | rss |
| --- | ---: |
| `onWorkerError` closes the port | 37 to 39 MiB |
| the pool drops each message as it comes | 135 to 140 MiB |
| nothing handles the failed port | 397 to 398 MiB |

This section first quoted 939 MiB and 72 MiB for the last and the first row. The reconstructed case does not reach either figure.

**The 60 minutes.** The slowest honest input at the 2 GiB budget cap is hundreds of thousands of 8 × 8 textures. One desktop core prepares 262,144 of them in 9.5 minutes, which extrapolates to 27 minutes at the cap.

**Known difference from `buildPack`.** A getter that throws rejects `build()` with what it threw. `buildPack` meets it only as it builds that input, and refuses the input as a malformed glTF.

## 16. One copy of the coded-error link per chunk

**Problem.** The first-frame chunk of the pack workloads, 183,314 B, holds two classes with the same coded-message constructor and the same errors link: `EngineError` from `core/assert.js` and `PackError` from `asset/pack-format.js`. Each carries the link, which names the package version (section 12).

- Have both classes build the coded message through one shared function, so a chunk that holds both holds the link once. Keep both classes, their names and their prototypes.

**Gate.** Each start and first-frame chunk holds the errors link at most once. `EngineError` and `PackError` give the same messages as before in production and development builds. The pack first-frame figures fall, and no start or first-frame figure rises.

**Result (17 December 2026).** Met with a shared constant instead of a shared function: both classes read the address from `src/core/errors-link.ts`, which the production build fills in. A shared function cost more in the chunks that hold one class only. The package check now refuses a start or first-frame chunk that holds the link twice. The constant alone adds 11 B minified to the 2D starts, and an unneeded forwarding function in `src/gpu/resources.ts`, removed with it, pays for that. Together with a shader comment that production no longer ships, all 24 size rows are under their ceilings again: 4 to 432 B minified and 11 to 80 B at Brotli quality 9.

## 17. Chrome's start on the hosted runner

**Problem.** [`connectToChrome`](../../tools/cdp.ts) gives Chrome 15 s, 300 polls of 50 ms, to write `DevToolsActivePort`. On 15 December 2026 one hosted runner missed that twice in a row at `38739c9f` in the `browser-smoke` job ("Chrome did not start") and passed on a third attempt. The Mesa Vulkan setup step was skipped after the failure, while the Firefox steps run unless the job is cancelled, so Firefox then reported no GPU adapter.

- Measure the start wait on the runner and set the limit from it.
- Report a browser that did not start apart from test failures, and do not run a step whose setup was skipped as if it had run.

**Gate.** The record holds the measured start times on the hosted runner and the limit set from them. A Chrome that does not start shows in the job as a failed start, not as a failed test, and Firefox never runs without the Vulkan setup it needs.

**Result (17 December 2026).** Met, with the limit resting on little data.

- The logs of 64 `browser-smoke` jobs give upper bounds only: from the Node line to Chrome's result a passing run took 12.9 s at the median and 20.0 s at most, the 17 scenes included. Ten jobs had failed to start Chrome, every time at the job's first launch. The limit is 60 s, three times the largest bound.
- The start time is now printed. The first launch of a job took 7.6 s (run 49930997058) and 4.7 s (run 49931665809), the later ones 0.3 to 1.0 s, none with a retry.
- A Chrome that does not start exits with status 75 and the annotation "Chrome did not start", after one retry of the start alone. This was shown with a Chrome that fails on purpose; no hosted run has failed this way since.
- Mesa is set up before every check, and the browser steps run only if the build and Mesa succeeded. The skip itself has not happened on the runner yet.
- Two more causes of random failures went with it: Xvfb picks its own display, and Chrome's helpers are ended before its profile is removed (3 of 10 replay runs had failed on that).

## 18. A clearer API, without old names

**Problem.** Instances, bodies, lights, materials, emitters and sounds are plain numbers, so a game cannot read a position back or write `x += 1`. One idea has many words: at least nine calls set a pose. Several features fail unless they were declared when the engine or the scene was created.

**Decision.** On 16 December 2026 the release owner approved objects with one vocabulary for 2D, 3D, animation, physics, audio and input, on the condition that a performance trial decides where convenience may cost time and where the present form stays. Published names need not keep working. The documentation is rewritten in the new form.

- Run the trial first, on branches that never merge. It compares each convenience with today's call on the same storage, with every check in place.
- The release owner sees the list of what is given up for convenience, what keeps a raw path and what stays as it is before any module is rewritten.
- One module at a time: the new form, its callers, its documentation and the removal of the names it replaces land together, so both forms never stand side by side. The order is input, audio, physics, 2D and 3D. The part of animation that plays a clip on an object lands with 3D.
- A stage that does not fit under the size ceilings on its own is joined with the next one.

**Gate.** A loop written as the guide teaches it allocates nothing per frame. 10,000 movers through the bulk form take no longer than today's `setTransform` or `setSpritePose` loop. A removed object, a reused slot or a value another writer changed is never silently wrong. No start or first-frame ceiling rises. A migration page lists every removed or renamed name beside its replacement, and a test compares it with the 0.7.2 export and method list.

**WebGL 2 exception (18 December 2026).** The release owner accepted a one-time increase for the 2D object API. The installed package at `1b8eee1f` sets the two limits below. All other ceilings and the two import rounds for `sprite-2d` stay as they were.

| WebGL 2 workload | Minified bytes before → after | Brotli bytes at quality 9 before → after |
| --- | ---: | ---: |
| 2D start | 47,875 → 51,237 | 18,948 → 19,772 |
| `sprite-2d` first frame | 48,318 → 51,680 | 19,098 → 19,928 |

## 19. Image quality

**Scope.** [Cluster LOD and GI](#21-cluster-lod-and-diffuse-gi) and [interior rendering](#22-interior-lighting-materials-and-visibility) are required. The latter includes box-projected local reflections and short-range contact shading. Three candidates remain optional. They cover ambient occlusion on indirect light only, cloth (`KHR_materials_sheen` and `KHR_materials_diffuse_transmission`) and shadows that soften with distance. Screen-space reflections are planned in [0.8.7 of the 3D roadmap](plan-0.9.0-3d.md#087--add-screen-effects-and-cameras), with ambient occlusion on ambient light only. GI work remains in the [0.9.0 plan](plan-0.9.0.md#r1-and-r2-path-tracing-baking-and-gpu-probes).

**Gate.** Every effect is off by default. A scene without it compiles the same shader text, draws the same pixels and loads the same bytes, and the 51 reference models keep their hashes on both backends. Each effect is compared with a reference integral or with three.js and Babylon.js, and its record states GPU time per pass and memory per view at 1920 × 1080 and 2560 × 1664.

## 20. 2D rendering against PixiJS

**Open for 0.8.0.** Beat PixiJS on each workload on both WebGPU and WebGL 2. Start with the [losses and ties on h3](status-0.8.0.md#2d-comparisons-with-pixijs). Measure the cost of the new drawing operations before adding them to the public API.

### Close the gaps in the existing renderer

1. **Moving blocks.** Add the [10,000-sprite experiment](status-0.8.0.md#large-sprite-sets-and-pointer-events) to the benchmark suite. Move two blocks of 5,000 sprites, one texture per block. Compare `addMany2D` with `ParticleContainer` at 32 repeating directions and at 10,000 distinct angles. Both patterns change every frame. At `eb9711ad` the first tied and the second cost Zorza an extra 225 µs of CPU time per update on each backend.
2. **Texture batches.** Reuse the [270-sprite scene](../../bench/render2d/pixi-compare/fixture.ts) at 16 and 17 textures. Profile pose writes, batch preparation, uploads and the WebGL 2 presentation pass separately. Count every draw and preserve painter order. Check linear blending in a separate scene with translucent overlaps.
3. **Individual sprites and text.** Repeat the two rotation patterns with `addSprite` and `Sprite`. Change one digit among 100 bitmap labels. Time these three cases separately. Check sparse edits, unchanged frames, culling and pointer hits against the existing renderer.

The [block update](../../src/2d/many.ts) reuses sine and cosine for repeated angles. An experiment at `eb9711ad` skipped cache writes after 256 misses. In three pairs on h3, the median time for distinct angles stayed flat. With a mix of changing and fixed angles, WebGL 2 rose from 125 to 350 µs and WebGPU from 225 to 450 µs. Keep that mixed case as a regression test.

Next, compare the existing path with uploading positions and angles directly and rotating vertices on the GPU. Measure the extra GPU work and check objects crossing the viewport. Keep the sparse update path for blocks with few changes.

| 10,000 distinct angles on h3 | Zorza at `eb9711ad` | PixiJS 8.22.0 | CPU budget at a 1.05× ratio |
| --- | ---: | ---: | ---: |
| WebGL 2 | 350 µs | 125 µs | 119 µs |
| WebGPU | 450 µs | 225 µs | 214 µs |

The first two columns of times are measured medians for one update and draw submission. The last column estimates the target by dividing the historical PixiJS time by 1.05. Fresh paired runs decide the result.

### Add the missing drawing operations

Build transparent targets before group caching and filters. Keep each feature optional. The last column names the metric that must beat PixiJS for each case.

| Work | Matched scene and PixiJS reference | Win on |
| --- | --- | --- |
| Repeating backgrounds | Scroll a 32 × 32 atlas region across 1920 × 1080 against `TilingSprite`. Replace [2,040 tiles at zero offset](../reference/api/2d.md#nine-slice-and-tiled-panels) with one quad. Check seams and signed offsets. | CPU |
| Transparent canvas and render targets | Compare a transparent canvas and a `RenderTexture` sampled in another scene. Draw translucent edges over black and white. Check capture, resize and repeated composition. | GPU |
| Moving groups | Transform a parent of 10,000 sprites against a PixiJS render group. Move the group on the GPU without uploading each child again. Check nested transforms and picking. | CPU |
| Cached groups | Compare a static panel with `cacheAsTexture`. Time reuse and a one-child edit separately. Verify refresh after a texture write and release the target on removal. | CPU |
| Masks | Move a shape mask and a sprite alpha mask over rotated sprites, text and nested groups. Compare with PixiJS masks, including inversion. Avoid a full CPU texture upload on each move. | GPU |
| Filters | Apply blur, a colour matrix and displacement to a group. Compare with the corresponding PixiJS filters individually and in sequence at the same resolution and radius. | GPU |
| Vector paths | Draw filled and stroked polygons, holes, Bézier curves and gradients against `Graphics`. Measure reuse of tessellation and rebuilding an edited path separately. | CPU |
| Textured meshes | Update vertices and UVs for a rope, a deforming grid and a perspective quad against `MeshRope`, `MeshPlane` and `PerspectiveMesh`. Check edges and texture alignment. | CPU |

### Decide each comparison

In the [production runs at `ff7e118b`](status-0.8.0.md#2d-comparisons-with-pixijs), changing the sample length from 8 to 32 updates changed two verdicts. The 17-texture WebGL 2 case went from a win to a tie. The 16-texture WebGPU case went from a tie to a win. Both WebGL 2 sprite cases tied at 32 updates.

- **Reference.** Reproduce the [8.22.0 results](status-0.8.0.md#2d-comparisons-with-pixijs) with the existing pin. Add an isolated [PixiJS 8.23.0](https://pixijs.com/versions) pin for the 0.8.0 decision. Store each version's results separately. Record the revision, build hashes, hardware, driver and browser.
- **Images.** Use the same inputs, camera, update sequence and output size. Check RGB and alpha before timing. Require exact agreement for deterministic fixtures. For filtered or antialiased edges, fix the reference image and error bounds before measuring. Reject missing draws, stale caches and mismatched frames.
- **Timing.** Use minified production builds. Decide the [270-sprite and label cases](../../tools/bench/pixi-pairs.ts) with `--production --paints 32` and report the 8-update sensitivity check separately. CPU time covers update through draw submission. Measure GPU time for all passes, including composition and presentation draws, in a separate run. Report first use and the 99th percentile of warmed frame intervals.
- **Win.** Replace the runner's spread estimate with the [independently validated A/A controls](../../bench/render2d/README.md) for each metric, workload and backend. Run nine clean, alternating pairs. Zorza must win at least eight and the median PixiJS/Zorza time ratio must reach `1 + margin`. The [margin](../../tools/bench/gate.ts) is the larger of 5% and the 90th percentile of absolute A/A ratio deviations from 1.
- **Costs.** Require a CPU win for the seven existing workloads. For each CPU win check for a GPU regression, and vice versa, using the validated margin. Record draw calls, upload bytes and peak target memory. Keep warmed frame allocations, GPU errors and late compiles at zero. Retain the startup and first-frame limits in section 18.

**Gate.** Record the candidate's results in the [verification record](status-0.8.0.md#2d-comparisons-with-pixijs). A tie or loss on the deciding metric, a regression on the other, a failed image check or a missing measurement leaves that case open. Report CPU and GPU wins by workload and backend. Frame rate requires a separate measurement.

## 21. Cluster LOD and diffuse GI

**Release decision, 18 December 2026.** Both features, including their integration, are required for 0.8.0. They are opt-in. The package must support them as public APIs. The renderer must still load without the simplifier or the GI producer. The progressive path tracer and screen-space effects keep their separate schedules.

- Build indexed cluster hierarchies with shared vertices and bounded error. Use them on static and moving objects with the scene's materials, shadow casters and temporal passes on WebGPU and WebGL 2. Test independent cameras, orthographic projection, scale, mirrors and the original draw order at zero error.
- Load vertex and index pages coarse to fine. Keep a complete cut during a missing, corrupt, late or cancelled request. Report residency, upload bytes and fallback. Test under a hard budget.
- Give the CPU and worker GI producers a directional sky. Compare with an analytic integral and require identical results after updates and repeated bounces. Keep the 702-probe room, allocation tests and receiver checks in the release suite.
- Derive GI proxies from the scene's clusters independently of the camera. Preserve material sidedness, UVs and placement. Budget the whole scene. Compare proxies against the full mesh and sampling variation. Reject cuts that exceed their error allowance.
- Run the image checks from section 19, the dense instance and terrain measurements from [C1](plan-0.9.0.md#c1-cluster-lod-runtime-and-streaming) and the installed-package tests. Record results for each backend, including limitations. Automatic use on ordinary meshes requires a win over discrete levels at matched error.

## 22. Interior lighting, materials and visibility

**Release decision, 18 December 2026.** Ship the engine techniques behind the [Afterlight lighting study](https://developers.openai.com/blog/building-afterlight-with-astra) in 0.8.0. Use independent implementations, an original scene and the existing dependencies. Compare each contribution in isolation, then together. The public browser shaders show the receivers. The offline implementation is described in the article.

- Bake HDR irradiance on UV2 charts and at probes for moving objects. Keep direct sunlight separate from sky and reflected light. Support five diffuse bounces and 768 samples per texel offline. Compare a constant sky with the analytic integral, a closed wall with black and a coloured return with the reference at doubled sampling. Test seams, padding, overlaps and a moved blocker.
- Reuse the static sun shadow when only the camera moves. Test a moving caster and a moving spot, including a single reflected bounce, local occlusion, contact shading and visible scattering. Check a wall between source and receiver, switch-off latency in frames and temporal history after a camera cut. Report direct and indirect energy separately.
- Exercise local reflection probes, planar reflection, refraction, surface normals, roughness, wetness, caustics, dust and HDR exposure. Use a hidden object visible only in a reflection, grazing angles and an above/below water crossing. Measure the error and cost of each switch on WebGPU and WebGL 2.
- Cull dense detail by room openings and conservative depth. Compare visible pixels with culling disabled, including near-plane crossings and the first frame after a cut. Report submitted triangles, draws, memory, CPU and GPU p50/p95 at both resolutions in section 19. Confirm that shadow, GI and reflected views keep independent visibility.
- Record the inputs, revision and measurements in [the 3D verification record](cluster-gi-0.8.0.md). Apply section 19 to each effect and the combined scene. A planned test is not a passing result.

## Release checks

Run the [0.7.2 qualification procedure](status-0.7.2.md#release-qualification) on one clean 0.8.0 candidate. Include the gates of sections 1 to 18, [section 21](#21-cluster-lod-and-diffuse-gi), [section 22](#22-interior-lighting-materials-and-visibility) and [section 20](#20-2d-rendering-against-pixijs). Apply section 19 to each effect that ships. Record what passed, what stays experimental and the revision of every result in a separate verification record.

For the largest principal-moment ratio a body may have, confirm with a sweep from 10⁶ to 10¹⁶ that the response error of the [sphere diagnostic](status-0.7.2.md#physics-diagnostics) follows 2⁻⁵² times that ratio. If it does, document the bound and warn in the development build above 10¹². If it does not, treat it as a defect with a section of its own.

### Sphere diagnostic

On h3 at `573b7286` with Node 26.13.0, the [sphere test](../../test/physics/inertia-ratio.test.ts) applied an axial impulse to a unit mass sphere at 128 directions per radius (0.1, 1 and 10 m, seed 19). For radius *r* and ratio *R*, the centre of mass moved by *r*√(0.4(*R* − 1)) along the impulse axis. The expected angular speed along that axis was 1 rad/s. Run `node --test test/physics/inertia-ratio.test.ts` to repeat the measurement.

The 95th percentile of absolute relative error ranged from 0.366 to 0.480 times 2⁻⁵²*R*. At 10¹⁶, five of the 384 responses were zero or reversed. The [development warning](../reference/api/physics.md#bodydef) starts above 10¹².

| Ratio | 95th percentile | 95th percentile / (2⁻⁵²*R*) | Worst error |
| ---: | ---: | ---: | ---: |
| 1e+06 | 8.94059e-11 | 0.402649 | 1.49011e-10 |
| 1e+07 | 8.39234e-10 | 0.377957 | 1.75505e-09 |
| 1e+08 | 8.8213e-09 | 0.397276 | 1.5625e-08 |
| 1e+09 | 9.04096e-08 | 0.407169 | 1.78371e-07 |
| 1e+10 | 9.62559e-07 | 0.433498 | 1.69984e-06 |
| 1e+11 | 9.38255e-06 | 0.422552 | 1.75287e-05 |
| 1e+12 | 9.17164e-05 | 0.413054 | 0.000159417 |
| 1e+13 | 0.000919487 | 0.4141 | 0.00142931 |
| 1e+14 | 0.0088351 | 0.397897 | 0.0139239 |
| 1e+15 | 0.0811846 | 0.365623 | 0.1466 |
| 1e+16 | 1.06465 | 0.479475 | 18.2593 |
