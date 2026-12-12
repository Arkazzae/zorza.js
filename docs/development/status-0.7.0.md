# 0.7.0 release status

Updated 12 December 2026. Release work continues on branch `release/0.7.0`, which starts at `1cdbbf09` (equal to `dev` and `origin/dev` at that point). The package version is `0.7.0`. `0d875ff3` is the last verified integration point: later commits change no file under `src` or `shaders` and not `package.json`. No release-machine row has been collected on it, so changing the engine there costs no evidence. The second review below found work that should land before the measurement window. The Apple M5 on AC power decides every performance gate; h3 results are supplementary. [Release plan](plan-0.7.0.md) · [Performance gates](plan-0.7.0.md#performance-gates)

Later on 12 December four audits and three independent reviews of the fix commits ran against this branch. Their findings, ranked and with the state of each fix, are in the [audit page](audit-0.7.0.md); that page, not this one, is the list of open defects. The aim the owner stated the same day, to beat every alternative on speed and resources down to the weakest machines, has its own [programme](plan-low-end.md), which starts after the tag.

## Verified at `0d875ff3`

All on the M5 with Chrome 158.

- Both TypeScript projects and the architecture check pass, with 0 violations and 11 recorded exceptions. `npm test` passed 2,103 of 2,104 tests; the skipped test needs `ZORZA_TEST_PACK`. The error table is current.
- The installed package passes all 22 checks. A page importing `createEngine` downloads 116,126 B with brotli at start on WebGPU and 97,664 B on WebGL 2 (Vite 8.4.0), against the ceilings of 116,745 and 98,664 B recorded at `v0.6.0`. `tools/start-ceiling.json` holds the new figures.
- `tools/gpu-pass.ts` passed 77 of 77 runs over every page in the [GPU testing table](gpu-testing.md#example-test-pages-examples), which now lists the 0.7.0 check pages. `2d-opaque-fallback` runs only under [its own procedure](../../bench/results/070-2d-opaque-fallback.md) and was not repeated; its WebGL 2 SDR path passed `2d-bloom-check` with `sdr`.
- Parameter variants passed on both backends: `volume-check` at each tier, with TAA, `thin`, `shadow`, `locals`, `fade`, `glass`, `churn` and `allocations`, and with `sdr` on WebGL 2; `weather-map` with `exercise=1` in both projections and with `allocations=1`; `2d-worlds` with `fixture=1` and `exercise=1` in both worlds.
- Twelve viewer frames without volumes (`glass`, `particles`, `compat`, `materials`, `post`, `fog`; both backends) were byte-identical to `b8b46c91`, the tree before the volume performance commits.
- The installed diffuse GI room passed 13 of 13 checks on WebGPU, WebGL 2 and WebGL 2 without float colour targets.
- No release-machine timing row has passed yet.

## Second review, 12 December: what is not ready

Each finding names its evidence. "Measured" means on this tree on 12 December. "Diagnostic" means an earlier agent's run on h3 or the M5 without validated controls: a reading, never a gate verdict.

### Gates

- **No gate has a verdict.** No M5 row has been collected. None of the 41 ship-set rows has run through the queue on this tree.
- **Several ship-set rows lose on today's evidence** (diagnostic):
  - Chunked surfaces: both transport variants were slower than dirty Canvas2D in both h3 groups, and on WebGL 2 a full upload beat the chunked one in both groups. [Transport trial](../../bench/results/070-m9-surfaces/transport-trial.md)
  - Capture and the minimap in the packaged Demo pilot, the feature's first intended user: painting got 0.30 ms faster, but the minimap refresh took 0.930 ms longer on WebGPU and 0.865 ms on WebGL 2, and PNG export 2.5 and 6.8 ms longer. [Demo adoption](../../bench/results/070-demo-adoption.md)
  - Sprite hooks on CPU time against Canvas2D (0.619 against 0.428 ms, h3 WebGPU), and 2,000 debug segments on WebGL 2.
  - Bloom is unresolved, and the 11 December fix changed its fixture (emission 1.2 → 4, an HDR threshold), so every earlier bloom figure describes a different effect.
- **Volumes can't pass on both backends in this release.** WebGPU is at 3.47 against 3.15 ms. WebGL 2 measured about 6.3 ms after the first optimisation against 3.3 ms for ten slices (diagnostic), and two of the four optimisations are WebGPU-only.
- **A finished queue isn't a set of verdicts.** The queue marks all 28 feature rows `review`. `test/tools/verdict-070.ts` (`70e04d24`) now applies the amended rules to a queue's reports, and with `--keep-going` a row that crashes or fails a check is recorded as errored and passed over (`73a297ff`). The runners themselves still decide by the old rules; see the audit page, item M1. [Audit](../../bench/qualification-070-audit.md)
- **Zero allocations for the stepper and cameras isn't shown.** Heap samples land in `clampCamera` and the `fraction` getter, which fits number boxing, but the probe can't tell. [Allocation profiles](../../bench/results/070-m2-m8-allocations.md)
- **Milestone 1's 3D comparison** (63 rows, about 11,900 launches) has not run.

### Size

The earlier statement that the start is below 0.6.0 holds for 3D only. For a 2D page that uses no new feature, the start doubled, and no ceiling guards it (measured: the same Vite 8.4.0 build of the published 0.6.0 and of this tree, entry plus the backend's chunks).

| 2D start | 0.6.0 minified | 0.7.0 minified | 0.6.0 brotli | 0.7.0 brotli |
| --- | ---: | ---: | ---: | ---: |
| WebGL 2 | 28,205 B | 62,863 B | 10,286 B | 21,329 B |
| WebGPU | 35,886 B | 68,897 B | 13,450 B | 24,050 B |

Only bloom, sprite hooks and the backend load lazily. Colour maps, data formats, shapes, chunked surfaces, render targets and capture are in every start.

### Confidence in the code

- The 11 December fixes added 1,937 lines under `src` and `shaders` in 56 files, written by agents in one day. Each had one supervising read of its diff. Nobody has reviewed them independently.
- Two volume performance commits (`c0397231`, `a94d4f3d`) exist on WebGPU only, so the two backends now sample depth differently in the march and the composite.
- Still open from the first review: hand-written volume uniform layouts, and the `performance.now()` allocation exception.
- The GI warm-up that primes the hit cache depends on how V8 optimises it.

### Release checks not repeated on this tree

- **Linux.** CI runs only for pushes and pull requests to `main` and `dev`, so none of these commits has run there, and h3 is unreachable.
- **Safari, Firefox and the opaque-origin embed.** Their evidence is from earlier revisions, and the 2D creation path changed since (declarations, `scene.ready`).
- **Parity with 0.6.0** on stock scenes, and the three examples from the installed tarball: earlier revisions only.

### Documentation and API

- The [API digest](../reference/api-digest.md) has none of the 0.7.0 names. The 2D guide changed by 39 lines for eight features, and safe areas, render targets, capture and chunked surfaces have reference text only. `examples/2d-worlds` has no README, which the plan asks for.
- The package gained eight runtime exports and lost none (measured against the published 0.6.0): `Stepper`, `frameBounds`, `createAnchors`, `addWorldAnchor`, `removeAnchor`, `setAnchorPosition`, `projectAnchors2D` and `createDiffuseGi`. The new 2D options and scene methods have had no naming review, and a label can't change core 2D names later.
- A release notes draft exists on the local branch `worktree-agent-ae6ba15887a4bb859`, outside this branch's history. It is unreviewed, and its sizes and feature list will change.

### Left unfinished by the previous coordination

All of its engine code is on this branch, except the glass prepass prototype (on the local branch `codex/glass-prepass-review`, outside this branch's history), which has a WebGL 2 lifecycle fault and stays on hold. What it left is evidence and decisions:

- The bloom timing run on h3 stopped after three of nine groups.
- The two GI allocation patches were adopted here and verified in Node. Their comparison in Chrome on both backends never ran. A first-frame prototype saved about 0.1 ms and was kept as evidence only.
- The Demo adoption decision waits for paired M5 costs.
- The external game pilot the owner ordered out of the repository is gone from the remote, which has only `main` and `dev`, and since 12 December from every local branch and worktree: no ref reaches a commit that touches it. Its objects stay in the local object store until git next prunes unreachable objects.
- Five stopped M5 queues, all at 0 of 125 rows, and hand-over notes outside the repository under `~/.codex/visualizations/2026/12/11/`.

## Proposed path to the release

A proposal for the owner. The earlier path ran the ship set on the frozen tree; this one fixes what the review found first, because a 13-hour run on a tree that will change buys only a list of holds.

1. **Probe on AC power.** One non-strict group for each ship-set row, about 250 launches. It shows which fixtures still run through the queue and gives a reading for every at-risk row.
2. **Unfreeze and work in parallel.**
   - Load 2D features by declaration, and add a 2D start to `tools/start-ceiling.json`. The target is the 0.6.0 figure for a page that declares nothing new. A held feature then costs nothing to a game that doesn't declare it.
   - A timeboxed performance pass on the rows the probe shows losing materially: the chunked upload path, capture and minimap readback, sprite-hook CPU time, debug segments on WebGL 2. A row that still loses materially is held.
   - An independent review of the 11 December fix delta, with confirmed defects fixed.
   - Tooling outside the measured trees: a script that applies each plan rule to the queue's reports, checked against the existing h3 reports; an exact allocation probe for the stepper and cameras; and `--keep-going` passing over a row that errors, with the error recorded.
3. **Verify and freeze again.** Suite, package with both ceilings, the GPU pass and variants, the GI room, then Safari, Firefox and the opaque embed.
4. **Linux.** Push the branch and open the pull request to `main`, with the owner's approval, so CI runs before the measurement window.
5. **The owner's unattended M5 window.** The ship set, then the six base volume rows and the GI rows for the record.
6. **Verdicts and documentation.** Apply the rules with the script and record each hold. Update the digest, the guides, the `2d-worlds` README and the release notes with the measured results.
7. **Merge, tag and publish**, each with the owner's approval. Milestone 1's 3D comparison follows the release unless the owner wants it in.

The quiet-machine limit was 0.5 foreign CPU cores, which WindowServer and an open IDE alone exceed at about 0.6; it is now 1.0. Timing still needs AC power and a machine nobody is working on, best with the display asleep. `bench/qualify-unattended.sh` runs the queue that way.

Decided by the owner on 12 December and written into the [plan's amended rules](plan-0.7.0.md#rules-as-amended-on-12-december-2026): quality before date; ties inside the noise pass and only a material loss holds a feature; a held feature keeps its code and gets a label; the quiet-machine limit is 1.0 core; the ship set decides the release and the 3D comparison follows it; raw results leave the tree.

On 12 December the owner approved the local clean-up, and it was done: 162 of 171 worktrees and 111 of 121 local branches were removed after their uncommitted changes, measurement runs and branch tips were saved outside the repository. Still the owner's to approve: pushing `release/0.7.0` with its pull request, the tag and the publish.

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

- Done on 12 December (`a3f959da` to `b38fc17b`): raw result files left the tree, 619 files down to 83, with every report kept and the raw files reachable in history at `12ae0d53`. The two tests that read committed results have fixtures of their own. The index lists every report.
- The A/A margin protocol exists in eight copies, launching and parsing pages in eight, and checkpoint and resume in five. One paired-lane runner would replace them.
- `examples/` now mixes two user-facing examples with about eleven test fixtures.
- Done on 12 December (`b8d64a82`): 41 cited revisions that were not in this branch's history now name the equal change under its hash here, and the rest say that the revision is no longer in history.
