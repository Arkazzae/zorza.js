# Zorza.js 0.9.0 progress

This ledger lists every item of the [3D roadmap](plan-0.9.0-3d.md), the [rendering plan](plan-0.9.0.md) and the [performance tooling plan](plan-0.9.0-performance.md), with its state. The whole roadmap from 0.8.3 to 0.9.0 is in scope, by the decision of 21 December 2026.

The [verification record](release-record-0.9.0.md) covers 255 items. All 392 GPU cases passed across Linux and macOS. See the [limits under load](release-record-0.9.0.md#first-visible-frame-under-load) and [outstanding device checks](#cannot-be-checked-on-this-host).

States `absent` and `partial` without a branch come from reading the code at `4f869905`. A `done` row was merged later, with its tests and the source and package checks run on `dev`.

## How to read it

| State | Meaning |
| --- | --- |
| absent | No code does the job yet, though building blocks may exist |
| partial | A part of the item works or exists |
| in review | A branch holds the item and waits for the coordinator |
| done | The item is on `dev`, with a test or a record |
| deferred | Outside this cycle |

A items must pass. B and B+ items pass, or get a recorded deferral that names the failed check. C items end with evidence and a decision. "Independent" marks a rendering milestone that may miss 0.9.0, "trial" an optimisation trial, "none" a deferred proposal and "addition" a need found while [two games](#additions-from-two-games) were built.

Acceptance paragraphs are not rows: they are the proof a row needs. An item that two plans share has one row. The five [PlayCanvas additions](plan-0.9.0-3d.md#playcanvas-priorities) sit in the 0.8.3 to 0.8.5 tables. The roadmap's "First implementation changes" are rows 82-1 to 82-3.

The 0.8.2 rows are `done` on [its release record](status-0.8.2.md) and on the tests named. Timings that serve as evidence are taken on a quiet machine after the builds finish; a builder's own timings are preliminary.

## 0.8.2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 82-1 Two-scene fixture and loss report | A | done | [Authored fixture](../../test/pack/authored-fixture.ts) and [its tests](../../test/pack/authored.test.ts). |
| 82-2 Scenes, node IDs, cameras, lights, extras | A | done | [Authored view tests](../../test/asset/authored-view.test.ts); opt-in through `authored: true`. |
| 82-3 Optional scene metadata in the pack | A | done | Validated in [the TOC check](../../src/asset/pack-toc-check.ts); [legacy packs](../../test/asset/legacy-pack.test.ts) still open. |
| 82-4 `KHR_node_visibility` | A | done | [Visibility tests](../../test/asset/authored-visibility.test.ts). |
| 82-5 Variant mappings on import | B | done | [Variant import tests](../../test/pack/material-variants.test.ts); selection is row 84-3. |
| 82-6 JSON glTF with external resources | B | done | [`glbFromGltf`](../../src/pack/gltf.ts) with [tests](../../test/pack/gltf.test.ts). |
| 82-7 Measure imported instances | B+ | done | Recorded in [the 0.8.2 checks](status-0.8.2.md#imported-instances). |

## 0.8.3

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 83-1 Groups | A | done | [Group tests](../../test/scene/groups.test.ts): order, names, IDs, cycles, detach, removal, lamps and cameras; 1,000 moving nodes allocate nothing. |
| 83-2 Pick rigid parts and `addMany` instances | A | done | [Rigid parts and `addMany`](../../test/scene/pick-parts.test.ts) are picked, in the [engine](../../test/scene/mesh-picking-engine.test.ts) too. |
| 83-3 Source index of an imported copy | A | done | Copy 62 of 125 answers index 62, as packed, reordered and in a reused slot, in [the part tests](../../test/scene/pick-parts.test.ts). |
| 83-4 Shared geometry on GLB import | B+ | done | [One mesh for every copy](../../test/scene/shared-geometry.test.ts), and [a GPU page](../../examples/shared-geometry-check/main.ts). |
| 83-5 Tag queries | B | done | Any and all queries through changes, removal, region unload and slot reuse, in [the group tests](../../test/scene/groups.test.ts). |
| 83-6 Prefabs | B | done | [Prefab copies](../../test/scene/prefabs.test.ts) with ids, links and removal of their own. |
| 83-7 Sorted hits and deforming meshes | B | done | [Sorted hits and posed picking](../../test/scene/pick-sorted-posed.test.ts). |

## 0.8.4

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 84-1 Live PBR edits | A | done | [Live edits](../../test/render/material-live.test.ts) and [a GPU page](../../examples/material-edit-check/main.ts). |
| 84-2 Separate AO map | A | done | [A map with its own UVs or image stays separate](../../test/pack/separate-occlusion.test.ts) ([material-states](../../src/render/material-states.ts)); the packer still merges compatible PNGs ([orm](../../src/pack/orm.ts)). [`material-states-check`](../../examples/material-states-check/main.ts) passes 11 of 11 on both backends. |
| 84-3 Select and reset material variants | B | done | `zorzajs/variants` with [tests on both backends](../../test/scene/variants.test.ts) and [a page](../../examples/variants-check/main.ts); choosing compiles nothing. |
| 84-4 Typed property tracks | B | done | [Property track tests](../../test/pack/property-tracks.test.ts) and [teardown](../../test/render/property-teardown.test.ts); [the page](../../examples/asset-tracks-check/main.ts) reads both backends back. |
| 84-5 Directional 2D blending | B | done | `blend2d` nodes with [tests](../../test/anim/blend2d.test.ts). |
| 84-6 Bump import | B | done | Packed, drawn and exported as `MaterialDesc.bump` (experimental, draft extension), with [a GPU page](../../examples/bump-check/main.ts) against exact normals on both backends. |
| 84-7 AVIF import | B | done | [AVIF tests](../../test/pack/avif.test.ts); [the page](../../examples/asset-tracks-check/main.ts) matches colour and alpha with the same texels. Safari and phones are untested. |
| 84-8 Material render states | B | done | Depth bias, tests and writes, blending, [coverage](../guides/materials.md#softer-cut-edges), [alpha hash](../../test/render/alpha-hash.test.ts) and edges as lines are in. [Clip planes](experiments/material-clip-planes.md) and [stencil](experiments/stencil.md) are decided against. |

## 0.8.5

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 85-1 Rectangle selection and gizmo | A | done | [Gizmo](../../test/scene/gizmo.test.ts) and [rectangle](../../test/scene/selection-rect.test.ts) tests; [the page](../../examples/gizmo-check/main.ts) passes on both backends. |
| 85-2 Grid, axes, bounds, frustum and cone guides | A | done | [Guide tests](../../test/scene/guides.test.ts): never picked, freed on removal; [the page](../../examples/guides-check/main.ts) passes on both backends. |
| 85-3 2D menu controls | B | done | [Menu guide](../guides/menus.md) and [check page](../../examples/menu-check/main.ts). |
| 85-4 Automatic 2D layout | B | done | Rows and columns in [`zorzajs/ui`](../reference/api/ui.md), checked on [the menu page](../../examples/menu-check/main.ts). |
| 85-5 UI localisation | B | done | [Catalogues, plurals and live locale change](../../test/ui/locale.test.ts) in [`zorzajs/ui`](../reference/api/ui.md). See the [page](../../examples/menu-check/main.ts). |
| 85-6 Skeleton, normal and edge helpers | B | done | Joints, normals and edges in [the guide tests](../../test/scene/guides.test.ts); an update allocates nothing. |
| 85-7 Flight, map and arcball controls | B | done | [Control tests](../../test/scene/controls.test.ts). |
| 85-8 Projected decals | B | done | [Geometry tool tests](../../test/asset/geometry-tools.test.ts). |
| 85-9 Rounded boxes | B | done | [Geometry tool tests](../../test/asset/geometry-tools.test.ts). |

## 0.8.6

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 86-1 Ordered pass chain | A | done | [Chain tests](../../test/render/screen-chain.test.ts) and [release tests](../../test/render/screen-chain-teardown.test.ts); [the page](../../examples/pass-chain-check/main.ts) passes on both backends. |
| 86-2 Water with contact lighting | A | done | [The chain page](../../examples/pass-chain-check/main.ts) shows water and contact lighting together, on both backends; the outline is row 86-3. |
| 86-3 Selection mask and outline | A | done | In [`zorzajs/editing`](../../src/scene/outline.ts); [its page](../../examples/outline-check/main.ts) passes 40 of 40 on both backends, camera cut, resize, water, portals and split screen among them. |
| 86-4 Video uploads | B | done | [`zorzajs/video`](../../src/video/index.ts); [its page](../../examples/video-texture-check/main.ts) covers pause, seek, end, scaling and mips, 12 of 12 on both backends. A video from another origin is tested with fakes only. |
| 86-5 Typed 3D and array textures | B | done | `texelTexture` of [`zorzajs/texels`](../../src/texels/index.ts) for hooks and screen passes, with [tests](../../test/render/typed-textures.test.ts) and [a GPU page](../../examples/typed-texture-check/main.ts) on both backends. |
| 86-6 Asynchronous target readback | B | done | [`zorzajs/readback`](../../src/readback/index.ts) reads the canvas, a view target or, on WebGPU, the depth without waiting; [its page](../../examples/readback-check/main.ts) passes 9 of 9 on both backends. |

## 0.8.7

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 87-1 Screen-space reflections | A | done | [`screenReflections`](../../src/screen-effects/index.ts) on WebGPU keeps the environment on a miss. [Checks](../../examples/screen-effects-check/main.ts) pass and [costs](measurement-tracks.md#screen-effects-at-1080p) include both effects together. WebGL 2 refuses it by name. |
| 87-2 Water reflections selectable on their own | A | done | [The chain page](../../examples/pass-chain-check/main.ts) turns water reflections off alone; [the water page](../../examples/water-check/main.ts) passes on both backends. |
| 87-3 GTAO with a world radius | A | done | [`ambientOcclusion`](../../src/screen-effects/index.ts) affects ambient light only, with a radius in world units. [Checks](../../examples/screen-effects-check/main.ts) pass. [GPU time and target memory](measurement-tracks.md#screen-effects-at-1080p) cover both resolutions on WebGPU. |
| 87-4 FXAA | A | done | [The antialias page](../../examples/antialias-check/main.ts): nearer the reference, equal to its CPU twin, on both backends. |
| 87-5 SSAO evaluation | B | done | [Compared against traced rays](experiments/screen-space.md): contact lighting is the cheap case with about a tenth of the time, GTAO the exact one. No third effect. |
| 87-6 SMAA | B | done | [The antialias page](../../examples/antialias-check/main.ts): nearer the reference than FXAA, equal to its CPU twin, on both backends. |
| 87-7 Motion blur | B | done | [The antialias page](../../examples/antialias-check/main.ts): blurs by the motion only, a resting camera changes nothing. |
| 87-8 SSGI test | B | done | [Tested beside diffuse GI](experiments/screen-space.md): the panel's bounce counts twice, 0.61 where 0.29 is exact. Not adopted. |
| 87-9 Texture background | B | done | `zorzajs/background` with [tests](../../test/render/background.test.ts) and [a page](../../examples/background-check/main.ts) on both backends. |
| 87-10 Six-face camera | B | done | `zorzajs/capture` with [tests](../../test/render/cube-capture.test.ts) and [a page](../../examples/cube-capture-check/main.ts): the mirror leaves itself out. |
| 87-11 Stereo camera pair | B | done | [The stereo page](../../examples/stereo-check/main.ts) measures disparity and separate histories; each eye still builds its own light lists. |

## 0.8.8

The seven extensions from the Three.js comparison are sheen, anisotropy, iridescence, diffuse roughness, bump, AVIF and the animation pointer. The two from the Babylon.js comparison are node visibility and material variants. Rows 88-1 to 88-4, 84-4, 84-6, 84-7, 82-4 and 84-3 record them.

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 88-1 `KHR_materials_sheen` | A | done | Pack, reader, descriptor and both renderers, with its two maps; loads with the first scene that uses it. [lobes-check](../../examples/lobes-check/main.ts). |
| 88-2 `KHR_materials_anisotropy` | A | done | Strength, rotation and map; anisotropic GGX for lights, one bent lookup for the environment. [lobes-check](../../examples/lobes-check/main.ts). |
| 88-3 `KHR_materials_iridescence` | A | done | Thin film with both maps; its Fresnel is taken once per fragment at the view angle. [lobes-check](../../examples/lobes-check/main.ts). |
| 88-4 `KHR_materials_diffuse_roughness` | A | done | A Khronos draft: energy-preserving Oren-Nayar with its map, on both backends. [lobes-check](../../examples/lobes-check/main.ts). |
| 88-5 Rectangular area lights | B | done | `areaLight` of [`zorzajs/lights`](../../src/lights/index.ts), against [numerical integration](../../test/lights/area.test.ts) and on [its page](../../examples/lights-check/main.ts), 36 of 36 on both backends. It casts no shadows. |
| 88-6 IES spot profiles | B | done | `iesLight` and [`parseIes`](../../src/lights/ies-parse.ts), with [tests](../../test/lights/ies.test.ts) on hand-made profiles and [the lights page](../../examples/lights-check/ies.ts) on both backends. |
| 88-7 Projected textures | B | done | `projectorLight` with [its page](../../examples/lights-check/projector.ts) on both backends; no binding or sampler is added, and it casts one spot shadow. |
| 88-8 WebGPU compute pass over declared buffers | B | done | `zorzajs/compute`: [plan and limits](../../test/render/compute.test.ts), and [4,096 particles against a CPU version](../../examples/compute-check/main.ts) within 5e-5 after 600 steps. |

## 0.8.9

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 89-1 Versioned JSON scene snapshot | A | done | [Round trips on both backends](../../test/snapshot/snapshot.test.ts), [subtrees](../../test/snapshot/subtree.test.ts), [refused input](../../test/snapshot/check.test.ts) and [a GPU page](../../examples/snapshot-check/main.ts). |
| 89-2 Static glTF and GLB export | A | done | [Export](../../test/exchange/gltf-export.test.ts) and [reimport](../../test/exchange/gltf-reimport.test.ts) tests. |
| 89-3 Variant choice in snapshots | B | done | [Two doors with different finishes](../../test/snapshot/variants.test.ts) come back, and one is reset alone. |
| 89-4 Tags in snapshots | B | done | [A room added twice](../../test/snapshot/subtree.test.ts) gives distinct matches, and removing one copy removes only its results. |
| 89-5 OBJ, PLY and STL modules | B | done | [OBJ](../../test/exchange/obj.test.ts) and [PLY and STL](../../test/exchange/ply-stl.test.ts) tests. |
| 89-6 OpenEXR input | B | done | [Reader tests](../../test/asset/exr.test.ts) and [an environment page](../../examples/exr-environment-check/main.ts). |
| 89-7 SVG paths and TTF glyphs to extrusion | B | done | [SVG](../../test/asset/svg.test.ts) and [font](../../test/asset/font.test.ts) tests, and [a 3D text page](../../examples/text-3d-check/main.ts). |

## 0.9.0 integration

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 90-1 Combined door test, on both backends | A | done | [The page](../../examples/door-check/main.ts) saves and restores the level with the door on both backends: 21 checks on WebGPU, 18 on WebGL 2, 16 with the optional features left out. |
| 90-2 Two-room game example | B | done | [The page](../../examples/two-rooms-check/main.ts) plays two rooms made from prefabs through a menu, a save and a reload: 12 checks on each backend. |
| 90-3 PlayCanvas checks together | B+ and B | done | [The page](../../examples/additions-check/main.ts) checks tags, animation blending, menus and languages in one scene: 12 checks on each backend. |
| 90-4 Release checks for each version | A | done | The [record tool](setup-and-testing.md#write-the-release-record) covers 255 features. All 392 [GPU cases](../../tools/gpu-pass-cases.ts) passed, including [native textures on Apple](measurement-tracks.md#texture-formats-and-temporal-reconstruction). |
| 90-5 Proposals to revisit: 3D panels, behaviour graphs, navmesh generation, crowds, retargeting, baked animation, OIT, OpenPBR, floating origin, 3D Tiles | none | deferred | [Listed for after 0.9.0](plan-0.9.0-3d.md#revisit-after-090). |

## M0 and M1

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| M0-1 Camera tracks, captures and a frozen control | A | done | [Measurement tracks](measurement-tracks.md) with [ID and depth captures](../../test/bench/tracks.test.ts) and a recorded control revision. |
| M1-1 Per-view coordinate record | A | done | [View record tests](../../test/render/view-record.test.ts), with the unjittered camera in [its own tests](../../test/render/view-unjitter.test.ts). |
| M1-2 Separate history validity flags | A | done | [History tests per view](../../test/render/temporal-views.test.ts): cut, resize, replacement and recycled views. |
| M1-3 Inspector counters | A | done | `culling.stats` counts records outside, hidden and kept, with the pyramid's size, in [`zorzajs/occlusion`](../reference/api/occlusion.md); [`freezeCulling` shows the hidden ones](../../test/devtools/inputs.test.ts). [The page](../../examples/occlusion-check/main.ts) adds them up. |
| M1-4 `min` depth rule for occlusion | A | done | [The pyramid](../../shaders/occlusion.wgsl.ts) keeps the farthest sample of each cell; a slit narrower than a pixel is on [the page](../../examples/occlusion-check/main.ts). |

## P0, P1 and P2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| P0-1 Bounded trace ring | A | done | [Trace tests](../../test/devtools/trace.test.ts) and [allocation test](../../test/devtools/alloc.test.ts). |
| P0-2 Tracks, marks and per-view GPU time | A | done | [The page](../../examples/view-timing-check/main.ts) checks one row per view with its GPU time on a card, both backends: 8 of 8. |
| P0-3 Percentiles, worst frame, missed budgets | A | done | [Trace tests](../../test/devtools/trace.test.ts). |
| P0-4 Pause, export and `zorzajs/devtools` | A | done | [`zorzajs/devtools`](../../test/devtools/overlay.test.ts) records, pauses and exports; [`profile`](../../test/tools/profile.test.ts) writes the same trace from a headless run. |
| P0-5 First profiler tests | A | done | [Trace tests](../../test/devtools/trace.test.ts) cover a full ring, late, stale and out-of-order samples. |
| P0-6 Paired A/B runner | A | done | [Paired runs](../../test/tools/ab-experiment.test.ts) and `bench --compare`. |
| P0-7 CI budgets and `perf --budget` | A | done | [Verdict tests](../../test/tools/ab-verdict.test.ts), [budget schema](../reference/performance-budget.schema.json) and `perf --budget`. |
| P1-1 Frame debugger | A | done | [Tests](../../test/devtools/frame-debugger.test.ts) and [a GPU page](../../examples/frame-debugger-check/main.ts). |
| P1-2 Memory inspector | A | done | Owners, peaks, snapshots and the export through `zorzajs/devtools`, with [tests](../../test/render/memory-inspector.test.ts). |
| P1-3 Diagnostic overlays | A | done | [Tests](../../test/devtools/diagnostics.test.ts) and [a GPU page](../../examples/diagnostic-views-check/main.ts); the occlusion and reactive views wait for rows V2 and U2. |
| P1-4 Analyze Scene | A | done | [Planted stalls, shadow refreshes, retained scenes and a clean control](../../test/devtools/advisor.test.ts), and [a GPU page](../../examples/analyze-scene-check/main.ts) with timers on and off. |
| P2-1 Frame capture and replay | independent | done | [Capture and replay tests](../../test/devtools/replay.test.ts). |
| P2-2 Shader inspector | independent | done | [Shader inspector tests](../../test/devtools/shaders.test.ts). |
| P2-3 Asset analyzer and `analyze` | independent | done | `analyze` with [command](../../test/tools/analyze.test.ts) and [estimate](../../test/pack/analyze.test.ts) tests. |
| P2-4 Regression dashboard | independent | done | [Dashboard tests](../../test/tools/dashboard.test.ts). |

## R1 and R2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| R1-1 WGSL traversal of the GI records | A | done | `zorzajs/gi/rays` with [host tests](../../test/gi/rays-host.test.ts). |
| R1-2 Matching hit rules | A | done | [The comparison page](../../examples/gpu-rays-check/main.ts) checks each rule against the TypeScript control. |
| R1-3 Million-ray comparison | A | done | [The comparison page](../../examples/gpu-rays-check/compare.ts) explains each difference; the method is in [GPU testing](gpu-testing.md). |
| R2-1 Progressive camera image | A | done | [The path page](../../examples/gi-path-check/main.ts) against closed forms and a CPU image; [the reference](../reference/api/gi-gpu.md) has raw and denoised errors. |
| R2-2 GPU lightmaps | A | done | [The bake page](../../examples/gi-bake-check/main.ts): equal to the CPU bake, largest seam step 0.42 of 255. |
| R2-3 Live GI probes in compute | A | done | [The probe page](../../examples/gi-probe-check/main.ts). Over 10 times one worker; 4.6 to 10.3 times a pool of four, preliminary. |
| R2-4 Cluster proxy evaluation | A | done | [Measured and decided](../../bench/cluster-lod/proxy/README.md): [no proxy](cluster-gi-0.8.0.md#gi), since its bias stays while the noise falls. |

## U1 and U2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| U1-0 Depth and motion inputs | A | done | [Dilated depth and motion](../../test/render/upscale-math.test.ts) and a disocclusion mask in [the upscaling shaders](../../shaders/upscale.wgsl.ts); movers keep their own previous depth. See the [page](../../examples/upscale-check/main.ts). |
| U1-J Jitter phase count | A | done | Phase count and coverage at every scale on [the page](../../examples/upscale-check/main.ts). |
| U1-B Material sampling bias | A | done | `mipBias`: log2(scale) − 1 below scale 1, 0 in every other frame ([tests](../../test/render/upscale.test.ts)). A variant first compiled later has none. |
| U1-1 Single-sample main camera and benchmark adapter | A | done | `createEngine({ msaa: 1 })` with `createUpscaler` of [`zorzajs/upscale`](../reference/api/upscale.md); the adapted control runs on [the page](../../examples/upscale-check/main.ts). |
| U1-2 Motion and jitter reuse | A | done | Motion maps between the two frames' rectangles and removes jitter once ([maths tests](../../test/render/upscale-math.test.ts)). |
| U1-3 Accumulation | A | done | Clipping, confidence, thin-feature locks and disocclusion in [the shaders](../../shaders/upscale.wgsl.ts); a post that left leaves no ghost on [the page](../../examples/upscale-check/main.ts). |
| U1-4 Output-size history and pass order | A | done | Output-size history before DoF, bloom and output, sharpening outside it ([the pass](../../src/render/upscale-webgpu.ts)); background, glass, volume and views are on [the page](../../examples/upscale-check/main.ts). |
| U2-1 Reactive mask | A | done | View targets and [`reactive`](../reference/api/upscale.md#reactive-surfaces) materials keep less history. [Measured](measurement-tracks.md): nothing else needs a mark; a walker and a moving shadow trail longer than under TAA. |
| U2-2 Independent histories | A | done | TAA views and upscaled canvas views keep [histories of their own](../reference/api/upscale.md). A portal's cut leaves less than a TAA view at every scale on [the page](../../examples/upscale-check/main.ts). |
| U2-3 Dynamic resolution | A | done | [The controller](../../src/render/post-dynres.ts) [steps the raster scale](../../test/render/dynres.test.ts) and the [upscaler](../reference/api/upscale.md#render-scale) [keeps its history](../../test/render/upscale.test.ts) through it. Without an upscaler temporal antialiasing starts again. |
| U2-4 Fallback with a reported reason | A | done | Texture memory is asked for before it is used, held to [`maxBytes`](../reference/api/upscale.md#memory), and [every fallback has a reason](../../test/render/upscale.test.ts), for the picture and for each view. WebGL 2 draws as before. See the [page](../../examples/upscale-check/main.ts). |
| U2-5 Memory budget | A | done | [Measured peaks](measurement-tracks.md) at 1080p and 4K for one view, two views and a view beside a texture; [a test](../../test/render/target-budget.test.ts) holds the bytes over 20 rounds of changes. |

## C1

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| C1-1 Cluster motion and depth under reconstruction | A | done | Motion and silhouettes hold across level switches at half scale: 11 of 11 on [a check page](../../examples/cluster-motion-check/main.ts), both backends. |
| C1-2 Streaming by group | A | done | [`ClusterGroupStream`](../../src/cluster-lod/stream-groups.ts) loads and drops groups by a budget; [a page](../../examples/cluster-stream-check/main.ts) flies through it. One frame went over its budget once. |
| C1-3 100 million triangles and terrain | A | done | [Repeated](cluster-gi-0.8.0.md): GPU time 17 to 21% lower than fixed levels, CPU time 0.7 ms higher, so nothing chooses clusters by itself. Timings are preliminary. |

## V1, V2 and V3

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| V1-1 Hierarchy | independent | done | [Tree tests](../../test/render/cull-tree.test.ts) against the flat scan; [the page](../../examples/culling-check/main.ts) shows equal pictures and counts. |
| V1-2 Conservative bounds | independent | done | [Scene culling tests](../../test/render/cull-scene.test.ts) and [hook bounds](../../test/render/hook-bounds.test.ts); uncertain items stay visible. |
| V1-3 Size and distance cutoffs | independent | done | Statics fade over a band before [`cutoff`](../guides/performance.md) drops them, on both backends; [the page](../../examples/cutoff-fade-check/main.ts) passes 19 of 19. |
| V1-4 Separate lists per view | independent | done | [Scene culling tests](../../test/render/cull-scene.test.ts) and [the page](../../examples/culling-check/main.ts): each view and shadow keeps its own list. |
| V2-1 Indirect draws | independent | done | [One indexed indirect draw](../../test/render/occlusion.test.ts) per pipeline, material and geometry in [the pass](../../src/render/occlusion.ts); other draws stay in the bundles. See the [page](../../examples/occlusion-check/main.ts). |
| V2-2 Two-phase culling | independent | done | [Early occluders](../../test/render/occlusion.test.ts), a pyramid of this frame, then the rest, in [the pass](../../src/render/occlusion.ts); optional, on WebGPU only. See the [page](../../examples/occlusion-check/main.ts). |
| V2-3 Screen-rectangle test | independent | done | Every cell under the box's rectangle is read in [the shader](../../shaders/occlusion.wgsl.ts); boxes at the near plane stay visible, as [the page](../../examples/occlusion-check/main.ts) checks. |
| V2-4 Occluder admission | independent | done | Only solid stock draws occlude; masks are tested, and hooked, glass and morphed draws keep the ordinary way ([tests](../../test/render/occlusion.test.ts)). |
| V2-5 Fault tests | independent | done | Door, removed wall, cuts, split views and resize are byte-equal on [the page](../../examples/occlusion-check/main.ts); stale depth and overflow are caught. |
| V3-1 Cone culling | independent | done | Measured and not adopted: 17% fewer triangles, 3% GPU time, more CPU time ([record](experiments/cone-culling.md)). |
| V3-2 HLOD | independent | done | Measured and not adopted: the same triangles from 1% more bytes, and draws fall where the CPU was not the limit ([record](experiments/hlod.md)). |
| V3-3 Shadow LOD | independent | done | [`shadowError`](experiments/shadow-budgets.md): [casters use a coarser cut](../../test/cluster-lod/caster.test.ts), chosen once at load. Median frame of a shadow-heavy scene 8.3 to 5.3 ms, WebGPU. No choice per view. See the [page](../../examples/shadow-lod-check/main.ts). |
| V3-4 Rooms, portals and terrain | independent | done | [Tried](experiments/rooms-portals-terrain.md): rooms with doorways hide much and keep the picture, worth an optional entry later; a terrain horizon costs more than it saves. |
| V3-5 Software occlusion and precomputed visibility for WebGL 2 | none | deferred | [Follow-ups](plan-0.9.0.md#v3-conditional-work-for-large-scenes) if measurements justify them. |

## M2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| M2-1 `city100k` and `interior` tracks | A | done | [All 120 depth frames](measurement-tracks.md#five-track-visibility-and-reconstruction-checks) matched at 1× and 4× MSAA. The [paired timings](measurement-tracks.md#timing-all-five-tracks) cover nine variants over five rounds. |
| M2-2 `openfield`, `forest1m` and `mountains` tracks | A | done | [All 120 depth frames](measurement-tracks.md#five-track-visibility-and-reconstruction-checks) matched at 1× and 4× MSAA. The [paired timings](measurement-tracks.md#timing-all-five-tracks) cover nine variants over five rounds. |
| M2-3 Flight and Confluence tracks | A | done | At `6e271b498`, each backend passed 91 [Flight](../../examples/flight-check/README.md) checks across both widths, native histories and quality switching, plus 13 [Confluence](../../examples/confluence-check/README.md) checks of water, weather, lighting and camera cuts. |
| M2-4 Developer tools off and recording overhead | A | done | The [release checks](devtools-release-checks.md) are [tested on both backends](../../test/devtools/release-checks.test.ts). Collecting costs 1.1 to 1.2 µs a frame, under 0.5 % of a 0.3 ms frame; the target is 2 %. |
| M2-5 Developer tools trust and delivery | A | done | [Trust and delivery](../../test/devtools/release-checks.test.ts) have [tests and documents](devtools-release-checks.md), with the measured overhead on both backends. See [replay](../../examples/devtools-check/main.ts) and [profiling](../../examples/profiler-check/devtools.ts). |
| M2-6 Upscaler comparison | A | done | In [six paired rounds](experiments/upscaler-comparison.md) per case Zorza had lower image error, GPU time and memory use at 1080p and 4K. The reference was steadier at rest. |
| M2-7 Visibility correctness | independent | done | No sample missing on [all five tracks](../../bench/tracks/compare-occlusion.ts), also with hooks, live edits and a mirror; [the page](../../examples/occlusion-check/main.ts) is equal at 1 and 4 samples; no shadow texel differs. |
| M2-8 Visibility cost | independent | done | [Five paired rounds](measurement-tracks.md#timing-all-five-tracks) gave −13.7% in the city and +8.4% indoors. Neither met the −30% target. The +0.3% on open terrain was within noise. Hi-Z stays opt-in. |
| M2-9 Reconstruction quality | A | done | Against the control at 50% and 75%: moving edges −28% and −18%, less change in stills, rail contrast 0.526 against 0.530 and 0.825 against 0.762 over 32 frames ([page](../../examples/upscale-check/main.ts)). |
| M2-10 Reconstruction cost | A | done | At ⅔ scale [the gallery and rotunda](measurement-tracks.md#gallery-and-rotunda) saved 37.84% and 47.25% at 1080p, with recovery after seven and six frames. The unlit control cost 28.07% more. |
| M2-11 Measurement quality | A | done | Five alternating rounds with native repeat controls on the [RTX 4070 SUPER](measurement-tracks.md#timing-all-five-tracks) and [Apple Metal](measurement-tracks.md#candidate-repeat-on-apple). The virtual Mac reported CPU times and frame intervals only. Inconclusive pairs need a rerun. |
| M2-12 Compatibility and published record | A | done | [Disabled paths](benchmarks-and-quality.md#frames-with-both-options-off) kept pass and resource counts. All [51 verdicts](benchmarks-and-quality.md#090-image-comparison) held on both backends. [Heap snapshots](benchmarks-and-quality.md#retained-memory-in-skinned200) traced the largest increase to V8 code. |

## Experiments

| Experiment | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| X1 Four UV sets and per-texture samplers (0.8.4) | C | done | [Record](experiments/four-uv-sets.md): not adopted; no file seen needs sets 2 or 3, and [decision 15](../architecture/decisions.md) stays. |
| X2 CSS 3D elements (0.8.5) | C | done | [Record](experiments/css-3d.md): adopted as experimental `zorzajs/css3d` ([tests](../../test/css3d/panels.test.ts), [page](../../examples/css3d-check/main.ts)); the scene cannot cover an element. |
| X3 Typed shader graph (0.8.6) | C | done | [Record](experiments/shader-graph.md): a graph draws what handwritten hooks draw, with no extra pipeline; not adopted. |
| X4 Route finding for one NPC (0.8.7) | C | done | [Record](experiments/route-finding.md): adopted as experimental `zorzajs/navigation` ([tests](../../test/navigation/navigation.test.ts), [page](../../examples/route-finding-check/main.ts)); shortest routes, doors and a follower. |
| X5 WebXR sessions (0.8.7) | C | done | [Tried with a fake headset](experiments/webxr.md), 17 of 17 on WebGL 2. Not in 0.9.0: no headset to test with. Later as an optional entry; WebGPU waits for the browsers. |
| X6 Gaussian splatting (0.8.8) | C | done | [Record](experiments/gaussian-splats.md): works on both backends outside the engine; proposed for later, for one captured object among meshes. |
| X7 GPU meshlets and visibility buffer (0.8.8) | C | done | [Tried](experiments/meshlets.md) and not adopted: a compute pass picks the same triangles, but the card gains little for a second geometry path. Selection on the GPU may come later. |
| X8 NURBS and Marching Cubes (0.8.9) | C | done | [Record](experiments/nurbs-marching-cubes.md): Marching Cubes adopted as experimental `zorzajs/marching-cubes` ([tests](../../test/asset/marching-cubes.test.ts), [page](../../examples/marching-cubes-check/main.ts)); NURBS not adopted. |
| X9 FBX and USD import, USDZ export (0.8.9) | C | done | [Record](experiments/fbx-usd.md): static FBX adopted as experimental `zorzajs fbx` ([tests](../../test/tools/fbx.test.ts)); USDZ export after 0.9.0, USD import not adopted. |
| X10 Visual editor scope (0.9.0) | C | done | [An editor built from the public entries](experiments/editor.md) works in one page, 10 of 10 on both backends. No visual editor; the example stays as the recipe. |
| T1 Animation throttling | trial | done | [Record](experiments/animation-throttling.md): adopted, off by default; about 30 % less animation CPU time for 1,000 characters, equal upload bytes ([tests](../../test/anim/throttle.test.ts)). |
| T2 Texture streaming and decoding | trial | done | [Record](experiments/texture-streaming.md): for a later release; it needs a pack format change. First frame 0.60 s instead of 1.69 s, preliminary. |
| T3 Resource pooling and frame graph | trial | done | [Measured](experiments/resource-pooling.md): no two targets of one shape are free at different times, so a pool saves nothing. Not adopted. |
| T4 Adaptive shadow budgets | trial | done | [Measured](experiments/shadow-budgets.md) and not adopted: held shadow views were stale in nearly every frame of a moving sun. |
| T5 Pipeline preparation and instancing audit | trial | done | [The audit](experiments/pipeline-and-batching-audit.md) moved the late compiles of the direct output path into the background, 3.4 kB off the first frame. |

## Additions from two games

Needs found while two games were built on the engine. In scope for 0.9.0 by the decision of 28 December 2026. A row that is not worth its cost goes back to the owner with the reason. Rows P1 to P3 are what a third game had changed in its own copy of the engine.

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| G1 Report refused shadow casters and lift the cap | addition | done | Named once in the console, and `shadowCasters` of [`createScene`](../reference/api/scene-options.md) raises the number, checked on [a GPU page](../../examples/shadow-casters-check/main.ts). |
| G2 Hand a shadow slot to another light | addition | done | [`zorzajs/shadow-slots`](../reference/api/shadow-slots.md) moves a spot or point light's shadow to another light and fades it, checked on [a GPU page](../../examples/shadow-slots-check/main.ts). |
| G3 Shadows of local lights in volumes | addition | done | `localLightShadows` of [a volume](../reference/api/volumes-and-atmosphere.md); the light behind a pillar is measured on [a GPU page](../../examples/volume-shadow-check/main.ts) on both backends. |
| G5 Which light a light hook shades | addition | done | `index`, `kind` and `dist` in [`LightHookIn`](../reference/api/shaders-and-hooks.md#the-light-in-a-light-hook), checked on [a GPU page](../../examples/light-identity-check/main.ts) on both backends. |
| G6 Compact hook vertex attributes | addition | done | `unorm8x4`, `float16x2` and `float16x4` for [hooks, meshes and packs](../reference/api/shaders-and-hooks.md), checked on [a GPU page](../../examples/attribute-format-check/main.ts). |
| G7 Occlusion culling beside a planar mirror | addition | done | Canvas views are culled, with their masks; views into textures are drawn whole ([reference](../reference/api/occlusion.md), [page](../../examples/occlusion-check/main.ts)). |
| G8 One stream for hooks that share attributes | addition | done | [Streams](../../src/render/hook-streams.ts) are [shared by attributes and formats](../../test/render/hook-attribute-formats.test.ts): three hooks took 734 kB, now 245 kB, or 82 kB compact. See the [page](../../examples/attribute-format-check/main.ts). |
| G9 Merge statics that have vertex attributes | addition | done | [Merged statics](../guides/custom-meshes.md) keep vertex attributes, [in the build and in edits](../../test/render/edit-attributes.test.ts). |
| G10 Materials and textures shared between packs | addition | done | [Packs share textures](../../test/pack/library.test.ts) through [a library pack](../reference/api/packer.md#shared-libraries); `joinLevels` keeps one copy for a scene made at once. |
| G11 Statics with light masks in a pack | addition | done | A static in [a pack](../reference/api/packer.md) carries its [light mask, shadow flag](../../test/pack/statics.test.ts), visibility bits and edit group, on shared meshes too. |
| G12 Irradiance grids that move | addition | done | [Many turned boxes](../../test/render/probe-boxes.test.ts), one for each room, arrive and leave at run time: [`zorzajs/probe-boxes`](../reference/api/probe-boxes.md). One grid still moves with new `bounds`. See the [page](../../examples/probe-boxes-check/main.ts). |
| G13 Vertex attributes in scene edits | addition | done | [Edits](../../src/render/edit-webgpu.ts) [add and replace meshes](../../test/render/edit-attributes.test.ts) with vertex attributes, on both backends. |
| G15 Change a view's mask and keep its history | addition | done | [`ViewList.setMask`](../reference/api/camera-and-views.md) changes a prepared view's mask and keeps its targets and history, checked on [a GPU page](../../examples/view-mask-check/main.ts). |
| G16 `editable` in the type of scene textures | addition | done | [`SceneContent.textures`](../../src/scene-contract/content-types.ts) names it, with [a test](../../test/scene/edits.test.ts). |
| G17 Occlusion culling of hooked statics and editable scenes | addition | done | Statics with surface and light hooks, and statics of editable scenes, are culled on [a page](../../examples/occlusion-check/main.ts) and [the tracks](measurement-tracks.md). Vertex hooks, custom material shaders and morphed meshes are not. |
| G18 Upscaling of a canvas view | addition | done | Each canvas view gets [an instance of its own](../reference/api/upscale.md) with its history; `upscale: false` leaves one out, and `Upscaler.view` says what each does. Checked on [the page](../../examples/upscale-check/main.ts). |
| G19 A smaller directory in packs | addition | done | [The directory is compressed](../reference/api/pack-reader.md): [8.91 MB became 615 KB](../../test/asset/pack-toc-compression.test.ts) in one game pack, and the file 10.99 became 2.70 MB. Opening it takes 65 ms instead of 34. |
| G20 Shadows of materials with a surface hook | addition | done | A hook without `fn vertex` casts the shadows of its meshes by default: [check page](../../examples/hook-shadow-check/main.ts). |
| G21 Near plane and biases of a live shadow | addition | done | [`light.set`](../reference/api/shadow-slots.md) takes `near`, the two biases and `moveThreshold` of a light with a shadow, checked on [a GPU page](../../examples/shadow-slots-check/main.ts). |
| G22 Unpacking off the page's thread | addition | done | [`zorzajs/fetch-pack`](../reference/api/pack-reader.md) [loads and unpacks in a worker](../../test/asset/fetch-pack.test.ts), and the reader itself works in slices of 8 ms. [The page](../../examples/fetch-pack-check/main.ts) passes with and without its worker. |
| G23 Edit slices of merged statics | addition | done | An edit [merges, encodes and records](../../test/render/edit-slice.test.ts) [in steps](../guides/world-streaming-and-edits.md): the longest slice of a chunk of 500 statics fell from 620 to 14 ms at most (preliminary). One step can still pass 2 ms. |
| G24 Dynamic resolution while a level loads | addition | done | Not reproducible: 720 frames of the same level stay at scale 1, longest 4.63 ms. [A test](../../test/render/dynres.test.ts) holds that the scale climbs back after a load. |
| G25 A tier with single settings changed | addition | done | `createEngine({ tier, knobs })` changes [single settings of a tier](../guides/post-processing-and-quality.md): [check page](../../examples/knobs-check/main.ts). |
| G26 One neutral colour table for the engine | addition | done | [A list of views](../../src/render/post-chain.ts) uses the engine's table instead of making its own, and follows it when the game sets another ([test](../../test/render/views.test.ts)). |
| G27 A game's own film curve | addition | done | [`createFilmCurve`](../reference/api/tone.md) of `zorzajs/tone` draws a tone curve of the game's own after bloom, on both backends: [check page](../../examples/tone-check/main.ts). |
| G28 Strength of automatic exposure | addition | done | [`createExposureMeter`](../reference/api/tone.md) corrects the exposure by a chosen part and can weigh the middle of the picture more: [check page](../../examples/tone-check/main.ts). |
| G29 A clip plane for a camera view | addition | done | [`CameraView.clip`](../reference/api/camera-and-views.md#clip-a-view-at-a-plane) draws only what lies beyond a plane, medium included. [The page](../../examples/view-clip-check/main.ts) passes 80 checks on each backend. |
| G30 Particles in scenes with several views | addition | done | [Particles](../reference/api/particles.md#camera-views) move once a frame and are culled, sorted and drawn for each view's camera, checked on [a GPU page](../../examples/views-particles-check/main.ts) on both backends. |
| G31 Edits that add hooks with 3D or array textures | addition | done | An edit adds materials whose hook samples the scene's typed textures: [check page](../../examples/edit-sources-check/main.ts). |
| G32 Edits that add materials reading a view target | addition | done | An edit adds materials and statics that show a view target: [check page](../../examples/edit-sources-check/main.ts). The target itself stays the scene's. |
| G33 Volume-faded statics in scene edits | addition | done | [An edit](../reference/api/scene.md) places, replaces and removes glass and `volumeFade` statics on both backends, equal to a fresh build on [a GPU page](../../examples/add-volume-check/main.ts). |
| G34 Sun beams in deep volumes | addition | done | The dither places each held shadow read anywhere in the steps it covers, on [a check page](../../examples/volume-shadow-check/main.ts) with a sun behind slats. A deep box differs by 0.9 of 255 instead of 6.2. |
| G35 Lights with a size | addition | done | [`radius`](../reference/api/volumes-and-atmosphere.md#lights-with-a-size) of a point or spot light caps its near field in the medium, on [a GPU page](../../examples/volume-light-check/main.ts). Surfaces stay as they are: the game does not need it there. |
| G36 Lights a volume takes | addition | done | [`lightMask`](../reference/api/volumes-and-atmosphere.md#which-lights-reach-a-box) of a volume, set at load or live, for the sun, point and spot lights: [check page](../../examples/volume-light-check/main.ts) on both backends. |
| G37 Clear air before the eye | addition | done | [`nearFade`](../reference/api/volumes-and-atmosphere.md#clear-air-before-the-eye) of a volume, two distances from the eye, live: [check page](../../examples/volume-light-check/main.ts) on both backends. Other boxes keep their shader. |
| G38 A screen pass before the volumes | addition | done | The pass input [`beforeVolumes`](../reference/api/shaders-and-hooks.md) reads the picture before volumes and blended surfaces, the same with and without a box: [check page](../../examples/before-volumes-check/main.ts). |
| G39 `surfaceFrame` hooks with `volumeFade` on WebGL 2 | addition | done | The program could not be built. Fixed for every kind of fragment hook ([tests](../../test/render/volume-glass-glsl.test.ts)) and drawn on both backends on [a GPU page](../../examples/add-volume-check/main.ts). |
| G40 WebGL 2 GPU time | addition | done | A shadow view with many still casters [keeps their depth](../guides/lights-and-shadows.md#static-shadow-cache), and a pixel walks [only the lamps near it](../../examples/cluster-lamps-check/main.ts), as on WebGPU. |
| G41 A first-person layer in the world's light | addition | done | [`createFirstPersonLayer`](../reference/api/first-person.md): own angle of view and depth, the light and shadows of the world, both backends, with [a page](../../examples/first-person-check/main.ts). |
| G42 Values from a surface hook to its light hook | addition | done | [`SurfaceHookIn.custom`](../reference/api/shaders-and-hooks.md) [hands two numbers](../../test/render/hook-surface-outputs.test.ts) from the surface function to the light function. |
| G43 Light channels of a live instance | addition | done | `lightMask`, `visibility` and `castShadows` of an [object](../reference/api/scene.md) can be written while it lives, [without an allocation](../../test/scene/instance-live-draw.test.ts). |
| G44 Depth bias of a material | addition | done | [`depthBias`](../guides/materials.md#paint-and-stamps-that-lie-on-a-surface) moves a surface [in the depth test only](../../test/render/depth-bias.test.ts), as a number of steps or with a slope, on both backends. See the [page](../../examples/depth-bias-check/main.ts). |
| G45 A live fluid simulation | addition | done | [Compute writes 3D textures](../../test/render/compute-textures.test.ts) ([`storageTexture`](../reference/api/compute.md)) and repeats passes; [`zorzajs/pass-times`](../reference/api/pass-times.md) times them; `@last` and `keep` [hold a pass over frames](../../test/render/screen-last.test.ts). See the [page](../../examples/compute-volume-check/main.ts). |
| G46 Scene depth in a material hook | addition | done | Blended surface hooks [read the opaque scene behind them](../../test/render/hook-scene-depth.test.ts) with sceneDepthAt, sceneWorldAt and sceneProject on both backends; [scene-depth-check](../../examples/scene-depth-check/main.ts), 41 checks each |
| G47 Emitters shown to chosen views | addition | done | [`visibility`](../reference/api/particles.md) of an emitter, set at `addEmitter` or live, chooses the camera views that draw it. It is simulated all the same: [check page](../../examples/views-particles-check/main.ts). |
| G48 Culling while a world loads | addition | done | [The culling](../../src/render/occlusion.ts) submits its boxes before a buffer can be freed; 111 of 111 checks on [a GPU page](../../examples/occlusion-check/main.ts). |
| G49 A pixel that is not a number | addition | done | No history [keeps such a pixel](../../examples/history-check/main.ts): temporal antialiasing, the upscaler, passes with history and the exposure meter. The page passes on both backends. |
| G51 A volume that is a function | addition | done | [`zorzajs/volume-hooks`](../reference/api/volume-hooks.md): [a WGSL function](../../test/render/volume-hooks.test.ts) gives density, colour and glow at each point of a box, on both backends. See the [page](../../examples/volume-hook-check/main.ts). |
| G52 Lamps on particles | addition | done | [Lit particles](../reference/api/particles.md#lit-particles) take [point and spot lights](../../test/fx/particle-lamps.test.ts) with their shadows, the irradiance grid and a light mask per emitter. See the [page](../../examples/particle-lights-check/main.ts). |
| G53 Decals on the live world | addition | done | [`zorzajs/decals`](../reference/api/decals.md): marks on whatever is hit, from a fixed pool, on statics and movers. [The page](../../examples/decals-check/main.ts) passes on both backends, 22 checks each. |
| G54 Several waters | addition | done | [`createWaters`](../reference/api/water.md) of `zorzajs/water`: up to 16 pools with rings, mirror views and looks of their own, on both backends; [the page](../../examples/water-check/main.ts) passes. |
| G55 Which lamps cast shadows | addition | done | [`createShadowDirector`](../reference/api/shadow-slots.md) chooses the lamps by distance, view, brightness and priority: [check page](../../examples/shadow-director-check/main.ts). |
| G56 Cloth | addition | done | [Pin and move sheets](../../test/cloth/solver.test.ts) and [draw them](../../test/cloth/draw.test.ts). The [small sheet test](benchmarks-and-quality.md#cloth-step-cost) took 0.640 ms per tick for 20 sheets. See the [page](../../examples/cloth-check/main.ts). |
| G57 Sound in rooms | addition | done | [`createRooms`](../guides/audio.md) has up to eight reverbs with a send for each sound, and asks the game what is blocked: [check page](../../examples/sound-rooms-check/main.ts). |
| G58 Instance fields with per-axis scale | addition | done | The same as row S5: [fields and per-axis scale](../reference/api/scene-options.md) [go together in one scene](../../test/render/stretch-fields.test.ts). See the [page](../../examples/instance-stretch-check/main.ts). |
| G59 A camera view without the volumes | addition | done | [`CameraView.volumes`](../reference/api/camera-and-views.md): `false` leaves the medium out of a view, read every frame, on both backends; [the page](../../examples/view-clip-check/main.ts) passes. |
| G60 A fourth value from a screen pass | addition | done | `grade` and `display` may return four numbers into an output with alpha: [check page](../../examples/pass-chain-check/main.ts). |
| G61 Picking in large edited worlds | addition | done | [`scene.pick`](../reference/api/scene.md) [finds placements through a tree](../../test/scene/pick-tree.test.ts), takes those of scene edits and has a greatest distance. |
| G62 First culled frame of a view | addition | done | [A culling made during play](../reference/api/occlusion.md) [records its views in steps](../../test/render/occlusion.test.ts) of about 1 ms a frame, the nearest chunks first: the worst first frame went from 20 to 36 ms to 1.7 to 2.9 ms. |
| G63 Sun shadows on particles | addition | done | The sun's cascades shadow [lit particles](../reference/api/particles.md), and a kind takes [pushes and swirls](../reference/api/particles.md#forces). [Frame times for 50,000 particles](measurement-tracks.md#lighting-50000-particles) cover both backends. |
| G64 One `uv` for vertex and surface hooks | addition | done | [A vertex hook](../reference/api/shaders-and-hooks.md) gets the mesh's own `uv` in every pass, as a surface hook does; [the page](../../examples/hook-render-check/main.ts) compares it with a mesh built that way. |
| G65 Picking trees of an edit | addition | done | The [copies and trees of pickable meshes](../../src/scene/mesh-picking.ts) that an edit adds [are made in slices](../../test/scene/edit-pick-slices.test.ts) of its `budgetMs`; publishing [installs them](../reference/api/scene.md). |
| G66 A screen pass that rests | addition | done | `scene.screen.pass(name).enabled = false` puts [a pass of a list](../reference/api/shaders-and-hooks.md#screen-pass-lists) to rest between two frames: [no draw, no copy, no new shader](../../test/render/screen-rest.test.ts). See the [page](../../examples/pass-chain-check/main.ts). |
| G67 Depth in a clipped view | addition | done | A [clipped view](../reference/api/camera-and-views.md#clip-a-view-at-a-plane) draws passes that read depth and the screen effects; [`sceneWorldAt`](../../test/render/view-clip-depth.test.ts) is right there. See the [page](../../examples/view-clip-check/main.ts). |
| G68 A cut-out made in a hook, in the shadow | addition | deferred | The shadow tests the alpha of `colorTexture`, not a hook's, as [the manual says](../reference/api/shaders-and-hooks.md). Workaround: give the material the picture too. |
| G69 Edits behind a loading screen | addition | done | With no frame in the last 50 ms [an edit publishes at once](../../test/render/edit-publish.test.ts), and its slices do not wait for frames: [the guide](../guides/world-streaming-and-edits.md). |
| G70 Lamps of volumes and particles on WebGL 2 | addition | done | A [volume](../reference/api/volumes-and-atmosphere.md) and a [lit particle](../reference/api/particles.md) walk only the lamps near them, as surfaces do: [check page](../../examples/cluster-lamps-check/main.ts). |
| G71 Statics far from their own origin on WebGL 2 | addition | done | A static whose mesh lies more than its radius from its origin is [culled about the mesh](../architecture/rendering-pipeline.md#static-chunks-and-dynamic-culling): [check page](../../examples/static-centre-check/main.ts). |
| G72 Shadow views that nothing moved touches | addition | done | A shadow view is gone through again [only when a changed caster reaches it](../../test/render/shadow-touched.test.ts), also when a camera of a list does not see its lamp: [how](../architecture/rendering-pipeline.md#shadows-shadows). |
| G73 Fine cloth and contact between folds | addition | done | [Adaptive sheets](../reference/api/cloth.md) replace the original solver. [Joint transfers](../../test/cloth/split-scene.test.ts), [collisions](../../test/cloth/simulation.test.ts) and [moving shadows](../../examples/cloth-folds-check/main.ts) [passed](benchmarks-and-quality.md#moving-curtain). Fast folds can still cross. |
| G74 A first-person layer for each view | addition | done | A scene holds [several layers](../reference/api/first-person.md#several-layers) and each camera view draws the one its mask holds, with motion of its own: [check page](../../examples/first-person-check/main.ts). |
| G75 Hook values of their own for each view | addition | done | `hookShared` and `screenParams` of a camera view replace the scene's while it is drawn: [values by view](../reference/api/camera-and-views.md#values-by-view), [check page](../../examples/view-values-check/main.ts). |
| G76 Exposure and picture of their own for each view | addition | done | `exposure` and `post` of a canvas view: [values by view](../reference/api/camera-and-views.md#values-by-view), [tests](../../test/render/view-values.test.ts). |
| G77 Materials and meshes that a level streams in | addition | done | [`materialPairs`](../reference/api/scene-options.md#programs-per-material) limits the programs to the [pairs a game draws](../../test/render/material-pairs.test.ts), WebGL 2 links an edit's programs in turn, and [added meshes](../../test/render/edit-meshes.test.ts) go into pages of buffers: worst gap of 40 edits of 8 MB 684 → 17 ms, one run. |
| G78 Shadow director for several cameras | addition | done | `update` takes a camera or a list, and a lamp weighs what it weighs to the camera it matters most to: [how](../reference/api/shadow-slots.md#letting-the-director-choose), [tests](../../test/render/shadow-director.test.ts). |
| G79 A listener for each player | addition | done | `createListeners(audio)` holds up to four; a sound in the world plays once, for whom it is loudest: [guide](../guides/audio.md#sound-for-several-players), [check page](../../examples/listeners-check/main.ts). |
| G80 Soft particles without multisampling | addition | done | With `msaa: 1`, as the upscaler asks, a kind's [`soft`](../reference/api/particles.md) fades on both backends as it does with four samples; nothing is copied while no such kind is drawn: [check page](../../examples/soft-particles-check/main.ts). |
| G81 Meshes that share one grid of positions | addition | done | `buildAlignedMesh` and the packer's [`positionStep`](../reference/api/packer.md#a-grid-that-meshes-share) round a level's meshes to one grid, so no background shows between them: [check page](../../examples/position-step-check/main.ts). |
| G82 A lamp with another fall-off | addition | done | [`withDecay(light, decay)`](../reference/api/lights.md#withdecaylight-decay) for point, spot, profile and picture lights, on both backends, also in [fog and lit particles](../../examples/lights-check/decay.ts). The [tests](../../test/lights/decay.test.ts) check the permitted kinds and exponents. Baking refuses it by name. |
| G83 Shadows of the first-person layer's own | addition | done | With [`shadows`](../reference/api/first-person.md#shadows-of-its-own) a layer draws small maps for the sun and up to four lamps, so a weapon shades the hand that holds it, and the world's shadow is read at one point: [check page](../../examples/first-person-check/main.ts). |
| G84 Faint shadows from thin curtains | addition | done | With [`shadowOpacity`](../reference/api/shaders-and-hooks.md#partial-shadows) the shadow follows a skinned sheet. Folds stay lit on both backends in [the check](../../examples/thin-shadow-check/main.ts). |
| G85 Block encoder that compiles sooner | addition | done | The first [picture compressed at load](../../examples/compress-check/main.ts) waited 4 to 5 s for the BC7 shader on an RTX 4070 SUPER, and now about 1 s, as its large functions have [one call site each](../../shaders/block-fit.wgsl.ts). |
| P1 Many colliders removed at once | addition | done | [`removeColliders(ids)`](../reference/api/physics.md) takes shapes off a 3D or 2D body [with one update of its mass](../../test/physics/remove-colliders.test.ts). |
| P2 Many meshes replaced in one edit | addition | done | An edit copies the scene's tables and walks its instances [once, however many meshes it replaces](../../test/render/edit-replace-copies.test.ts), on both backends. |
| P3 Hidden from the camera, still casting | addition | done | [`camera.mask`](../reference/api/camera-and-views.md) and an instance's `visibility` hide a wall and [keep its shadow](../../test/render/camera-mask.test.ts): [check page](../../examples/view-mask-check/main.ts). |
| P4 Cheaper steps with falling rubble | addition | done | A moving collider's broad-phase box [reaches five steps ahead](../../test/physics/look-ahead.test.ts), so it is looked up every few steps. Replays of 0.8.2 [play differently](../guides/migrating-to-0.9.0.md#physics-replays). |
| S1 Hulls with an outside origin on meshes | addition | done | The side is asked from the centre of volume, in contacts, sweeps and fast motion: [tests](../../test/physics/hull-origin.test.ts). None of 720 bodies falls through, 31 did. |
| S2 Sleep on an uneven triangle mesh | addition | done | A mesh contact keeps the points a body rests on: [tests](../../test/physics/mesh-rest.test.ts). None of 288 bodies stays awake on bumps of 4 mm, 39 did. |
| S3 Ambient and reflection outputs of a surface hook | addition | done | `ambient` and `reflection` of [a surface hook](../reference/api/shaders-and-hooks.md), checked on [a GPU page](../../examples/surface-output-check/main.ts) on both backends. |
| S4 Ambient light of volumes in rooms | addition | done | `ambient` of [a volume](../reference/api/volumes-and-atmosphere.md), checked on [a GPU page](../../examples/volume-ambient-check/main.ts); the march does not read irradiance grids. |
| S5 Instance fields with per-axis scale | addition | done | One scene takes [instance fields and per-axis scale](../reference/api/scene-options.md), also on WebGL 2: [check page](../../examples/instance-stretch-check/main.ts). |
| S6 Hooks on additive materials | addition | done | Taken from 0.9.0, checked on [a GPU page](../../examples/surface-output-check/main.ts). |
| S7 Alpha to coverage for masks | addition | done | [`alphaToCoverage`](../guides/materials.md#softer-cut-edges) on mask materials smooths their edges with multisampling on both backends: [check page](../../examples/coverage-check/main.ts). |
| S8 First-person layer | addition | done | [`createFirstPersonLayer`](../reference/api/first-person.md), the same work as row G41; decals, ambient occlusion and reflections [leave the weapon alone](../../test/render/first-person.test.ts). See the [page](../../examples/first-person-check/main.ts). |
| S9 Textures the tier must not shrink | addition | done | [`resize: false`](../reference/api/content-and-geometry.md#textures-a-tier-must-not-shrink) keeps a picture or its compressed levels at their size on every tier, up to the device's limit, with [tests](../../test/render/texture-resize.test.ts). |
| S10 Turned probe boxes, one for each room | addition | done | As G12: [`probeBoxes`](../reference/api/probe-boxes.md) takes boxes [turned any way](../../test/render/probe-boxes.test.ts). See the [page](../../examples/probe-boxes-check/main.ts). |
| S11 Box reflection probes for many rooms | addition | done | [`createReflectionProbes`](../reference/api/reflection-probes.md): up to 64 boxes, corrected to their walls and blended across doorways, on both backends; [the page](../../examples/reflection-probes-check/main.ts) passes. |
| S12 Textures and parameters all hooks share | addition | done | [Shared textures](../reference/api/shaders-and-hooks.md#textures-every-hook-shares) and [shared values](../reference/api/shaders-and-hooks.md#values-every-hook-shares) of every hook in a scene, on both backends, with [a page](../../examples/hook-shared-check/main.ts). |
| S13 Light hooks on unlit materials | addition | done | An unlit material takes the hook and leaves its light function out, with [tests](../../test/render/hook-light.test.ts). |
| S14 Volumes added to a live scene | addition | done | [`addVolume`](../reference/api/volumes-and-atmosphere.md) adds a box between two frames; [the page](../../examples/add-volume-check/main.ts) matches a scene loaded with the boxes |
| S15 Distance curves and filters for each sound | addition | done | A sound has [a distance curve](../reference/api/modules.md), [air absorption](../../test/audio/rooms.test.ts), a gain, a low-pass and a reverb send of its own. See the [page](../../examples/sound-rooms-check/main.ts). |
| S16 One-way links and costs in route finding | addition | done | [Links](../guides/navigation.md) that [go one way, with a cost](../../test/navigation/links-and-costs.test.ts), and costs for areas; 15,000 routes agree with an independent search. |
| S17 Clips that are already differences | addition | done | `createClip` takes `{ additive: true }` for [keys that are differences](../guides/animation.md), and additive layers [add them as they are](../../test/anim/additive-clip.test.ts). |
| S18 A game's own tone curve, and Vite's dev server | addition | done | [The tone curve](../../test/render/tone.test.ts) is row G27. The [install page](../start/installing.md) names the setting of Vite's dev server. See the [page](../../examples/tone-check/main.ts). |

## Cannot be checked on this host

These checks stay open. No row may count them as passed.

| Check | What waits for it |
| --- | --- |
| Physical Macs | Sustained GPU timings on a physical device. The [hosted Mac](measurement-tracks.md#candidate-repeat-on-apple) exposed no timestamp queries. |
| Safari, on macOS or iOS | Every new feature's behaviour there |
| Phones | Sampler and memory limits, touch input in row 85-3 and frame cost on tile-based GPUs |

## Reported by users

| Report | What is known | State |
| --- | --- | --- |
| WebGL 2 fails on a phone browser | It reported 13 `MAX_TEXTURE_IMAGE_UNITS`; the engine needed 16. It now starts from [6](../start/requirements.md) and drops optional maps [in order](../../test/render/gl-unit-limits.test.ts), checked in desktop Chrome at 13. | Fixed on `dev`; not yet run on the phone |

The reason for the value 13 is not established.
