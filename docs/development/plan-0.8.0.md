# Zorza.js 0.8.0 plan: carried limits, speed and quality

[0.7.2 implementation and checks](status-0.7.2.md) · [0.7.2 known limits](release-notes-0.7.2.md#experimental-and-known-limits) · [0.9.0 plan](plan-0.9.0.md) · [Hardware testing](gpu-testing.md) · [Performance rules](plan-0.7.0.md#performance-gates)

**16 December 2026.** The reference is the 0.7.2 release, tag `v0.7.2` at `14809a5f`. The figures below come from the revisions named beside them, and each control is measured again at the release before its change.

On this day the release owner decided that everything in progress ships as one release, 0.8.0, and that it may break the public API. Records from 15 December call this work 0.7.4. The earlier 0.8.0 roadmap, with the temporal upscaler and the path tracer, is now the [0.9.0 plan](plan-0.9.0.md). [Section 18](#18-a-clearer-api-without-old-names) is the API and documentation rewrite, and [section 19](#19-image-quality) the image-quality work.

This plan has four sources. Sections 1 to 5 are the five limits the release owner moved from 0.7.2 on 15 December 2026. Sections 6 to 10 come from an outside reading of `dev` at `3b04707e`: each was checked against the tree, concerns speed or the quality of an image or a simulation, and is in neither the 0.7.2 limits nor the [0.9.0 plan](plan-0.9.0.md). Section 11 holds six qualification checks the release owner moved from 0.7.2 later the same day, and two timing comparisons that move with them. Sections 12 to 17 come from the 0.7.2 release work: the package size gate, the WebGPU glass limit, allocations the tests do not see, the pack workers' failure handling, a duplicated error link and Chrome's start on the hosted runner. The GPU case manifest at 300 frames and the 51 reference models per backend against 0.7.1 stay [0.7.2 release conditions](status-0.7.2.md#release-qualification).

Speed and quality decide every choice below. The amount of code a design needs is not a reason to pick a smaller one. The package keeps no runtime dependency and no WebAssembly. References are read and never copied, and reference binaries are used as black boxes. No change in this plan raises a [startup](../../tools/start-ceiling.json) or [first-frame](../../tools/first-frame-ceiling.json) ceiling. A speed claim needs nine clean matched-quality pairs, eight wins and a median above the A/A noise floor.

## Delivery sequence

| Step | Work | Evidence needed to move on |
| --- | --- | --- |
| 1. Reproduce | Measure every control below at the 0.7.2 release revision on the hardware named with it. Run the checks of section 11 there too, since 0.7.2 ships without them. | One failing check per section, kept with its inputs, and a 0.7.2 result for each carried check. |
| 2. Green base | `main` gained eight commits after 0.7.2 (`d13a023a` to `7a3bb715`). At `7a3bb715` nine shader-text tests and 20 of 55 package checks fail: the WebGPU start is 542 B and the WebGL 2 start 189 B over its minified ceiling. Remove the growth, compare the 51 reference models with 0.7.2 before any recorded shader hash changes, and check the water fix on both backends. | Every gate passes on the base, with no ceiling raised. |
| 3. Independent work | Sections 1 to 3, 5 to 10 and 12 to 17 in parallel. Each fix starts from its failing check. Section 12 lands before any change that moves start or first-frame bytes, section 13 among them. | The section's gate, on both backends where it draws. |
| 4. Devices | Section 4, once the release owner names the phones. | A result or a documented limit per device and backend. |
| 5. Qualify | Source, installed package, GPU manifest, 51 reference models per backend, replays and the checks of section 11 on one clean candidate. | A verification record with the revision of every result. |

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

**Problem.** Through frame 30, Chrome on the Apple M5 loaded 72 files for WebGPU and 68 for WebGL 2 at `d00fb4d7`. The target of ten has been open since 0.6.0, when the count was 41. It was 58 at 0.7.0 (`38e18926`). esbuild makes a chunk for every distinct set of entry points that reaches a module, and the engine loads every optional feature through a dynamic import. At 0.6.0, Vite and Rollup placed the same start in 9 to 11 files.

- Route every lazy module's import of a start module through three generated barrels: shared, WebGPU and WebGL 2. A [measure-only build at `5ccb397`](../../bench/results/060-size.md#rollup-and-esbuild) cut the WebGL 2 start from 37 files to 6 and saved 10.4 KB of Brotli, and no module joined the start.
- Do it in the package build, not in the sources. `tools/build-package.ts` computes the start graph of each backend, writes the barrels and rewrites the imports of the lazy modules. The sources then keep their direct imports, nothing can drift, and the work does not touch the files that other sections change.
- Rewrite only modules that nothing but a start's dynamic imports reaches. A module that a public entry such as `zorzajs/gi` or `zorzajs/pack` also reaches keeps its direct imports, so an application that uses that entry alone does not load the start.
- Group the modules that several lazy features share into one chunk per stage, so a feature loads its entry and at most one shared file.
- Add the esbuild file count per backend to `tools/check-package.ts` as a ceiling that only moves down.

**Gate.** At most ten files per backend through frame 30 under esbuild, in two agreeing runs. All four startup limits and all 20 first-frame byte and import-round limits hold exactly. No module joins the start. File counts under Vite and Rollup do not rise, and Brotli bytes under esbuild do not rise. No public entry used alone loads a module more than before.

## 3. Residual temporal trails

**Problem.** In the [persistence probe](temporal-0.7.2.md#checking-portal-trails) a trail stays visible after a light goes off or an occluder is removed. At `ea86f04a` the moving-light fixture still showed 10/255 of blue on red at frame eight. `a26f44aa` reduced the four WebGPU eight-frame sums by 1.3% to 39.2%. The WebGL 2 values did not change.

**Scope.** This section changes the TAA resolve in [WGSL](../../shaders/taa.wgsl.ts) and [GLSL](../../shaders/gl/taa.glsl.ts), for single-camera and per-view use. That resolve remains WebGL 2's temporal path and WebGPU's fallback in 0.9.0. The 0.9.0 upscaler handles rejection in [its own passes](plan-0.9.0.md#u1-and-u2-zorza-temporal-upscaling).

**Causes, measured on 17 December 2026** on a Radeon RDNA4 in Chrome 158, where `a26f44aa` and `0f8e6e96` draw the four cases byte for byte alike. From the frame after the change, 80% to 100% of the residual sits in pixels that were not clipped and blend at the base weight of 0.1. It has two causes:

- **A restarted history converges at 0.1.** When the shutter goes, most of the pixels that stay wrong had their history rejected by the depth test: 298 of 328 on WebGPU and 499 of 632 on WebGL 2. The frame after that keeps 90% of one jittered sample, so the pixel needs dozens of frames to converge.
- **A light that goes off is not noticed.** Depth and motion stay the same and the clip range holds the old colour.

The first plan was to raise the weight when the mean of the 3 × 3 neighbourhood changes. It cannot work: over stripes near the pixel size, jitter alone moves that mean by two stops (99th percentile), while the light moves it by 0.4 stops at the median. Only 50% (WebGPU) and 35% (WebGL 2) of the pixels that stay wrong there change by more than their own jitter.

- **History age.** Keep how many frames a pixel's history holds, in an `r8unorm` second attachment of the resolve, in two alternating copies. It restarts at zero when the history is rejected. The current weight follows 0.1 / (1 − 0.9^(age + 1)), the exact mean of the frames so far, and settles at 0.1.
- **Change of light, per tile.** Before the resolve, a small pass writes the mean logarithmic luminance of every 8 × 8 tile of the current raster and compares it with last frame's tiles around the reprojected tile. Averaging 64 samples removes most of the jitter, and comparing with the range of the neighbouring tiles keeps camera motion from counting as a change. Where a tile leaves that range, the resolve lowers the age in proportion. Check on the captured frames first that the tile mean separates the light from jitter. If it does not at 8 × 8 or 16 × 16, build the age alone and record the light cases as a known limit.
- Both load with the temporal resolve and add no start byte.
- Dropped before measurement: a higher base weight and a narrower clip for every pixel. Both trade static detail for the trail, and the rail gate measures exactly that trade.

**Measured later on 17 December 2026.**

- *Tile means do not separate the light.* At 16 × 16 pixels they find it on the flat and wide-striped bands of a single view, but on 17 to 22 of 29 tiles of the finest stripes. In a view seen through another view no threshold finds most of the light without false changes under a moving camera. No tile pass is built, and the light cases are a known limit.
- *The light gate below could not be met by any detector.* With every history dropped exactly at the change, the single-view light case still sums to 682,968 on WebGPU and 996,076 on WebGL 2, against the 688,042 and 881,705 that half of the control allows.
- *A view seen through another view keeps its trail.* When an occluder goes, the first resolve rejects the history, but the second one sees only a change of colour: a still portal is never drawn by a pass that can read the first view's age. Rejecting there needs one more draw per portal and frame. It is a known limit, left to the 0.9.0 upscaler.
- *The age alone must not act after a cut.* A cut makes the whole picture equally young, and the faster weight raised the rail variance in 9 of 12 cases. The age therefore acts only on pixels whose history was rejected one by one.

The stage is now judged against the control and not against the bound: the rails and the settled rail equal to the control, a revealed rail closer to its settled picture than the control at every scale, the single-view shutter's frame-eight residual on WebGL 2 at most 16/255 against 32, no trail case worse, and at most 5% more GPU time in the resolve. If it misses, the age is dropped too.

**Gate.** The bound is measured, not chosen: the same resolve with every history dropped exactly at the change, which no detector can beat. Its eight-frame sum on inner pixels is below half the `a26f44aa` value in three WebGPU cases and above it in the fourth (35,863 against 23,536), and on WebGL 2 its frame-eight residual is 6 to 7/255 on the finest stripes. Part of that is the reference still converging, so both sequences run at least 64 frames before the change.

- In the two shutter cases on both backends, the frame-eight residual and the eight-frame sum are at most 1.1 times the bound, or 2/255 where that is larger.
- In the two light cases, the frame-eight residual on the flat and wide-striped bands is at most 2/255 and the eight-frame sum is at most half its `a26f44aa` value. On the finest stripes the figure is recorded beside the bound.
- Rail contrast is no lower and rail variance no higher than the 0.7.2 figures at 100%, 75% and 50% and at both widths, on the same host: both were identical to 0.7.2 at `0f8e6e96`.
- The bright-edge, horizon, portal and lookup probes still pass, and a steady flickering light gains no variance. On WebGL 2 the lookup probe already fails on the Radeon host at 0.7.2, by up to 9/255. The resolve has no part in it: the error is there in the first frame and with history off, and it follows the vertical jitter. Its place is the vertical term of the unjittered portal lookup in `src/render/gl/hooks.ts`, under ANGLE's OpenGL backend. It is fixed as a stage of its own after the history age.
- The added storage is at most 4 bytes per allocated pixel per temporal view, and the resolve's GPU time at 1920 × 1080 is recorded before and after.

## 4. Phones and Safari

**Problem.** No phone test and no Safari browser replay has run. Desktop emulation cannot establish phone support. The tested AMD adapter has neither native ASTC nor native ETC2. The Mac codec checks passed 8/8, and no phone GPU has uploaded either format.

- **Android.** `tools/shot.ts` and `tools/gpu-pass.ts` already [drive Chrome on a phone over adb](../reference/tools.md#android-and-devtools-targets), and no phone has been attached. Run `node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120` first, then the GPU manifest on both backends and the 539 replay digests. Devices: _to be named by the release owner, with at least one Adreno and one Mali GPU._
- Give `tools/bench.ts` the same `--device` transport, so the five render workloads run on a phone with its thermal state in the report.
- **iOS.** Safari offers no DevTools endpoint, so the existing transports cannot reach it. Add a WebDriver transport to the shot runner that returns the same report. WebGPU needs a secure context and the phone cannot reach the host's `localhost`, so serve the pages over HTTPS with a certificate the phone trusts. Device: _to be named by the release owner._
- **Safari on macOS.** Run `node tools/replay-browsers.ts --browsers safari` for all 539 digests. Through the WebDriver transport, start both backends on the smoke pages and `compressed-check`.
- A backend that does not start on a device is recorded as a limit with the adapter and the reason. It is not a pass.

**Gate.** Every named device and Safari has a row with OS, browser, adapter, backend, native formats found, checks passed and digests matched. Native ASTC and ETC2 uploads are each exercised on at least one phone. The record makes no speed claim from a phone without its thermal state.

## 5. Clearcoat over glass

**Problem.** A material with both `clearcoat` and `glass` is refused with [`ZEIH9QZ`](../reference/errors.md#zeih9qz), and a packed glTF coat over transmission loads without its coat.

- Draw the coat as the top layer of the glass material on both backends. Add the coat's GGX highlight and its reflection of the environment. Dim everything beneath it by the coat's Fresnel term: the refracted scene capture, the volume's attenuation and the base specular. This is the layering the opaque path already uses.
- Keep the refraction ray and the glass blur as they are. The coat is thin and adds no second refraction.
- Compile the variant only for a scene that declares such a material, and load its text lazily.
- Remove the refusal and the packer's warning together. The error code stays in the history file.

**Gate.** A fixture of our own sweeps coat strength, coat roughness and glass roughness, with and without a volume. It agrees with three.js and Babylon.js under the [documented tolerance](../../bench/quality/README.md#tolerance-disputed-tiles-and-verdicts), and the backends differ by at most four codes. All 51 reference models keep their 0.7.2 hashes on both backends. The startup ceilings hold.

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

The engine work that follows:

- Compile no forward variant a scene did not ask for. Every path that can draw already makes sure of the variants it needs.
- `createEngine` issues the shared pipelines and does not wait for them. `createScene` waits for what its frames can need with the settings in force. Pipelines that only a later setting needs are issued after the first frame, and an effect turned on before its pipeline is ready is left out of the frame until then.
- Request the scene's code beside the backend's, if no start or first-frame figure rises by it.

**Gate.** No blank capture across the twelve starter builds and the 20 workloads on both backends, with the capture taken after the first submit. Every first-frame workload has a recorded time to its first presented frame on both backends and stays under its ceiling. Nine cold pairs show the saving on WebGPU for the 3D, physics and first-person starters and the `scene` workload. The pack workloads and a glTF scene that did match the old set are no slower. Nothing compiles late in any GPU page.

## 11. Checks carried from 0.7.2

**Problem.** On 15 December 2026 the release owner moved six qualification checks from 0.7.2 to 0.8.0. 0.7.2 ships without them and makes no speed claim. Their criteria are those of the [0.7.2 evidence table](status-0.7.2.md#release-qualification) as of `cb1ca5ab`. Two timing comparisons named on the 0.7.2 state page move with them for the same reason: the 2D comparison with PixiJS and the cross-engine comparison. They are the last two rows.

Run each check twice: at the 0.7.2 release revision, which gives 0.8.0 its control, and on the 0.8.0 candidate. Use a quiet machine for everything timed, and keep the noisy runs.

| Check | Procedure and criteria | Added for 0.8.0 |
| --- | --- | --- |
| Render workloads | `static10k`, `instances100k`, `skinned200`, `lights500` and `static10k:merge=0` at 1920 × 1080 and 2560 × 1664 on both backends. A speed claim needs nine clean matched-quality pairs, eight wins and a median above the A/A noise floor. | Compare 0.7.2 with 0.7.1 first, since that comparison was skipped. Then compare the candidate with 0.7.2. A workload that is slower beyond the noise floor blocks the release. |
| Cold load | Clean launches per backend, separate from the workloads. | The median is no higher than the 0.7.2 control beyond the A/A noise. |
| Heap windows | 900 frames for each of five scenes on both backends at 1920 × 1080. At `cff36f83` the post-GC growth of single windows ranged from 19,488 to 86,608 bytes, and one window per case cannot establish a leak. | Run five consecutive windows per case in one page. Warm-up shows in the first window and stops. A leak keeps growing. A case passes when its growth from the second window to the fifth is within the noise of an identical repeat. A case that keeps growing gets heap snapshots from its first and last window, and the record names what retains the memory. |
| Two-resolution temporal flight | `flight-temporal` at 1920 × 804 and 3840 × 1608. Rail contrast must rise at 100%, 75% and 50% on both backends. Temporal variance may rise by at most 2 at 50% and must hold or fall at the other two scales. | This is also the rail check of [section 3](#3-residual-temporal-trails): run it before and after that change. |
| GI room | The 702-probe room against a fresh bake after ten updates at 72 probes per frame. Against the pre-tracer tree at `7adbd62d`, the warm bake takes at most 1.00× and the first bake at most 1.05×, with equivalent results. | None. |
| Combined scene | The [moving cut review](status-0.7.2.md#combined-scene) on both backends, with timestamps and per-pass data kept beside the captures. | Repeat it after sections 3, 5 and 7, which change what a frame draws. |
| 2D against PixiJS | `node bench/render2d/pixi-compare/run.ts --out <directory>` on the final build, on both backends: 16 textures, 17 textures and the label edit. [The page](../../bench/render2d/pixi-compare/README.md) requires every RGB pixel to match before it times a case, discards 12 warm-up pairs and reports 24 measured pairs of CPU time for update and draw submission. | Run it on a quiet machine. Keep the draw calls, transfers and upload bytes of the changed label beside the times. |
| Cross-engine timing | [`tools/bench/cross-engine.sh`](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host): nine repetitions of the five frame scenes and `particles` at 1920 × 1080 against the benchmark's other engines, with A/A controls, on both backends. Each engine variant's image is verified before its timed comparison. The WebGL 2 pilot at `fbadc1ff` ran one repetition and left all 12 comparisons undecided. | Keep it separate from the comparison with 0.7.1 and 0.7.2 in the first row. An undecided comparison is reported as undecided. |
| ETC2/EAC encoding time | `node bench/texture/astc-time.ts etc2` on the P45 corpus: seven rows, each at most 3× BC7 or BC5 on one thread. Not carried: added on 17 December 2026, after `furnormal512` measured 3.18× beside other work on the host. | Alternate 0.7.2 and the candidate in one run. A row over 3× on both is the host or Node; a row over 3× only on the candidate blocks the release. |

**Gate.** Every row has a result at the 0.7.2 release revision and on the candidate, with hardware, browser and revision. The record states plainly which speed claims 0.8.0 makes and which it does not.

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

**Problem.** The pool lets a failed port go but does not drain it. A worker that keeps posting holds memory outside the JS heap until the application ends it, which [the reference](../reference/api/packer.md#packing-on-workers) makes the application's duty in `onWorkerError`. On a Node `MessagePort`, 24,708 messages from a failed worker raised rss by 939 MiB, against 72 MiB when `onWorkerError` closed the port.

Only work re-arms a builder's timer, and each batch message counts at least 20,960 bytes against the inputs' budgets. A builder that sends only minimum batches can therefore hold one build for 1 + (budget ÷ 20,960) silences of `timeoutMs`. At the default 120 s and the 256 MiB budget floor that is 17.8 days.

A second review of the batch protocol found four more:

- **Oversized batches.** A batch larger than `bandTexels` makes the watchdog fail an honest worker. This came with the batch protocol: before it, every band was cut to `bandRows(format, width, bandTexels)`. In the reproducer, one 1024 × 1024 ASTC 4 × 4 band with `bandTexels` at 4,096 and `timeoutMs` at 3,000 made the honest worker time out, and it left the pool.
- **A builder that answers `other`.** A builder that answers every build with kind `other` refuses every build, is never failed and never reaches `onWorkerError`.
- **Inherited or getter fields.** Inputs whose fields are inherited, or are getters on a class, build with `buildPack` but are refused by the pool, which copies an input's own fields only.
- **A fake port on the same thread.** There the pool trusts a typed array's own `byteLength` and `buffer`. This cannot happen across a structured clone.

The work:

- **Failed ports.** Decide between draining in the pool and the documented duty by measurement. Repeat the 24,708-message case with the pool dropping every message of a failed port, with no `onWorkerError`. Drain in the pool if that holds rss to the closed-port figure. Otherwise keep the duty, and have the development build warn when a pool is created without `onWorkerError`.
- **Dripping builders.** Bound a build's total silence by a figure that does not grow with the budget. Measure how long an honest builder takes for an input at the 2 GiB budget cap on one desktop core, and set the bound from it with a margin.
- **Oversized batches.** Refuse a band taller than `bandRows(format, width, bandTexels)` and, in a batch of several bands, any band of 4,096 texels or more. The builder that sent it fails, not the worker that would encode it.
- **Builders that answer `other`.** Fail a port that answers a build with kind `other`, since the build's own refusals arrive as `GlbError` or `PackError`, and move the build to another port.
- **Inherited or getter fields.** Read an input's fields as `buildPack` reads them, getters and inherited fields included, before copying them into the message.
- **Same-thread ports.** Read the length and buffer of a reply's typed arrays through the built-in accessors, not through the array's own properties.

**Gate.** A failed worker that posts 24,708 messages raises rss by at most 72 MiB without application code, or the reference, the release notes and the development warning state the duty. At the default options a builder that drips minimum batches ends its build within the bound, and an honest build at the budget cap completes. Tests on a real `MessageChannel` hold both figures, and the record states the bound. The 1024 × 1024 ASTC reproducer fails the builder and leaves the honest worker in the pool. A builder that answers `other` to every build reaches `onWorkerError` once and the build completes on another port. Inputs with inherited fields and with class getters give the pool the bytes `buildPack` gives. A same-thread port whose typed arrays carry their own `byteLength` or `buffer` cannot make the pool size or read anything by them.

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

## 19. Image quality

**Scope.** Five candidates: ambient occlusion on indirect light only, reflections captured from the scene with a box correction, diffuse GI built from the scene's own meshes and a directional sky, cloth (`KHR_materials_sheen` and `KHR_materials_diffuse_transmission`), and shadows that soften with distance. None of them holds the release: each lands when its own gate passes. Screen-space reflections and screen-space GI wait for the temporal work in the [0.9.0 plan](plan-0.9.0.md).

**Gate.** Every effect is off by default. A scene without it compiles the same shader text, draws the same pixels and loads the same bytes, and the 51 reference models keep their hashes on both backends. Each effect is compared with a reference integral or with three.js and Babylon.js, and its record states GPU time per pass and memory per view at 1920 × 1080 and 2560 × 1664.

## Release checks

Run the [0.7.2 qualification procedure](status-0.7.2.md#release-qualification) on one clean 0.8.0 candidate, with the gates of sections 1 to 18 added, and those of section 19 for each effect that ships. Record what passed, what stays experimental and the revision of every result in a separate verification record. For the largest principal-moment ratio a body may have, confirm with a sweep from 10⁶ to 10¹⁶ that the response error of the [sphere diagnostic](status-0.7.2.md#physics-diagnostics) follows 2⁻⁵² times that ratio. If it does, document the bound and warn in the development build above 10¹². If it does not, treat it as a defect with a section of its own.
