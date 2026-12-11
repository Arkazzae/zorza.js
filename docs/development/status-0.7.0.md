# 0.7.0 release status

Updated 11 December 2026. Release work continues on branch `release/0.7.0`, which starts at `1cdbbf09` (equal to `dev` and `origin/dev` at that point). The package version is `0.7.0`, and the release candidate is frozen at `0d875ff3`: later commits change no file under `src` or `shaders` and not `package.json`. The Apple M5 on AC power decides every performance gate; h3 results are supplementary. [Release plan](plan-0.7.0.md) · [Performance gates](plan-0.7.0.md#performance-gates)

## Verified at `0d875ff3`

All on the M5 with Chrome 158.

- Both TypeScript projects and the architecture check pass, with 0 violations and 11 recorded exceptions. `npm test` passed 2,103 of 2,104 tests; the skipped test needs `ZORZA_TEST_PACK`. The error table is current.
- The installed package passes all 22 checks. A page importing `createEngine` downloads 116,126 B with brotli at start on WebGPU and 97,664 B on WebGL 2 (Vite 8.4.0), against the ceilings of 116,745 and 98,664 B recorded at `v0.6.0`. `tools/start-ceiling.json` holds the new figures.
- `tools/gpu-pass.ts` passed 77 of 77 runs over every page in the [GPU testing table](gpu-testing.md#example-test-pages-examples), which now lists the 0.7.0 check pages. `2d-opaque-fallback` runs only under [its own procedure](../../bench/results/070-2d-opaque-fallback.md) and was not repeated; its WebGL 2 SDR path passed `2d-bloom-check` with `sdr`.
- Parameter variants passed on both backends: `volume-check` at each tier, with TAA, `thin`, `shadow`, `locals`, `fade`, `glass`, `churn` and `allocations`, and with `sdr` on WebGL 2; `weather-map` with `exercise=1` in both projections and with `allocations=1`; `2d-worlds` with `fixture=1` and `exercise=1` in both worlds.
- Twelve viewer frames without volumes (`glass`, `particles`, `compat`, `materials`, `post`, `fog`; both backends) were byte-identical to `b8b46c91`, the tree before the volume performance commits.
- The installed diffuse GI room passed 13 of 13 checks on WebGPU, WebGL 2 and WebGL 2 without float colour targets.
- No release-machine timing row has passed yet. The queue needs the unattended window in step 3.

## Path to the release

1. **Fix the defects found in the takeover review** (below). Each fix lands as its own commit with targeted tests. Done on `release/0.7.0`, except the two open rows.
2. **Make the queue runnable.** Done. Progress was pinned to the checkout's HEAD, so a docs-only commit voided it; it is now pinned to hashes of the engine tree (`src`, `shaders`, `package.json`, `package-lock.json`) and of the harness files a row measures with. `--rows`, `--kinds` and `--ship-set` select rows, and `--keep-going` passes over a row the machine keeps too busy for. `bench/qualify-unattended.sh` refuses to start on battery and wraps the queue in `caffeinate` with a stop file. The quiet-machine limit stays 0.5 foreign CPU cores, defined once in `tools/bench/machine.ts`. On the M5, WindowServer and an open IDE alone use about 0.6 cores, which matches the 0.60–0.74-core rejections in every earlier attempt. Release timing therefore needs an unattended window: AC power, GUI apps closed, display asleep. Any change under `src` or `shaders` voids collected rows, so the candidate is frozen first.
3. **Collect the ship set first.** That covers the 2D feature rows, stock 2D, safe area and stepper. Then collect the volume, 3D and GI rows in separate windows.
4. **Apply each row's rule from the plan.** A row whose gate fails doesn't ship, and neither do the rows built on it. Record each hold with its measurement.
5. **Release checks and publication.** Install the package, check the selected contents, update the guides and migration notes, then tag and publish. The owner approves the tag and the publish.

## Gate status before M5 qualification

"Diagnostic" means one or a few launches without validated A/A controls, on battery or on h3. None of these figures decides a gate.

| Row | Gate | Best evidence so far | Reading |
| --- | --- | --- | --- |
| Data textures and colour maps | Win on CPU against Canvas2D, PixiJS and the 0.6.0 RGBA path | h3 WebGPU: nine clean groups won at both sizes. M5 diagnostic: 0.119 ms against 1.135, 0.896 and 0.389 ms. [Data](../../bench/results/070-2d-data.md) | Likely pass |
| Chunked surfaces | Win on CPU against a full upload and against dirty Canvas2D | h3 diagnostic: 0.524 / 0.561 / 0.431 ms on WebGPU and 0.413 / 0.431 / 0.269 ms on WebGL 2 (chunked / full / Canvas2D). The order varied between groups. [Surfaces](../../bench/results/070-m9-surfaces.md) | At risk against Canvas2D |
| Blend modes and emission | No regression | Not measured in pairs | Open |
| Shape batches | Win on CPU against Canvas2D, PixiJS and the retained pool, with zero allocations | Flow field on h3: 1.4–2.3 ms against 16.5, 100 and 245 ms. 2,000 debug segments: tied with Canvas2D on h3 WebGPU, lost on h3 WebGL 2, won in the M5 diagnostic. [Shapes](../../bench/results/070-m3-shapes.md) | Flow likely; debug segments at risk |
| 2D bloom | Win on GPU time, with added target bytes no higher | h3: fewer bytes in all four cases and faster in three. At 448 × 252 on WebGPU, PixiJS was 0.48 µs faster, inside the control spread. [Bloom](../../bench/results/070-m7-bloom.md) | One cell tied |
| Render targets and capture | Win on frame CPU against PixiJS render textures, and on capture time against each alternative | M5 diagnostic on WebGPU: 0.192 against 0.329 ms; capture 1.65 against 9.65 and 5.60 ms. Capture on WebGL 2 was slower than raw Canvas2D. [Targets](../../bench/results/070-2d-targets.md) | WebGPU likely; WebGL 2 capture at risk |
| Sprite hooks | Win on GPU time against PixiJS and on CPU time against Canvas2D | h3 WebGPU: GPU time tied, CPU time 0.619 against 0.428 ms. M5 diagnostic on WebGL 2: lost on GPU time to direct PixiJS. [Hooks](../../bench/results/070-m6-sprite-hooks.md) | At risk |
| Stepper, cameras, anchors | No regression, with zero allocations | The stepper tied in nine pairs, but against a 44.41% A/A margin. [Stepper](../../bench/results/070-m2-stepper.md) | Likely pass; the margin is too wide to resolve much |
| Safe-area framing | No regression, with no added pass, draw or allocation | The strict run accepted no launches | Open |
| Volumetric media | Win on GPU time against a matched slice stack | Lost on both machines. M5 at 1080p: 5.1–7.0 against 3.1 ms. Corridor smoke: 4.9–6.7 against 2.7 ms. [Diagnostics](../../bench/results/070-volume-diagnostics.md) After `067ea7c0` to `a94d4f3d` (no main-pass split when nothing draws over the volume, steps that follow the texels crossed, one depth sample in the WebGPU march and composite), an M5 diagnostic on battery at medium measured the cloud at 3.473 against 3.146 ms and the smoke at 3.015 against 2.687 ms, with the image error almost unchanged (cloud RMSE 0.515 → 0.548). At 20 steps the cloud would win and the smoke would still lose. | Fails; held with the four volume extensions |
| Shadows in volumes | Win against three.js Godrays | Godrays can't match the bounded-density scene: its RMSE was 18.85, against 1.13 for Zorza | No valid comparator; held for quality |
| Local lights in volumes | Clustered wins at 16 and 64 lights, with no regression at 4 | M5 diagnostic: 5.0–5.7 against 6.7 ms at 16 lights, and 5.3–5.8 against 12.1 ms at 64 | Likely pass, if the base row ships |
| Volumes and glass | The combined frame costs no more than the two halves | Passes in the diagnostic. Quality is on hold for refracted depth and thin geometry. | Held |
| Volumes in packs | Win on time to first frame, with bytes no higher | Bytes 24.9% lower. Time 45.7–54.6 against 45.5 ms. | Time at risk |
| Diffuse GI (outside the milestones) | Correctness and matched-quality cost on M5 | 13 of 13 checks passed on both backends. The first frame after a change took 8.5–8.8 ms against 3.5–3.9 ms for DDGI (h3), almost all of it the synchronous CPU probe solve. [GI](../../bench/gi/README.md) | Fails on first-frame cost today |
| Milestone 1: 3D against three.js, Babylon.js and PlayCanvas | A clean report on M5 | Only h3 screens. No M5 repetition has completed. | Open |

## Defects found in the takeover review

Five independent reviews read the 0.7.0 source against the plan's contract. The table lists the defects that were confirmed by reading the full path or by a script.

| Area | Defect | Status |
| --- | --- | --- |
| Scene edits | A sliced WebGPU edit frees a chunk's merged ranges and lets frames run before publish. The allocator can then reuse those ranges, so frames draw chunks whose bytes were overwritten (`edit-statics.ts`, regression from slicing). | Fixed in `62e1e2e5`: freed ranges are held until the edit publishes. Peak memory during an edit rises by the held ranges. `a72ae984` times slices from the end of the prepare's loading. |
| TAA | Hooked movers read the material count through the f32 view of a u32 word, so the material stride is 0 on both backends. | Fixed in `1af91dc7` |
| TAA | WebGL 2 links mover programs inside a frame, without counting them as late compiles, and builds an array every frame. | Fixed in `23e47ec2`: programs link between frames, and a link that still happens in a frame counts as a late compile |
| Camera | The safe area is validated on every update, so a fractional-DPR rounding or a zero-width area throws out of `engine.frame`. Orbit zoom-to-cursor ignores the lens shift. | Fixed in `b19cfef5` (an area is clamped into the view, and a degenerate one becomes one pixel at its near edge) and `1471f7c8` |
| Volumes | On tiers without depth of field, a `volumeFade` scene binds unreadable depth while no volume is in view (WebGPU validation errors). Camera views read the creating renderer's TAA flag. The depth-aware upsample returns zero when every tap is rejected. | Fixed in `e3975cac`, `445d1f56` and `aee39bd9`, with a GPU check in `7f2f94c6`. `fc12483d` also counts the WebGL 2 transport shader edits. |
| Volumes | With camera views, the per-scene pass state rebuilt targets and bind groups every frame, and a view's draw dropped the canvas's volume history. | Fixed in `55d9fa63`: each target set keeps its own slot |
| Volumes | Uniform layouts are hand-written in WGSL and GLSL and filled from literal offsets. | Open; after the release |
| 2D | Colour-map, hook and render-target variants compile synchronously on first use without counting as late compiles, and WebGL 2 always reports 0. Animating a hook parameter or colour-map range creates GPU objects on every change. HDR bloom brightens all content, while SDR blooms emission only. | Fixed in `78f8a204`, `d500d975`, `8e7510b9` and `25fd7ef2`. Variants compile at engine or scene creation from declarations, and HDR bloom takes only light above display white. |
| 2D | Each backend loads the other backend's shader text. | Fixed in `59a10833` |
| GI | A probe lying on a zero-thickness face sees through it. The bounce is at least 4% too bright compared with the engine's diffuse term. The update path allocates about 42 bytes per ray. | Fixed in `67d4870f`, `25c8f35d`, and `cc1df335` to `5c7a6c25`. The documented update frame allocates nothing, and cached primary hits are reused after light and mesh moves. |
| Contract | The `performance.now()` allocation exception that ARCHITECTURE §1 tracks for 0.7.0 is unchanged and has no plan row. | Open |

## Changes the release notes must state

These fixes change public API, output or error codes since `1cdbbf09`. [Error table](../reference/errors.md) lists the new codes.

- **2D declarations.** `createEngine2D(canvas, { renderTargets: true })` is required before `createRenderTarget` and `capture`. `createScene({ colorMaps: [...] })` declares the data formats a scene colour-maps. `scene.ready` resolves when the scene's declared variants have compiled; a scene that declares nothing new is ready at once, so 0.6.0 games are unaffected. `scene.setSpriteColorMapRange` and `scene.setSpriteHookParam` animate in place without creating GPU objects. Drawing a scene before it is ready fails with `ZEK65WU`. On WebGL 2, a sprite hook may no longer name a texture or declaration `bloomEmission`.
- **2D bloom on HDR targets** now takes only light above display white, through a soft knee, as SDR already did for emission. Scenes that bloomed ordinary content get less bloom. The bloom gate's workload moved its emission from 1.2 to 4, so its row is measured again.
- **Camera safe area.** An area outside the view is clamped into it instead of throwing from `engine.frame`; a degenerate area becomes one pixel at its near edge. Error code `ZE2XF4X` is replaced by `ZEWBRN6`.
- **Late compiles on WebGL 2.** 2D variants and TAA mover programs that link inside a frame now count in `stats.lateCompiles`. They used to report 0.
- **Diffuse GI output.** Bounce light uses the engine's dielectric diffuse weight, so it is 0.945–0.960 of its old value; the room reference hash moved from `40ab590b47be` to `74f4b2068845`. `IrradianceGridUpdate` gained `probeCount`. The producer now accepts up to 4,096 probes, the scene grid's limit, instead of 2,048. The DDGI tolerances in `bench/gi` were set against the old Lambert bounce and need a new reading.

## Scope

- **Diffuse GI** shipped as a public `zorzajs/gi` entry outside the 13 milestones. Its guide and API page label it experimental in 0.7.0 (`332241ce`), pending the owner's confirmation.
- **Volumes** ship only if the base pass beats the matched slice stack. It doesn't, so by the plan's rule volumes and their four extensions are held. The code stays, since scenes without volumes keep their passes and images, and the reference marks the API as not qualified in 0.7.0 (`b5a516b6`), pending the owner's confirmation. The base row runs once on the M5 for the record; the extensions spend no quiet hours. The bench media are emission-only, so the sun-transmittance and detail levers can't move this row. The next targets are the composite's depth-aware upsample (about 0.7 ms), the march's fixed cost (about 0.6 ms) and the readable depth store (about 0.2 ms). Empty-space skipping was already measured, and it isn't the lever for this cloud. [Brick skip](../../bench/results/070-m11-brick-skip/README.md)
- **Design-only deliverables:** [Prism](plan-0.7.0-cluster-lod.md), [volumetric simulation](plan-0.7.0-fluids.md) and [geospatial scenes](plan-0.7.0-geospatial.md). Tracks G and P have not started.
- **Not in the 0.7.0 plan:** several items deferred from 0.6.0. They are shadow-side culling for single-sided materials, trimming the instance fetch, the direct-to-canvas regression on Apple, and the character controller skipping mesh colliders.

## Housekeeping after the release

- Since `v0.6.0`, `bench/results` gained 468 tracked files (7.0 MiB and 131,000 lines). The index links 17 of its 33 top-level 0.7.0 reports. Superseded sets sit next to their replacements. Keep the linked reports and move raw captures out of the tree. Three tests read committed result files and need fixtures of their own first.
- The A/A margin protocol exists in eight copies, launching and parsing pages in eight, and checkpoint and resume in five. One paired-lane runner would replace them.
- `examples/` now mixes two user-facing examples with about eleven test fixtures.
- Docs and results cite 60 commits that aren't in `dev`'s history; most of them live on `origin/codex/0.7.0-gi-validation`. Cite only revisions that `dev` contains.
