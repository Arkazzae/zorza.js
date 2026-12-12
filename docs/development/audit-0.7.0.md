# 0.7.0 audit, 12 December 2026

Four read-only audits (engine source, tests and CI, measurement tooling and process, public API and docs) and three independent reviews of the 11 December fix commits ran against `release/0.7.0` at `12ae0d53`. This page is the list of what they found, ranked inside each group. The release status is in [status-0.7.0.md](status-0.7.0.md); the gate rules are in [plan-0.7.0.md](plan-0.7.0.md).

How to read it:

- **When** says whether the item is fixed before the 0.7.0 tag or after the release. "Before" items are cheap now and permanent later (public names, error codes), or they are defects.
- The previous round of work stopped at `755da126`. **State** is `open` when the work needs an owner, `paused` when a patch or probe awaits review, `fixed <commit>` when a fix has landed here, and `verified <commit>` when a missing check has passed. Source structure items record their disposition in the last column.
- A finding marked *plausible* was derived by reading and has no failing run yet.

## Defects in the code

Confirmed ones have a failing run on the fake devices or in Node.

| Id | Defect | Where | When | State |
| --- | --- | --- | --- | --- |
| D1 | Diffuse GI: a probe just behind a face sees through it. Regression from the skin fix `67d4870f`; breaks "opaque backsides always occlude". | `src/gi/geometry.ts:293`, `src/gi/index.ts:126-128` | Before | fixed `181e0945` |
| D2 | Diffuse GI: the same fix is incomplete. A lit face seen from inside the skin shadows itself, and the skin scales with probe spacing while float32 rounding scales with the coordinate. | `src/gi/index.ts:224`, `:234`, `:252` | Before | fixed `181e0945` |
| D3 | Scene edits: a prepare queued behind an aborted one runs after `scene.destroy()` and writes into released buffers, on both backends. | `src/render/edit-webgpu.ts:435-450`, `src/render/gl/edit-gl.ts:266-280` | Before | fixed `407a23f1` |
| D4 | Scene edits: aborting a sliced prepare no longer frees the queue. The next edit publishes after 96 frames where it took 1. | same chain | Before | fixed `407a23f1` |
| D5 | 2D: `render` right after `createScene({ blendModes })` works on WebGL 2 and throws on WebGPU. | `src/2d/webgl2.ts:439-452`, `src/2d/webgpu.ts:229` | Before | fixed `fa3315df` |
| D6 | 2D: `scene.ready` rejects on WebGL 2 and resolves on WebGPU when the engine is destroyed or the device is lost mid-compile. | `src/2d/webgpu.ts:86-88` | Before | fixed `94149240` |
| D7 | WebGL 2 TAA: every frame of the compile window chains another load, and a failed link recompiles once per queued callback. | `src/render/gl/renderer.ts:920`, `:382-401` | Before | fixed `b23f914b` |
| D8 | Volumes: a flat grid gets one or two march steps, and shadow and local-light samples follow the step count (`b0454dc8`). | `src/render/volume-fields.ts:101-102`, both volume shaders | Before | fixed `6d412473` |
| D9 | Volumes, WebGL 2 RGBA8 path: a ray that misses the medium writes its depth unpacked while the composite reads it packed. | `shaders/gl/volume.glsl.ts:114`, `:248` | Before | fixed `cff5e964` |
| D10 | `color.fromHex` rejects the `Float64Array` colour records the engine itself exposes, so a documented call fails to compile. | `src/core/math/color.ts:21` | Before | fixed `30280166` |
| D11 | The irradiance grid check accepts `null`, `true` and strings from an untyped caller. | `src/render/irradiance-grid.ts:107-115` | Before | fixed `26149498`, `5e23b809` |
| D12 | Scene setters (`setTransformAxes`, `setTint`, `setUser`, `setUvTransform`) accept any number; a NaN reaches culling unreported. | `src/engine-scene.ts:226` | Before | fixed `24cada03` |
| D13 | Hover text is wrong: `Scene.edit()` says no renderer applies edits; `MaterialDesc.clearcoat` says WebGL 2 refuses a coat. | `src/engine.ts:496-501`, `src/render/content-types.ts:349` | Before | fixed `3389d332` |
| D14 | 3D WebGL 2 has no GPU timer, so `stats.gpuMs` stays 0 and dynamic resolution runs on CPU frame time. | `src/2d/gl-timer.ts` is used by 2D only | After | open |
| D15 | On frames that no longer split, `gpuMs.main` omits the volume march and composite. | `src/render/forward-pass.ts:306-307` | After | open |
| D16 | 2D WebGL 2: between `isContextLost()` turning true and the event, `ready` can resolve with a dead program. | `src/2d/gl.ts:238`, `:292` | Before | fixed `94149240` |
| D17 | *Plausible.* 2D HDR bloom: the threshold runs after the half-resolution filter, so a one-texel emitter needs radiance above 4 to bloom. | `src/2d/bloom-webgpu-shaders.ts:15-26` | Before | fixed `e604e292` |
| D18 | *Plausible.* Volumes at MSAA silhouettes: sample 0 replaces the nearest depth and leaves a one-pixel fringe (`c0397231`, `a94d4f3d`). | `shaders/volume.wgsl.ts`, `sceneDepth` | After | open |
| D19 | *Plausible.* WebGL 2 passes six doubles to `prepareDynamic` and recomputes `sceneToDisplay` each fog frame, both boxed per frame unless V8 inlines them. | `src/render/gl/renderer.ts:952`, `:1052` | Before | fixed `8a420d92` |

A hunt over the engine's lifecycle and wrong use added these, each with a failing test on the fake devices:

| Id | Defect | Where | When | State |
| --- | --- | --- | --- | --- |
| D20 | A mark on a dead slot breaks every later frame. `slotOf` of a dead handle is −1, the documented bulk recipe passes it to `markMoved`, and the upload then throws on every frame; `markJoints` does not clamp at all. | `src/render/dynamic-draws.ts:930-936`, `src/render/joints.ts:114-118` | Before | fixed `66cdb907` |
| D21 | WebGL 2 leaks programs, samplers and framebuffers when `engine.destroy()` lands during a load: caches are filled after the release emptied them. | `src/render/gl/programs.ts:427-441`, `gl/scene.ts:453-472`, `src/fx/particles-gl.ts:81-86`, `gl/renderer.ts:396`, `:1335` | Before | fixed `9a868de7` |
| D22 | An `onError` handler that destroys the engine or the scene during a frame leaves the frame running on released objects. | `src/render/renderer.ts:1070`, `gl/renderer.ts:582`, `:922` | Before | fixed `6b821ea0` |
| D23 | A clock reading earlier than the last gives `update` a negative `dt`, and a `Stepper` inside it then throws. `fixedDt` is not validated: `Infinity` and strings are accepted. The GI guide's own loop mixes the two clocks. | `src/core/clock.ts:26-37`, `src/engine.ts:638` | Before | fixed `218ab0af` |
| D24 | Options are not validated at creation: `tier: 'High'` and `'constructor'`, a non-function `onError`, fractional or NaN capacities (a plain `Error` or `RangeError`), `lightCulling: 'foo'`, `null` options. | `src/render/quality.ts:55`, `src/core/handle.ts:60`, `src/engine-scene.ts:300` | Before | fixed `ee5f6dd3` |
| D25 | Volume writes throw after `scene.destroy()` where the docs say writes become no-ops; a volume without `medium` throws a `TypeError`. | `src/engine-scene.ts:85-90`, `src/render/volume-fields.ts:136` | Before | fixed `28581b6f` |
| D26 | Destroying the engine while TAA loads sends a "could not load" report to `onError`. | `src/render/renderer.ts:531` | Before | fixed `b23f914b` |

The same hunt listed behaviour the documentation does not define, which needs a decision and a sentence each: a scene passed to another engine's `frame`; `createScene` during a 3D device loss (resolves to a scene that draws nothing, where 2D throws); `resize` to NaN, to zero and past the texture limit; `stats.instancesAlive` counting statics on WebGL 2 only; stale handles that are silent in 3D and throw in 2D.

A hunt over the logic outside rendering (physics, physics2d, animation, input, audio, geometry, core) produced P1–P11 before the physics fixes. A follow-up run reproduced P12 on both the original and the revised code.

| Id | Defect | Where | When | State |
| --- | --- | --- | --- | --- |
| P1 | A body wider than about 16 triangles sinks into or falls through a flat heightfield or triangle mesh: the contact group holds 64 raw points and drops every triangle after it fills, so all kept contacts sit on one edge. A 3 m box on 0.25 m cells is 266 m down after 10 s. | `src/physics/mesh-collide.ts:139-160` | Before | fixed `c8fcbd40` |
| P2 | A body with `ccd: true` freezes while it touches static or kinematic geometry and moves faster than about 6 cm/s: at time 0 the gap is already inside the target, so each step rewinds it and keeps its velocity. | `src/physics/ccd.ts:89`, `:148` | Before | fixed `c0a8fbe3` |
| P3 | The character controller hangs in mid-air on a slope steeper than `maxSlope`: the slope is turned into a wall for downward motion, so the fall is never deflected. | `src/physics/character.ts:141` | Before | fixed `a1f5de98` |
| P4 | `stepHeight` is not a limit: ledges up to about 1.7 times it are climbed. | `src/physics/character.ts:172` | Before | fixed `53148db5` |
| P5 | A collider's `frictionCombine` or `restitutionCombine` cannot take effect against a default collider, because the default rules rank highest. Ice with friction 0.02 and `'min'` gets 0.11. No behavioural test covers the rules. | `src/physics/world.ts:117-129`, `:452-453` | Before | fixed `858d6258` |
| P6 | 2D `rayCast` misses a polygon when the ray enters exactly through a vertex (38 of 360 rotations of a box). | `src/physics2d/collision.ts:189` | Before | fixed `4bcf824e` |
| P7 | Rays miss rounded boxes, cylinders and hulls at shallow angles: the march steps by distance with a 64-step cap. | `src/physics/queries.ts:347-373` | Before | fixed `5f83212c` |
| P8 | `shapeCast` against a half-space reports the probe core's support point as the hit point (off by the radius). | `src/physics/queries.ts:597-605` | Before | fixed `a00efcfa` |
| P9 | A ray through an exact interior vertex of a mesh or heightfield falls through the crack between triangles. | `src/physics/mesh-collide.ts:169` | Before | fixed `c3f2786f` |
| P10 | A `createBody` that throws leaves an orphan body: the body is allocated before its colliders are checked. A spawner that catches capacity errors loses slots. | `src/physics/world.ts:272`, `:435-436` | Before | fixed `9c1fa5ce` |
| P11 | Setting `paused = true` inside a `Stepper` step does not stop the remaining steps of that advance. | `src/core/stepper.ts:79` | Before | fixed `23692d17` |
| P12 | Extreme-speed CCD still lets a rotating rod cross a 1 cm wall at 1,500 m/s. Case 58 of the 300-case, seed-1 run crossed on step 3 on both `755da126` and `05304faf`. This is separate from the initial-contact freeze in P2. | `src/physics/ccd.ts` | Before | fixed `e1e94b6b` |

The same hunt corrected D12: scale is checked; positions, quaternions, `setTint` and `setUser` are not, and what a NaN position does to culling depends on the NaN's sign bit, so it can differ between processors. Behaviour it found undefined in the docs: a snapshot restored into another world throws a `TypeError`; a zero-length ray returns nothing from inside a shape; a clip event at time 0 never fires on entry; one animation update that spans several loops emits one event; `quat.normalize` of a huge quaternion returns zeros.

## Installed package and examples

The package checks on the host's Node version missed two failures in the documented consumer paths. Both came from testing a packed install. A separate TypeScript pass supplied context for individual documentation blocks, so a diagnostic there needs checking in its intended example.

| Id | Finding | When | State |
| --- | --- | --- | --- |
| C1 | On Node 20.12.0 and 22.0.0 even CLI help failed at import time. The KTX2 reader and PNG encoder imported zlib functions missing from older Node versions. The CLI now reports lack of Zstandard support only for a texture that needs it. | Before | fixed `414e36ce` |
| C2 | The Vite quick start packed a file to `public/level.bin` but resolved it relative to the built module in `assets/`, returning HTTP 404. The quick start and pack guide now use the document base. | Before | fixed `505fe5d8` |
| C3 | Recheck the TypeScript examples for fog (exposure read before scene creation), shader and screen hook descriptors (literal widening), skinned bounds (tuple width), and streaming (camera update arguments). The colour-array case is D10. | Before | fixed `a530c66d` |

## Rules of the project the repository breaks

The rules are the ground rules in [ARCHITECTURE.md](../../ARCHITECTURE.md) §1 and §11. The rule stays; the repository changes.

| Id | Rule | Breach | When | State |
| --- | --- | --- | --- | --- |
| R1 | Nothing in the repository knows a specific game. | The external pilot, its source patches and fixtures now live outside the release tree. All 41 synthetic rows are unchanged. | Before | fixed `4e2641ba` |
| R2 | Stay measurably faster than alternatives. | No 0.7.0 gate has a verdict. A tie lets a feature ship but is recorded as "not yet ahead" with a performance item; only a win may be called faster. | Before | open |
| R3 | Zero frame-loop allocations. | Captured stepper, shape and safe-area evidence on h3. Added probes for 2D anchors and the WebGL 2 frame loop. Camera and final frame evidence remain open. | Before | in work |
| R4 | Shader structs come from single-source tables. | Eight host-shared structs are laid out by hand and filled at literal offsets: `Volume`, `History`, `Composite`, `AmbientParams`, `VelocityParams`, `VelocityView`, `ShadowView`, `MoversView`. One (`1af91dc7`) already rendered wrong. | Before | tables and byte checks `4d530eef`, `97c9a9f4`, `c9f1fa68`, `b0e6684a`, `6ada3f89` |
| R5 | GPU changes are verified on real hardware. | The PR now runs Linux shader and browser checks. The first R9700 run passed 111 of 114 cases. Both GI fixtures passed on both backends. | Before | hardware rerun pending |
| R6 | Errors are `EngineError` or `PackError`. | 97 sites throw a plain `Error` (audio 38, input 25, anim 7); they miss `instanceof EngineError` and keep their full text in the production build. | Before | fixed `2c1fffec` |
| R7 | Rendering features are gated by the image-quality suite. | The [WebGPU comparison](../../bench/results/070-quality-preflight.md) checked 51 cases against the references and rechecked exceptions against 0.6.0. | Before | final pair of backends pending |
| R8 | Physics replays bit for bit between Node and Chrome. | The [replay check](../architecture/physics-and-audio.md) on h3 matched every hash and all 33 snapshots across 11 scenes. | Before | verified on the tree at `e06f34ca` |
| R9 | The architecture document describes the code. | No `/gi` entry, stale feature states, "four exceptions" against 11, seven features missing from the feature-word list, 23 code comments that cite sections that moved. | Before | module and shader maps `6a8a962d`, comment references pending |
| R10 | Engine code serves games. | Benchmark aids sit in the engine and its public types: `rewriteDynamic`, `PostSettings.passRepeat` and `debugRamp`, `RenderOutputOverride`. | After | open |

## Public API and documentation

Names and error codes are permanent once tagged, so the first five are before the tag.

| Id | Finding | When | State |
| --- | --- | --- | --- |
| A1 | Error codes hash the file path with the message, so moving a message renames its code: 22 of the 27 codes that vanished since 0.6.0 have identical text. The package links to `blob/main`, which will lose those anchors. Values print joined by spaces without the message. `errors.md` is linked from no user page. Its line column changes in a fifth of all engine commits. | Before | fixed `79498932` |
| A2 | Keep separate operations for 2D fitting, 3D framing, probe updates and density writes. The [upgrade notes](release-notes-0.7.0.md#upgrading) explain the units, shared anchor entry point, engine and scene options, and fixed-step conversion. | Before | reviewed, names retained |
| A3 | `Camera2D.setScreenOrigin` is marked internal but ships in the declarations; there is no `stripInternal`. 57 types used in public signatures cannot be imported. `checkBackendSupport` and the `Backend` types come only from `zorzajs/2d`. | Before | fixed `60e65d81` |
| A4 | Two stability labels in prose only ("experimental", "not qualified"), no `@experimental` tag, none in the digest or the index. | Before | fixed `c972f53d` |
| A5 | The API digest names 24% of runtime exports and none of the 0.7.0 additions; the reference pages name 50%. `compressClip` is documented and not exported. Nothing tests the coverage. | Before | open |
| A6 | Stale statements: "arrive in 0.6.0" (`guides/custom-meshes.md:73`), "off by default in 0.6.0", RFC 22 and 24 as planned, `start/requirements.md` written as branch notes, README sizes from before 0.6.0 and no mention of WebGL 2. | Before | fixed `379d1143` |
| A7 | The [2D worlds guide](../../examples/2d-worlds/README.md) now explains the controls and checks. Separate the 33 check fixtures from the 13 demos after release. | Before (README), after (move) | fixed `5f7cdbd0` for the guide |
| A8 | The public surface has no boundary: `export *` in `anim` leaks 49 helpers, `input` exports 130 undocumented constants, `World` and `AudioEngine` expose internals. | After | open |
| A9 | Promised for 0.7.0 and not done or recorded: the ray-query traversal, "at most 10 start files under esbuild". | Before (notes) | recorded in [release notes](release-notes-0.7.0.md#follow-up-work) |
| A10 | Older 3D and 2D splits (`fixedStep` against `stepFixed`, `addCollider` against `createCollider`, silent against throwing dead handles). Add aliases in 0.8.0. | After | open |

## Tests and CI

| Id | Finding | When | State |
| --- | --- | --- | --- |
| T1 | The fake devices accept invalid shaders, usage flags, alignment and framebuffers. Seven of the nine GPU mutations passed the selected Node tests, including invalid shader text and swapped uniform slots. The two detected changes affected WGSL lighting and a shadow hash. The tenth mutation changed physics friction and failed the trace hash. | After, started before | open |
| T2 | No shader is compiled outside the hand-run pages. Add WGSL and GLSL validation to CI first, then a software-GPU run of the check pages. | Before (validation) | validation `b8ec56c8` and `fe478a9a` |
| T3 | CI does not run for `release/**`; `main` does not require the `package` job that holds the size ceiling; `dev` takes direct pushes (19 of 123 were red). The tag workflow runs no typecheck. | Before | CI and tag checks `a14a7fc5`, repository settings unchanged |
| T4 | The volume fixture now checks light and transmission against a CPU implementation. Browser CI exercises 2D and the GI receiver on WebGPU, and the hardware matrix includes the GI room. | Before | CPU reference `c131f3bb`, hardware rerun pending |
| T5 | `gpu-pass` runs one parameter set per row. The volume variants, the 2D exercises and the GI room run outside it. Its row list is parsed from Markdown and the test asserts only "at least 20". | Before | fixed `7c8dbbab` |
| T6 | Allocation tests are the main flake source: four methods, 60-second retries, an unpinned Node. | After | open |
| T7 | 174 shader hash literals with "undo" helpers catch every edit and diagnose none. Physics combine rules have no direct test. | After | open |
| T8 | Tests read committed result files and skip silently when the comparison engines are absent. | Before | fixed `a3f959da` |
| T9 | The commit hook rejects `Merge branch 'codex/...'` because the name test runs before the merge exemption. | Before | fixed `a14a7fc5` |

## Measurement tooling and process

| Id | Finding | When | State |
| --- | --- | --- | --- |
| M1 | The 41-row release queue now applies the amended evaluator across 2D, stepper and framing. Standalone legacy runners in other suites still have their own rules. | Before | fixed `f7eeb6d0` for the ship set |
| M2 | The validated margin has no ceiling (the stepper recorded 44%). Under "a tie passes", more noise means a looser gate. A margin above about 10% must read "undecided". | Before | fixed `189c319c` |
| M3 | The installed `pixi-filters` 6.1.5 matches `bench/vendor-package.json` but is missing from the installed lock and version record. The documented reinstall clears the vendor directory, including the KTX encoder. | Before | fixed `0c181e47` |
| M4 | Exclude verdict evaluation from timing pins. Reduce the remaining file list and review the toolchain pins after release. | Before (evaluators out), after | fixed `e7e40074` for evaluation |
| M5 | No machine-wide lock: two checkouts can time at once. | Before | fixed `e05b7efc` |
| M6 | The 3D gate needs a win in about 1,500 cells, including metrics where both engines read zero. It cannot pass. | After | open |
| M7 | Release-specific code is copied per release: 1,401 lines with the version in the file name, `*060` lane names in 13 files, "Apple M5" in 10 checks. It should be one runner and a release manifest. | After | open |
| M8 | About 2,000 lines in 13 files repeat the paired runner (launch, retry, lane rotation, identity checks, A/A ladder, checkpoints). | After | open |
| M9 | 1,780 lines of plans for closed releases sit beside live process, and live documents route readers into them. | Before | fixed `379d1143` |

## Source structure

These cost every future change. Sizes are estimates from the audit.

| Id | Finding | Remedy and size | When |
| --- | --- | --- | --- |
| S1 | The two 3D renderers are kept in step by hand: `renderFrame` twice, the scene build twice with the same 29 checks, edit refusals in three wordings, 126 shader functions in both languages, 223 comments that point at the twin. Fixes have had to be repeated (`b38b780f`, `704e7c62`, `23e47ec2`). | One frame plan, one `writeFrameUniforms`, one scene plan, one `edit-checks`, with no device and no WGSL import. 5 to 8 days. | After |
| S2 | Shader variants are made by editing text at anchors through eight helpers; 20 call sites do not check how many times the anchor occurs. The same bug was fixed twice on 11 December. | One count-checked helper and a checker rule against `.replace(` on shader text, proved by a snapshot of every variant. 1 day. | Before |
| S3 | A new mesh field could disappear when a scene was edited. | The copy and publish paths share checked field lists. Adding a column to either arena without listing it fails type checking. | Before · fixed `107ab004` |
| S4 | The scene and renderer shared camera and edit records through circular imports. | The `scene-contract` module owns the shared records and geometry feature bits. The architecture checker reports two exceptions, down from eleven. | Before · fixed `c6a72a61` |
| S5 | The material feature word has one bit left and the sort key is full. | Named the WebGL 2 forward flags and derived sort shifts from the existing widths. Widen the word before the next feature. | Before · names fixed `d8c52fff` |
| S6 | `createGlBackend` is one 1,182-line closure over about 40 nullable variables; camera views swap nine of them in and out. | Record plus module functions, as the WebGPU renderer is. 3 to 5 days. | After |
| S7 | The package included an unused SSR prototype and a superseded instance module. | Moved the SSR prototype into `examples/support/ssr`, removed the old module and trimmed unused exports. Reserved grid slots preserve the shared uniform layout. | Before · fixed `e3ee199d` |
| S8 | Comments that will rot: 22 describe the code relative to an earlier version, 34 cite release plans, 20 carry timings, 11 doc comments are orphaned above nothing. | One comment pass. 1 day. | Before |
| S9 | `dynamic-draws.ts` is 2,514 lines with a 115-field record that outside modules write. | Operations for what outsiders do, then a split. 1 to 2 weeks. | After |

## Readings from the diagnostic probe

The probe attempted 41 rows. It produced 28 three-group 2D reports and three smoke reports (the stepper and both safe-area backends). Five reports used `2fe9f30b` and 26 used `12ae0d53`, with only documentation changes between them. The ten paired stock rows stopped before measurement because Git reported two untracked symlinks in the 0.6.0 checkout. Use a clean checkout of `v0.6.0` for the baseline. None of these attempts qualifies a row.

A separate check at `94149240` used a clean `ec9611e1` baseline. All ten stock rows ran once, with matching pixel hashes for each of the five scenes across both backends and all 72 launches. Timing still needs nine valid pairs and validated controls on one frozen build.

- **Promising:** large colour-mapped surfaces, render targets and capture on WebGPU, bloom against PixiJS except at 448 pixels on WebGL 2, shape batches against PixiJS and the retained pool.
- **At risk:** sprite hooks (GPU on WebGL 2 against PixiJS, CPU on WebGPU against Canvas2D), capture on WebGL 2 against Canvas2D, debug shapes against Canvas2D on WebGPU and 1,000-sprite blends on WebGL 2. For WebGPU chunked uploads the control medians span 0.453 to 0.921 ms, covering both the full upload (0.913 ms) and Canvas2D (0.628 ms). A single ratio hides this spread.

These rows are where the performance pass goes first.

## What the audits found solid

- No `any`, no pending-work markers, strict types, zero module-boundary violations, zero runtime dependencies.
- `struct-layout.ts` is the right design; R4 is about how much of the code uses it.
- CPU-side code is tested for real: physics against physical laws and bit-exact snapshots, packs against independent decoders, the GI producer against an independent room reference, audio against an independent parameter evaluator.
- The check pages are well designed: at least 34 of 46 fail on their own checks against a CPU twin, a fresh build or the other backend.
- Publishing: split build and publish jobs, pinned actions, a tarball digest re-checked before publish, provenance.
- The 3D start ceiling works and has caught regressions of 7 bytes.
- No broken relative links; the README's first snippet is type-checked against the installed tarball.
