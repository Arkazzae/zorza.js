# Zorza.js 0.7.1 — rendering lessons from Eclipse

**Proposal · 12 December 2026 · baseline `v0.7.0` (`d5845865`).** The goal is to let an application combine wind, wet stone, parallax, indirect light and multiple views without reimplementing the renderer inside its materials. The first acceptance test is a swaying tree and a wet rock, lit by the same probes, seen by two cameras on WebGPU and WebGL 2.

[Watch the flight without flashes](https://zorza-eclipse.vercel.app/?lightning=0) · [0.7.0 release notes](release-notes-0.7.0.md) · [Rendering checks](benchmarks-and-quality.md) · [Architecture](../../ARCHITECTURE.md)

**Start here.** Reproduce the [shader and culling failures](#2-make-portable-materials-compose) and [portal transitions](#5-camera-views-post-processing-and-quality) in separate tests. In parallel, capture the [GI controls](#3-let-materials-share-indirect-light), [water and fog](#4-water-mist-and-weather) and [Prism costs](#6-terrain-assets-and-prism). Use the same [timing definitions](#7-pacing-profiling-and-deterministic-playback) across all runs. The [release checklist](#8-implementation-order-and-release-evidence) gives the order of integration.

## First implementation pass

The [material test](../../examples/hook-render-check/main.ts) pairs an animated masked material using explicit gradients with the same motion and colour from a control. The original WebGL 2 compiler rejected `maskedGradients` at `dFdx` in the vertex program. Both backends now draw it, including its shadow and TAA mover. The [bounds regression](../../test/render/hook-bounds.test.ts) shares one mesh between displaced and ordinary materials and checks camera and local shadow counts, material switches, slot reuse and static edits.

The [camera test](../../examples/views-check/main.ts) compares the first frame after an explicit cut with a fresh shot. Prepared lists preserve the single-camera history for applications alternating between views. The [API reference](../reference/api/engine-and-scene.md#camera-views-and-portals) shows how to check the offscreen limit before loading. The [screen test](../../examples/screen-hook-check/main.ts) compares distortion, HDR grading and display colour in one pass with a CPU-transformed control.

```sh
node --test test/render/{gl-hooks,hooks,hook-bounds,views,volume-pass,material-shaders}.test.ts
node tools/build.ts
node tools/gpu-pass.ts --only hook-render-check,screen-hook-check,views-check,edit-check,taa-check --frames 8
```

**Open checks.** The WebGPU `material-shader-check` case `displaced low` differed on 11 pixels with a maximum channel difference of 6 on both the unmodified 0.7.0 engine and this branch in Chrome on Apple Metal. The allowed maximum remains 4. Investigate this separately. The Eclipse integration run used a temporary copy with WebGL 2 bark relief enabled. The published demo retains its fallback until it takes a verified engine build.

## Release decisions

Every item below has work scheduled for 0.7.1. The proposed deliverable depends on the risk of that change.

| Priority | Deliverable for 0.7.1 | Decision before release |
| --- | --- | --- |
| P0 | Reproducible tests, fixes to shader compilation and bounds, regression coverage for views and time, corrected capability docs | Fix the failing case on both backends and keep existing content working. |
| P1 | Working, opt-in implementations of material, lighting, water, volume, quality and pacing improvements | Review each new public option separately. Ship compatible additions that pass their checks. Keep a working example and record the precise blocker for anything still experimental. |
| P2 | Measured comparisons for Prism, per-view temporal resolve, reflection and atmosphere alternatives | Publish the experiment and the decision. Promote an implementation only when it passes its correctness, image, cost and compatibility checks. |

Keep the 0.7.0 defaults, public signatures, existing pack readers and the meaning of current counters. A new required field, an incompatible binary format or a change to default shading needs an explicit versioning decision. Record those decisions for 0.8.0 before cutting 0.7.1. No version bump is part of this proposal.

## 1. Establish the baseline first

Use the 88-second Eclipse flight at revision `5dde4db` for integration. The live URL can change. Record the engine and application revisions with every run. Put small, redistributable test scenes in the engine repository so contributors can reproduce failures without access to Eclipse. The source filenames in this plan refer to the application's `src/` directory. Links to source files point into Zorza.

| Time in Eclipse | What exposed the problem | Small engine test |
| --- | --- | --- |
| [2 s](https://zorza-eclipse.vercel.app/?t=2&hud=1&lightning=0) | Stone steps, gravel, warm bounce from the portal | Plain and hooked copies of a plane, a coloured wall, a thin divider and an emitter |
| [7 s](https://zorza-eclipse.vercel.app/?t=7&hud=1&lightning=0) and 9.2 s | Two simultaneous cameras, then a return to one | Two views of one textured object through an offscreen target, with a moving foreground edge |
| [14 s](https://zorza-eclipse.vercel.app/?t=14&hud=1&lightning=0) and 16.5 s | Grazing refraction, exposed riverbed, moving branches | Wavy glass over numbered tiles with a high-contrast frame border |
| [24 s](https://zorza-eclipse.vercel.app/?t=24&hud=1&lightning=0) and 31 s | Wet cliffs, mist, moving foliage, shafts through branches | A stretched rock and a masked wind-deformed canopy, including their shadows |
| [38.2 s](https://zorza-eclipse.vercel.app/?t=38.2&hud=1&lightning=0) through 44 s | Terrain detail, overlapping light grids, distant haze | A textured ridge with UV seams and a camera crossing several detail thresholds |
| 44.6, 47.8, 53.35 and 58.95 s | Lightning in cloud, rain near the camera, long flight through a front | Dense and sparse fog with a moving narrow light, an occluder and a control without flashes |
| [67.5 s](https://zorza-eclipse.vercel.app/?t=67.5&hud=1&lightning=0), 84 s and loop | Cloud deck, empty GI region, final mark and restart | Sun behind a moving silhouette, a display overlay, seek and loop |

In Eclipse, **G** controls diffuse GI, **R** parallax, **P** Prism, **Q** quality, **U** submission pacing and **H** the profiler. Freeze identical camera, clock, exposure, grain seed and resolution before comparing images. Record moving sequences too. A still misses flicker, ghosting and popping. Keep the flash-free path available in reviews.

## 2. Make portable materials compose

### P0 · Compile only the functions each shader stage uses

**Observed.** A combined wind vertex hook and parallax surface hook compiled on WebGPU. On WebGL 2 the vertex shader contained the surface helper's `dFdx` and `dFdy` and failed to compile. Eclipse split `sprayStone` from `sprayLedge` to avoid the same failure on wet rock and disabled bark parallax on WebGL 2. The fallback retains normal maps, GI, shadows and wind.

- [x] In the [GL hook composer](../../src/render/gl/hooks.ts) and [WGSL translator](../../src/gpu/hooks/wgsl-glsl.ts), walk dependencies from the entry points for the current stage. Retain shared helpers, types, constants, bindings and original source locations. Apply this to forward, depth, shadow and motion programs.
- [x] Accept derivatives and gradient sampling reachable only from fragment code. Reject a derivative reachable from a vertex entry point, including through a shared helper, with the hook name and source location.
- [ ] Extend [GL hook tests](../../test/render/gl-hooks.test.ts). Compile and draw bending bark with a derivative-based surface, cutout leaves and a wet ledge. Verify shadows and motion as well as colour. Remove the backend condition in `wind.ts` once the same material runs on both.

### P0 · Bound deformations locally and support stretched instances

**Observed.** Both [WebGPU](../../src/render/renderer.ts) and [WebGL 2](../../src/render/gl/scene.ts) expand every mesh by the largest local `maxDisplacement` used in the scene. In `rain.ts` a 37 m envelope becomes `37 / 64` and the instance scales back up by 64. In `wet.ts` the demo duplicates and shrinks scans. In `wind.ts` it encodes crown width in the instance's wind vector.

- [x] Track the conservative displacement of the materials that can draw each static or dynamic instance. Cover spawn overrides, material replacement, edits, merged geometry, shadow views and changes before culling. Preserve a safe bound when a material assignment is unknown.
- [ ] Extend the [static](../../src/render/static-world.ts) and [dynamic](../../src/render/dynamic-draws.ts) hook paths to handle per-axis scale. Test inverse-transpose normals, tangent sign, mirrored winding and the same deformation at colour, shadow and motion time. Keep unsupported combinations explicit.
- [ ] Compare against a brute-force visibility reference. A new rain emitter must leave unrelated rock bounds unchanged. No visible branch or drop may disappear as it enters a camera or shadow frustum. Remove the scale tricks and duplicate mesh copies, then measure submitted work and memory.

### P1 · Supply view data and a shared parallax path

**Observed.** A full material definition can read its view vector. The lighter [surface hook](../../src/render/hooks.ts) lacks the active view and tangent frame. `relief.ts` reconstructs them from derivatives, resamples four maps and writes `rockEye` per material, including a separate portal-camera guess. The hook runs after the stock surface has already sampled its textures.

- [ ] Make the actual per-view direction, eye, unperturbed normal and handed tangent frame available to surface shading. Specify perspective, orthographic, double-sided, mirrored and degenerate UV behaviour. Preserve existing hook source and parameter layouts.
- [ ] Prototype a UV adjustment before stock PBR sampling. Share one intersection across colour, normal, occlusion, roughness and metallic maps. Use linear height, a declared reference plane, UV scale, bounded steps, crossing refinement, explicit gradients, atlas padding and distance/grazing fades. Preserve the existing vertex displacement path for silhouettes.
- [ ] Compare ordinary normal mapping, the demo's up-to-12-step occlusion search and the candidate on gravel, wet slate, leaf litter, cliff and bark. Check seams and highlights during a slow dolly. Zero displacement and a missing height map must preserve the baseline. Verify the same material in both views without per-camera writes.
- [ ] Keep wetness, wind and time as composable inputs. Document the existing parameter and texture budgets, report the offending material before compilation and test binding pressure with GI enabled. Remove the repeated texture bindings from `relief.ts`, `wet.ts` and `stream.ts`.

## 3. Let materials share indirect light

### P1 · Hook receivers, multiple grids and reusable bakes

**Observed.** The [0.7.0 GI producer and receiver](../reference/api/gi.md) support a grid of up to 4,096 probes. The scene has one grid. The stock receiver excludes hooks on [WebGPU](../../src/render/irradiance-grid-webgpu.ts) and [WebGL 2](../../src/render/gl/programs.ts). The canyon uses 3,480 probes. `canyon.ts` repacks those same probes and their visibility moments for hooked stone. `bounce.ts` reads two more 4,032-probe grids from an RGBA8 atlas and adds bounce through emissive. Those two grids store irradiance only. Their static bake traces 192 rays per probe against simplified geometry.

1. [ ] Share the stock diffuse receiver with opt-in lit opaque and masked hooks after surface evaluation. Use the shading normal for lobe selection and the geometric normal for visibility. Apply the indirect term exactly once. Keep the existing rules for lightmaps, metal, unlit, glass and blended surfaces. Test a valid opt-out for shaders already adding their own light.
2. [ ] Prototype multiple bounded grids with stable IDs, explicit overlap weights and per-grid update ranges. Preserve the single-grid call. Normalize weights inside overlaps, fade at exterior edges and return zero outside. Report allocated, supported and active grids separately, including texture or buffer limits and a reason for fallback.
3. [ ] Reuse [the existing producer](../../src/gi/index.ts) in an offline example. Preserve bounds, axis order, linear units, six lobes, distance normalization, visibility and a source fingerprint. Check a round trip, truncated files, stale geometry and partial updates. Keep the bake format outside the required asset pack until its compatibility is settled.
4. [ ] Compare a static bake, scheduled probe updates after a light or rigid occluder moves, and the current atlas. Measure light leaks, energy in overlaps, time to converge, CPU time, upload bytes and peak residency. Report the limits of proxy geometry and moving foliage. A change in sun intensity over a static bake is still a static bake.

**Acceptance.** Run the [GI room controls](plan-0.7.0-gi.md) and a valley-to-islands crossing on both backends. A plain material and an identity hook must agree under the same light. Include a thin partition, a camera looking away from the emitter and an out-of-grid control. Turning GI off must leave direct light intact. Retire the duplicate receiver, the custom atlas and the all-zero grid used for the toggle when these cases pass.

## 4. Water, mist and weather

| Priority | Observed in the flight | Work and acceptance test |
| --- | --- | --- |
| P1 · Refraction | `stream.ts` moves a 1 × 2,048 thickness ramp with the camera. The [WGSL](../../shaders/forward.wgsl.ts) and [GLSL](../../shaders/gl/forward.glsl.ts) glass paths clamp an offscreen exit to the last texel. At grazing angles a narrow strip can smear across the water. | Prototype an opt-in fade toward the unrefracted sample as the ray leaves the active viewport. Keep physical thickness independent of the screen edge. Test all four edges, negative clip W, sub-rectangles, changing render scale, jitter, rough glass and the available opaque-colour modes. Remove the ramp when border stripes stop stretching and central refraction still matches. |
| P1 · Glass inputs | [Materials](../../src/render/materials.ts) reject hooks on glass. The river uses transmission plus a separately animated film and foam. | Prototype a constrained pre-transmission normal and flow input. Check that the normal affects refraction and reflected light consistently. Compare with the split draw, including sorting, absorption, shadows and fog. Preserve a documented fallback on limited devices. |
| P1 · Local lights in volumes | `cloud.ts` disables local lights on a storm field after narrow lights revealed a grid. The [WebGPU](../../src/render/volume-pass.ts) and [WebGL 2](../../src/render/gl/volume-pass.ts) passes derive two or four light steps from MSAA. | Reproduce with a moving point and spot at half and quarter resolution. Isolate shadow sampling, local-light evaluation, upsampling and history. Compare interpolation and an independent light sampling budget against a high-sample reference. Re-enable the test light only after checking spatial bands, flash trails, frame time and memory. |
| P1 · Fog and shafts | `sunlight.ts` draws depth-tested translucent slices through spray. Mist at a waterfall can reveal a mesh boundary or a hole as the camera enters it. | Compare slices with a shadowed density field on a camera path through a canopy. Test the near plane, overlapping mist, opaque depth, glass, thin branches and moving spray. Record overdraw and temporal error. Keep authored slices available where they give the better result. |
| P2 · Reflections and atmosphere | A canopy texture approximates reflected trees. Local volumes, procedural thunderheads and a separate high cloud deck cover different distances. | Compare the existing reflection with a bounded planar view and a screen-space prototype. Test offscreen fallback and a moving object. Compare the existing sky passes with a shared sun, wind, density and transmittance model. Inspect the horizon at 39–46 s and the handoff above cloud. Record when a second view or a new pass pays for itself. |

Keep the waterfall profile, foam breakup, moss placement, rain patterns, lightning paths and colour grade in the application. Provide reusable sampling and composition primitives in the engine. A generic storm simulator is outside this release.

## 5. Camera views, post-processing and quality

### P0 · Make capability checks and history transitions reliable

- [ ] Describe offscreen target support directly. Eclipse currently checks `engine.caps.taa` as a proxy. Cover float-target support on WebGL 2, valid format and size, a readable rejection reason and a fallback before the transition starts. Test two cameras using the same material with different eyes, aspect ratios and viewports.
- [ ] Exercise `frame → frameViews → frame` at 5 and 9.2 s, seek, backwards scrub, resize, quality replacement, flash and loop. Inspect the first frame after each transition. Use [existing view cuts](../../src/engine-views.ts) and invalidate affected histories only. Verify a single simulation update per displayed scene step. Check that no old image survives in the portal or volume.
- [x] Correct the [screen-hook reference](../reference/api/engine-and-scene.md#screen-hooks) that lists WebGL 2 as unsupported. The [GL composer](../../src/render/gl/screen-hooks.ts) already exists. Add a test with distortion, HDR grading and display colour on both backends. Document which view and pass each hook affects.

### P1 · Make post effects and quality changes cheaper to integrate

- [ ] Replace the camera-specific plane calculation in `horizon.ts` with a tested projection example. Check the centre and corners throughout the approach, including a non-fullscreen viewport. Keep the eclipse rim and transition shader in the demo.
- [ ] Prototype composition of screen effects inside the existing output draw. `lens.ts` combines drops, flare, portal distortion, lightning and an end title in one source block. Specify ordering, name collisions, parameter packing and a debug view for each contribution. Evaluate an optional read-only depth tap for occlusion, including reverse-Z, transparent canvas, MSAA and render scale. Measure the extra resolve and bandwidth if needed.
- [ ] Separate output size from immutable [quality tiers](../guides/post-processing-and-quality.md#quality-tiers). Eclipse's 4K mode uses Ultra at 3,840 × 1,608. Test a resize-only change first. For tier changes, compare a staged resource rebuild with the current `main.ts` canvas clone and second engine. Reuse decoded assets where safe. Report preparation progress, peak simultaneous memory and time to the first correctly shaded frame.
- [ ] Switch Ultra → High → Performance → 4K → Ultra during playback and on pause. Preserve time, sound, volume, GI, parallax, Prism, overlays, focus and camera. Cancel or fail a preparation midway. The previous renderer must remain usable. Repeat until resource counters settle and verify that the old device and listeners are released.

### P2 · Measure per-view temporal resolve

The [WebGPU](../../src/render/views-webgpu.ts) and [GL](../../src/render/gl/views-gl.ts) view slots count history frames. That counter alone does not provide a temporal resolve. Compare the current full-resolution portal with independent history, jitter and motion per view. Test a stationary destination, fast foreground motion, disocclusion and the first frame after a cut. Report ghosting, VRAM and GPU time at 1,920 × 804 and 3,840 × 1,608. Keep the current single-view TAA path intact.

## 6. Terrain, assets and Prism

### P1 · Reproducible asset preparation

- [ ] Record source revision, licence, unit scale, axes, height range, colour space, UV convention and checksum for each input. A public test must work with a small generated terrain and freely redistributable materials. Include a steep ridge, a seam, a moss-covered section and rock under shallow water.
- [ ] Compare the existing pack and [streaming](../reference/api/streaming.md) paths with the demo's raw meshes, elevation samples and separate textures. Validate truncation, index range, unsupported attributes, tangent splits and index widening. Give derived geometry, GI and hierarchy data a source fingerprint so a stale bake with identical vertex counts is detected.
- [ ] Record download, decode, upload, first useful frame and peak resident bytes by asset class. Exercise cancellation, retry, a missing optional hierarchy and loading a second quality tier. Avoid loading WebGPU-only bark maps on a backend that cannot use them.

### P2 · Prove whether Prism saves frame time

The [0.7.0 Prism plan](plan-0.7.0-cluster-lod.md) shipped as a design. Eclipse embeds an experimental selector from `d1476870`. It builds a separate mesh per node, copies packed vertex records, spawns handles and toggles visibility on the CPU in `prism.ts`. All levels remain resident.

| Recorded control at 38.2 s | Full terrain | Eclipse pilot |
| --- | ---: | ---: |
| Teton triangles before renderer culling | 119,040 | 104,764 |
| Terrain draw ranges | 1 | 53 |
| Whole-frame WebGPU draw calls in this run | 3,930 | 3,982 |
| Whole-frame WebGL 2 draw calls in this run | 106 | 158 |

At 60 Hz across 35.6–41.3 s the **terrain-only** triangle reduction averaged 11.55%. The pilot uses 127 nodes, a 3,072-triangle leaf limit, 3.8 scene units of build error and a 12 px tolerance at 1,920 × 804 scaled with width. The 52 extra draws explain why the next test needs a frame-time comparison. These counters establish no FPS gain. Compare each backend against its own controls.

1. [ ] Profile the original scene to identify the limiting pass. Replay original geometry, ordinary object LOD, the current selector and shared vertex storage with compact selected index ranges. Hold material, camera, output size and measured silhouette error constant. Include a second scene with several opaque textured meshes.
2. [ ] Audit every distinct cut for exact coverage, borders, normals, tangents, UV seams, material membership and conservative bounds. Test mixed levels, the near plane, an FOV change, a threshold crossing in motion, shadows, two cameras and corrupt or missing archives. Fall back to the original draw on an unsupported cut.
3. [ ] Measure selection, submission, CPU and GPU frame time, draw count, upload, resident bytes and load cost. Keep the original and a full-cut shortcut. Follow the [Prism promotion criteria](plan-0.7.0-cluster-lod.md#proposed-experiment-after-070), including a matched-error win against conventional LOD on the M5. Record a missing run as open. Require separate evidence before pursuing GPU selection, occlusion, paging or a new pack section.

## 7. Pacing, profiling and deterministic playback

- [ ] **P1 · Frame completion.** Eclipse's `pacing.ts` reaches into the canvas for `queue.onSubmittedWorkDone()` or WebGL fences and uses a `MessageChannel` with at most two submissions outstanding. Prototype a backend-independent completion signal and a bounded queue. Keep ordinary `requestAnimationFrame` pacing. Test unavailable fences, throttling, hidden tabs, pause, cancellation, device loss and destruction with work pending. Do not equate submission rate with display refresh.
- [ ] **P1 · Measurements.** Extend [existing stats](../reference/stats.md) with the originating frame and view for delayed GPU results. Keep wall time around the caller's draw separate from the engine's CPU split. Distinguish stale samples, missing timestamps, draw ranges, submitted triangles, light clusters and geometry clusters. Reset the measurement window after a cut, seek, resize or pacing change. Check p50, p95 and p99 against a saved trace. Missing measurements display a dash.
- [ ] **P1 · Clock and capture example.** Use an external audio playhead while sound is enabled and a monotonic clock while silent. Keep camera retiming separate from rain, music and flash cues. Test mute, gain, seek, pause, resume, hidden tabs and looping without restarting the mix or duplicating a voice. Capture the same camera at fixed timestamps and at variable presentation rates. Verify 2,112 frames at 24 fps over 88 seconds and a matching 48 kHz stereo track. Keep codecs, music, animated branding, HUD and the loading design in the application.

## 8. Implementation order and release evidence

| Order | Work that can run together | Evidence to attach |
| --- | --- | --- |
| 1 | Baseline scenes, paired controls, capability and documentation audit | Reproduction commands, engine revision, fixture hashes, traces and annotated failing frames |
| 2 | Stage compilation, bounds, view transitions, independent water and fog reproductions | Failing tests fixed on both backends, unchanged control renders |
| 3 | Active-view material data and parallax, first GI receiver, frame completion and stats | One shared shader, identity-hook comparisons, timings with samples tied to frames |
| 4 | Grid blending, glass and volume candidates, quality changes, asset preparation | Image sequences, memory and load measurements, teardown and fallback tests |
| 5 | Prism, reflections and per-view resolve comparisons, then the full flight | Per-candidate ship, experimental or defer decision with evidence and the remaining demo workaround |

Suggested division of work. The renderer maintainer checks shader and resource costs, the test maintainer replays the public fixture and the Eclipse maintainer removes the corresponding workaround on a comparison branch. The release maintainer records the result against the candidate revision.

| Candidate | Control | Evidence to record | Outcome to record |
| --- | --- | --- | --- |
| Fix | Failing 0.7.0 fixture | Before and after frames, regression test and unaffected control | Fixed or still reproducible |
| Opt-in feature | Existing application workaround and a scene with the feature disabled | Both backend results, image difference, frame and memory cost, compatibility review | Ship, retain experimental status or defer |
| Experiment | Best measured alternative at matched quality | Paired measurements, failure cases and reproducible command | Promote, continue investigation or close |

Run the relevant checks while implementing each change. Before the release, use the [repository verification rules](../../ARCHITECTURE.md#11-verification-rules) and the [GPU testing guide](gpu-testing.md) from a clean checkout.

```sh
npm run typecheck
npm run check-architecture
npm test
node test/tools/validate-shaders.ts
node tools/build.ts
node tools/gpu-pass.ts
npm run bench -- quality
node tools/build-package.ts
node tools/check-package.ts
```

- [ ] Run the small fixtures on real WebGPU and WebGL 2, including limited float targets, sampler pressure and missing timer queries. Exercise DPR 1 and 2, all four demo profiles, resize and device teardown. Capture both the first frames and steady state. Require zero validation errors, zero late compiles and a flat heap over 300 warmed frames.
- [ ] Compare against 0.7.0 with each addition disabled. Check image, pass count, pipelines, render-target bytes, steady-state allocations and package startup limits. Run the existing visual comparisons and review changed marks. Verify both 2D and 3D consumers of the installed package.
- [ ] For performance claims use [paired measurements](plan-0.7.0.md#performance-gates) at matched image quality. Record the machine, driver, browser, resolution, warm-up, reference and A/A margin. A speed claim needs nine clean pairs, at least eight wins and a median beyond that margin. Publish ties, losses and missing data separately. The [limited 0.7.0 review](release-notes-0.7.0.md#performance-qualification) does not qualify this release.
- [ ] Replay Eclipse with the installed candidate. Compare the reference and candidate with each workaround removed individually, then together. Archive the seven feature cues, GI and parallax toggles, shot timings, full motion and audio checks. Keep private assets and recordings out of public test dependencies.
- [ ] Update API pages, the example, release notes and migration notes. For every open item record the affected backend, current fallback, evidence still needed and next version decision. Describe GI, volume and Prism status independently.
