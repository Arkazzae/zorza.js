# Zorza.js 0.9.0 progress

This ledger lists every item of the [3D roadmap](plan-0.9.0-3d.md), the [rendering plan](plan-0.9.0.md) and the [performance tooling plan](plan-0.9.0-performance.md), with its state. The whole roadmap from 0.8.3 to 0.9.0 is in scope, by the decision of 21 December 2026.

The states describe `dev` at `4f869905`. They come from reading the code: no test, build or GPU page was run for them.

## How to read it

| State | Meaning |
| --- | --- |
| absent | No code does the job yet, though building blocks may exist |
| partial | A part of the item works or exists |
| in review | A branch holds the item and waits for the coordinator |
| done | The item is on `dev`, with a test or a record |
| deferred | Outside this cycle |

A items must pass. B and B+ items pass, or get a recorded deferral that names the failed check. C items end with evidence and a decision. "Independent" marks a rendering milestone that may miss 0.9.0, "trial" an optimisation trial and "none" a deferred proposal.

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
| 83-1 Groups | A | partial | [Attachments](../../src/scene/attachments.ts) parent instances; there are no group nodes, names, metadata or light and camera links. |
| 83-2 Pick rigid parts and `addMany` instances | A | partial | [Triangle picking](../../src/scene/mesh-picking.ts) refuses skinned meshes and returns no block index. |
| 83-3 Source index of an imported copy | A | absent | [Parts](../../src/asset/pack-toc.ts) keep no source node or copy index. |
| 83-4 Shared geometry on GLB import | B+ | absent | [The packer](../../src/pack/instancing.ts) expands every copy. |
| 83-5 Tag queries | B | absent | No tag API; [region hooks](../../src/scene/stream-edits.ts) can clear tags on unload. |
| 83-6 Prefabs | B | absent | [Model spawning](../../src/engine-models.ts) copies no subtree, cameras or IDs. |
| 83-7 Sorted hits and deforming meshes | B | absent | [Picking](../../src/scene/mesh-picking.ts) keeps the nearest hit on static geometry only. |

## 0.8.4

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 84-1 Live PBR edits | A | partial | [Material handles](../../src/scene/material-object.ts) expose hook parameters and texture transforms, with no PBR setters or history signal. |
| 84-2 Separate AO map | A | partial | [prepare-orm](../../tools/pack/prepare-orm.ts) merges compatible maps offline; the packer drops a separate one. |
| 84-3 Select and reset material variants | B | partial | Mappings are [imported](../../src/pack/material-variants.ts); there is no list, select or reset. |
| 84-4 Typed property tracks | B | partial | Only [texture transforms](../../src/pack/pointer.ts) bind. |
| 84-5 Directional 2D blending | B | absent | [The graph](../../src/anim/graph.ts) has `blend1d` and explicit weights. |
| 84-6 Bump import | B | absent | `EXT_materials_bump` is not in the [packer's extensions](../../src/pack/materials.ts). |
| 84-7 AVIF import | B | absent | `EXT_texture_avif` is not read by the [GLB parser](../../src/pack/glb.ts). |
| 84-8 Material render states | B | absent | [Forward pipelines](../../src/render/forward-pipelines.ts) have no stencil, clipping, alpha hash or wireframe variants. |

## 0.8.5

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 85-1 Rectangle selection and gizmo | A | absent | Only single-ray [picking and dragging](../../src/input/picking.ts) exist. |
| 85-2 Grid, axes, bounds, frustum and cone guides | A | absent | [Line sets](../../src/render/line-pass.ts) take no view mask or always-on-top option. |
| 85-3 2D menu controls | B | absent | [Input contexts](../../src/input/actions.ts) exist; there is no button, list, slider or focus. |
| 85-4 Automatic 2D layout | B | absent | [Text layout](../../src/2d/text-layout.ts) places glyphs only. |
| 85-5 UI localisation | B | absent | No locale or plural code in [`src`](../../src/index.ts). |
| 85-6 Skeleton, normal and edge helpers | B | absent | Only [physics debug lines](../../src/physics/debug-draw.ts) draw helpers. |
| 85-7 Flight, map and arcball controls | B | absent | Controls are [orbit](../../src/scene/orbit.ts), follow and look. |
| 85-8 Projected decals | B | absent | No decal geometry in [`src/asset`](../../src/asset/primitives.ts). |
| 85-9 Rounded boxes | B | absent | [Primitives](../../src/asset/primitives.ts) have no rounded box. |

## 0.8.6

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 86-1 Ordered pass chain | A | absent | A scene takes [one screen hook](../../src/render/screen-hooks.ts). |
| 86-2 Water with contact lighting | A | absent | [Water](../../src/render/water.ts) claims the screen hook, so the two cannot run together. |
| 86-3 Selection mask and outline | A | absent | No mask or outline pass in [the post chain](../../src/render/post-chain.ts). |
| 86-4 Video uploads | B | absent | [Texture images](../../src/scene-contract/content-types.ts) take no video source. |
| 86-5 Typed 3D and array textures | B | absent | Hooks bind [2D textures](../../src/render/bindings.ts) only. |
| 86-6 Asynchronous target readback | B | absent | The pattern exists in [the 2D renderer](../../src/2d/variants-webgpu.ts) only. |

## 0.8.7

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 87-1 Screen-space reflections | A | partial | [Passes and CPU twin](../../examples/support/ssr/ssr-math.ts) exist outside the engine; no setting, inputs or probe fallback. |
| 87-2 Water reflections selectable on their own | A | partial | The march is inside [the water shader](../../shaders/water.wgsl.ts), with no switch. |
| 87-3 GTAO with a world radius | A | absent | The forward pass writes no [normal or ambient target](../../src/render/forward-pass.ts). |
| 87-4 FXAA | A | absent | [The output pass](../../src/render/output-pass.ts) writes the canvas directly. |
| 87-5 SSAO evaluation | B | partial | [`contactLighting`](../../src/materials/interior.ts) is the candidate; it is not compared with GTAO. |
| 87-6 SMAA | B | absent | No SMAA code in [`src`](../../src/index.ts). |
| 87-7 Motion blur | B | absent | Velocity exists only with [TAA](../../src/render/taa-frame.ts). |
| 87-8 SSGI test | B | absent | Only the bounce term of contact lighting; the test must use [diffuse GI](../reference/api/gi.md). |
| 87-9 Texture background | B | absent | A scene has [`clearColor`](../../src/engine.ts) only. |
| 87-10 Six-face camera | B | absent | [Environments](../../src/render/environments.ts) bake given images, with no capture. |
| 87-11 Stereo camera pair | B | partial | [Views](../../src/render/views-webgpu.ts) have their own histories; there is no eye camera helper. |

## 0.8.8

The seven extensions from the Three.js comparison are sheen, anisotropy, iridescence, diffuse roughness, bump, AVIF and the animation pointer. The two from the Babylon.js comparison are node visibility and material variants. Rows 88-1 to 88-4, 84-4, 84-6, 84-7, 82-4 and 84-3 record them.

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 88-1 `KHR_materials_sheen` | A | absent | Not in the [packer's extensions](../../src/pack/materials.ts). |
| 88-2 `KHR_materials_anisotropy` | A | absent | Not in the [packer's extensions](../../src/pack/materials.ts). |
| 88-3 `KHR_materials_iridescence` | A | absent | Not in the [packer's extensions](../../src/pack/materials.ts). |
| 88-4 `KHR_materials_diffuse_roughness` | A | absent | Not in the [packer's extensions](../../src/pack/materials.ts). |
| 88-5 Rectangular area lights | B | absent | [Light kinds](../../src/render/lights.ts) are point, spot and directional. |
| 88-6 IES spot profiles | B | absent | [Lights](../../src/render/lights.ts) take no profile. |
| 88-7 Projected textures | B | absent | [Lights](../../src/render/lights.ts) take no texture. |
| 88-8 WebGPU compute pass over declared buffers | B | absent | [The pipeline cache](../../src/gpu/pipeline-cache.ts) makes render pipelines only. |

## 0.8.9

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 89-1 Versioned JSON scene snapshot | A | absent | [Authored visibility](../../src/asset/authored-visibility.ts) is a base; nothing serialises a scene. |
| 89-2 Static glTF and GLB export | A | absent | [`glbFromGltf`](../../src/pack/gltf.ts) writes GLB from JSON; nothing exports a scene. |
| 89-3 Variant choice in snapshots | B | absent | Needs rows 84-3 and 89-1, and the [imported mappings](../../src/pack/material-variants.ts). |
| 89-4 Tags in snapshots | B | absent | Needs rows 83-5 and 89-1 ([plan](plan-0.9.0-3d.md#089--save-scenes-and-exchange-assets)). |
| 89-5 OBJ, PLY and STL modules | B | absent | No reader or writer in [`src/asset`](../../src/asset/primitives.ts). |
| 89-6 OpenEXR input | B | absent | Only [RGBE](../../src/asset/rgbe.ts) is read. |
| 89-7 SVG paths and TTF glyphs to extrusion | B | partial | [`extrude`](../../src/asset/outline.ts) takes shapes; there is no SVG or TTF reader. |

## 0.9.0 integration

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| 90-1 Combined door test, on both backends | A | absent | Needs 0.8.3 to 0.8.9 and [U1, U2, R2](plan-0.9.0.md#delivery-order). |
| 90-2 Two-room game example | B | absent | Needs rows 83-6, 84-3 and 85-3 ([plan](plan-0.9.0-3d.md#090--integrate-and-qualify)). |
| 90-3 PlayCanvas checks together | B+ and B | absent | Needs rows 83-4, 83-5, 84-5, 85-4 and 85-5 ([checks](plan-0.9.0-3d.md#playcanvas-priorities)). |
| 90-4 Release checks for each version | A | partial | [Package ceiling checks](../../tools/check-package.ts) exist; no feature of the cycle has a record yet. |
| 90-5 Proposals to revisit: 3D panels, behaviour graphs, navmesh generation, crowds, retargeting, baked animation, OIT, OpenPBR, floating origin, 3D Tiles | none | deferred | [Listed for after 0.9.0](plan-0.9.0-3d.md#revisit-after-090). |

## M0 and M1

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| M0-1 Camera tracks, captures and a frozen control | A | partial | [Flight history](../../examples/flight-check/history.ts) replays frames; no track manifest, ID capture or frozen revision. |
| M1-1 Per-view coordinate record | A | partial | [Temporal view state](../../src/render/temporal-view.ts) lacks a shared record and jitter-expanded culling. |
| M1-2 Separate history validity flags | A | partial | A frame gap cuts [history](../../src/render/temporal-view.ts); no visibility flag or spawned-object rule. |
| M1-3 Inspector counters | A | absent | No rejection, bounds or Hi-Z counters in [the statistics](../../src/render/stats.ts). |
| M1-4 `min` depth rule for occlusion | A | partial | [The resolve](../../shaders/post-depth.wgsl.ts) takes `max`; there is no `min` pyramid or hole test. |

## P0, P1 and P2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| P0-1 Bounded trace ring | A | partial | [The example collector](../../examples/profiler-check/profiler.ts) allocates a row per record and counts no dropped samples. |
| P0-2 Tracks, marks and per-view GPU time | A | partial | [Views](../../src/render/views-webgpu.ts) run without timers, and 3D WebGL 2 has none. |
| P0-3 Percentiles, worst frame, missed budgets | A | partial | The [fixture](../../examples/profiler-check/profiler.ts) reports p50, p95 and p99. |
| P0-4 Pause, export and `zorzajs/devtools` | A | partial | [The fixture](../../examples/profiler-check/profiler.ts) pauses and seeks; there is no entry, export format, `profile` command or UI. |
| P0-5 First profiler tests | A | partial | [Trace test](../../test/render/profiler.test.ts); full ring, stale view and order cases are missing. |
| P0-6 Paired A/B runner | A | partial | [The gate](../../tools/bench/gate.ts) pairs engines and trees; no one-variable A/B or `bench --compare`; also M0's runner. |
| P0-7 CI budgets and `perf --budget` | A | absent | Only [size ceilings](../../tools/start-ceiling.json) exist. |
| P1-1 Frame debugger | A | absent | [The draw list](../../src/render/draw-list-webgpu.ts) records nothing for inspection. |
| P1-2 Memory inspector | A | partial | [The resource ledger](../../src/gpu/resources.ts) has no owner labels, peaks or snapshots. |
| P1-3 Diagnostic overlays | A | absent | None of the five [overlay rows](plan-0.9.0-performance.md#diagnostic-views) exists. |
| P1-4 Analyze Scene | A | absent | No probe runner, ranking or planted fixtures; needs P0-6 ([plan](plan-0.9.0-performance.md#performance-advisor-and-analyze-scene)). |
| P2-1 Frame capture and replay | independent | absent | [The input recorder](../../src/input/recorder.ts) is a usable seam. |
| P2-2 Shader inspector | independent | absent | [The pipeline cache](../../src/gpu/pipeline-cache.ts) counts late compiles only. |
| P2-3 Asset analyzer and `analyze` | independent | partial | [Pack reports](../../src/pack/report.ts) exist; no GLB input or decoded-byte estimates. |
| P2-4 Regression dashboard | independent | absent | [The report](../../tools/bench/report.ts) covers one run. |

## R1 and R2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| R1-1 WGSL traversal of the GI records | A | absent | [The record layout](../../src/gi/trace/layout.ts) is ready. |
| R1-2 Matching hit rules | A | absent | [TypeScript traversal](../../src/gi/trace/traverse.ts) is the control. |
| R1-3 Million-ray comparison | A | absent | Only [CPU fixtures](../../bench/gi/trace/fixtures.ts) exist. |
| R2-1 Progressive camera image | A | absent | No integrator or accumulation; [R1](plan-0.9.0.md#r1-one-ray-query-implementation-on-the-gpu) comes first. |
| R2-2 GPU lightmaps | A | partial | The [bake is on the CPU](../../src/gi/lightmaps.ts); seam blending and guided filtering are new work. |
| R2-3 Live GI probes in compute | A | partial | [Probes](../../src/gi/producer.ts) run on the CPU or a worker. |
| R2-4 Cluster proxy evaluation | A | partial | [The proxy](../../bench/cluster-lod/proxy/README.md) is described and not built. |

## U1 and U2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| U1-0 Depth and motion inputs | A | partial | [TAA](../../src/render/taa-frame.ts) writes motion; no dilated depth or disocclusion targets. |
| U1-J Jitter phase count | A | partial | [`taaJitterLength`](../../src/render/taa-math.ts) gives it; checks inside the new mode are missing. |
| U1-B Material sampling bias | A | absent | No variant in [the forward shader](../../shaders/forward.wgsl.ts). |
| U1-1 Single-sample main camera and benchmark adapter | A | absent | [Canvas views](../../src/render/view-plan.ts) keep a temporal scale of 1. |
| U1-2 Motion and jitter reuse | A | partial | [Motion passes](../../src/render/taa-frame.ts) exist without mapping between two output scales. |
| U1-3 Accumulation | A | partial | [The resolve](../../shaders/taa.wgsl.ts) clips colour; no thin-feature tracking or confidence. |
| U1-4 Output-size history and pass order | A | partial | The resolve runs [before DoF and bloom](../../src/render/post-chain.ts) at render size. |
| U2-1 Reactive mask | A | absent | No mask in [the forward pass](../../src/render/forward-pass.ts). |
| U2-2 Independent histories | A | partial | [Views](../../src/render/views-webgpu.ts) keep TAA histories apart; the new mode does not exist. |
| U2-3 Dynamic resolution | A | partial | [The controller](../../src/render/post-dynres.ts) works, but history restarts on a scale change. |
| U2-4 Fallback with a reported reason | A | absent | [Statistics](../../src/render/stats.ts) report no mode or reason. |
| U2-5 Memory budget | A | partial | [Targets](../../src/render/targets.ts) are tracked; no 1080p and 4K peak record for two views. |

## C1

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| C1-1 Cluster motion and depth under reconstruction | A | partial | [Cluster draws](../../src/render/cluster-draws.ts) feed the velocity pass; no level switch at 50% scale is tested. |
| C1-2 Streaming by group | A | partial | [The stream](../../src/cluster-lod/stream.ts) switches whole levels; there is no resident group table. |
| C1-3 100 million triangles and terrain | A | partial | [0.8.0 records](cluster-gi-0.8.0.md) are preliminary and need a repeat. |

## V1, V2 and V3

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| V1-1 Hierarchy | independent | absent | [Static chunks](../../src/render/static-world.ts) are culled in a flat loop. |
| V1-2 Conservative bounds | independent | partial | [Displacement padding](../../src/render/dynamic-draws.ts) exists; no jitter margin or equivalence test. |
| V1-3 Size and distance cutoffs | independent | partial | [App-level LOD](../../src/scene/lod.ts) has hysteresis; the renderer has no option. |
| V1-4 Separate lists per view | independent | partial | Each [view](../../src/render/views-webgpu.ts) culls itself; no test under a hierarchy. |
| V2-1 Indirect draws | independent | absent | Only a [benchmark pilot](../../bench/cluster-lod/gpu/pool.ts). |
| V2-2 Two-phase culling | independent | absent | No early depth phase in [the forward pass](../../src/render/forward-pass.ts). |
| V2-3 Screen-rectangle test | independent | partial | A [CPU version](../../src/cluster-lod/visibility.ts) covers clusters and authored quads. |
| V2-4 Occluder admission | independent | absent | No routing rules in [the variants](../../src/render/forward-variants.ts). |
| V2-5 Fault tests | independent | absent | None of the [six scenarios](plan-0.9.0.md#v2-webgpu-occlusion-and-submission) exists. |
| V3-1 Cone culling | independent | absent | No cones in [cluster draws](../../src/render/cluster-draws.ts). |
| V3-2 HLOD | independent | absent | No district proxies in [`src/cluster-lod`](../../src/cluster-lod/visibility.ts). |
| V3-3 Shadow LOD | independent | absent | The [caster cache](../../src/render/shadow-frame.ts) is the control. |
| V3-4 Rooms, portals and terrain | independent | absent | No connectivity or horizon test ([plan](plan-0.9.0.md#v3-conditional-work-for-large-scenes)). |
| V3-5 Software occlusion and precomputed visibility for WebGL 2 | none | deferred | [Follow-ups](plan-0.9.0.md#v3-conditional-work-for-large-scenes) if measurements justify them. |

## M2

| Item | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| M2-1 `city100k` and `interior` tracks | A | absent | Not in [`examples`](../../examples/flight-check/README.md) or `bench`. |
| M2-2 `openfield`, `forest1m` and `mountains` tracks | A | absent | Not in [`bench`](../../bench/README.md) or the examples. |
| M2-3 Flight and Confluence tracks | A | partial | [Flight](../../examples/flight-check/README.md) and [Confluence](../../examples/confluence-check/README.md) exist; no M2 run. |
| M2-4 Developer tools off and recording overhead | A | absent | Needs `zorzajs/devtools`; see [the check](plan-0.9.0-performance.md#release-checks). |
| M2-5 Developer tools trust and delivery | A | absent | Needs a trace format, a budget schema and an example ([check](plan-0.9.0-performance.md#release-checks)). |
| M2-6 Upscaler comparison | A | absent | Needs U1 and the pinned reference adapter ([criteria](plan-0.9.0.md#proposed-acceptance-criteria)). |
| M2-7 Visibility correctness | independent | absent | Needs V2 ([criteria](plan-0.9.0.md#proposed-acceptance-criteria)). |
| M2-8 Visibility cost | independent | absent | Needs V2 ([criteria](plan-0.9.0.md#proposed-acceptance-criteria)). |
| M2-9 Reconstruction quality | A | absent | [The rail comparison](../../test/render/flight-rail-compare.ts) is a starting control. |
| M2-10 Reconstruction cost | A | absent | Needs U1 ([criteria](plan-0.9.0.md#proposed-acceptance-criteria)). |
| M2-11 Measurement quality | A | partial | [The gate](../../tools/bench/gate.ts) pairs runs; the Apple Metal half is open. |
| M2-12 Compatibility and published record | A | absent | Runs last, on the finished features ([criteria](plan-0.9.0.md#proposed-acceptance-criteria)). |

## Experiments

| Experiment | Priority | State | Proof or gap |
| --- | --- | --- | --- |
| X1 Four UV sets and per-texture samplers (0.8.4) | C | absent | [The packer](../../src/pack/materials.ts) rejects UV sets above 1. |
| X2 CSS 3D elements (0.8.5) | C | absent | [HTML labels](../../src/ui/labels-3d.ts) are the control. |
| X3 Typed shader graph (0.8.6) | C | absent | [The WGSL subset](../../src/gpu/hooks/wgsl-subset.ts) is the target. |
| X4 Route finding for one NPC (0.8.7) | C | absent | [The character controller](../../src/physics/character.ts) takes waypoints. |
| X5 WebXR sessions (0.8.7) | C | absent | No XR code ([plan](plan-0.9.0-3d.md#c--experiments-and-decisions-by-090)). |
| X6 Gaussian splatting (0.8.8) | C | absent | No splat code ([plan](plan-0.9.0-3d.md#c--experiments-and-decisions-by-090)). |
| X7 GPU meshlets and visibility buffer (0.8.8) | C | absent | Cluster selection runs [on the CPU](../../src/render/cluster-draws.ts). |
| X8 NURBS and Marching Cubes (0.8.9) | C | absent | [Tessellation](../../src/asset/tessellate.ts) has neither. |
| X9 FBX and USD import, USDZ export (0.8.9) | C | absent | No converter ([plan](plan-0.9.0-3d.md#c--experiments-and-decisions-by-090)). |
| X10 Visual editor scope (0.9.0) | C | absent | Needs rows 85-1 and 89-1 ([plan](plan-0.9.0-3d.md#c--experiments-and-decisions-by-090)). |
| T1 Animation throttling | trial | partial | [Invisible instances](../../src/anim/world.ts) only advance their graph; no reduced pose rate. |
| T2 Texture streaming and decoding | trial | partial | [Decoding is asynchronous](../../src/render/texture-decode.ts); there is no mip residency. |
| T3 Resource pooling and frame graph | trial | absent | Overlaps row 86-1 ([trials](plan-0.9.0-performance.md#optimisation-trials)). |
| T4 Adaptive shadow budgets | trial | absent | [Shadows](../../src/render/shadow-frame.ts) cache casters only. |
| T5 Pipeline preparation and instancing audit | trial | partial | [Late compiles](../../src/gpu/pipeline-cache.ts) are counted, without variant or batch-break attribution. |

## Cannot be checked on this host

These checks stay open. No row may count them as passed.

| Check | What waits for it |
| --- | --- |
| Apple Metal | M2-11, which names it, and the rail gate in [flight history](../../examples/flight-check/history.ts), which runs on Apple only |
| Safari, on macOS or iOS | Every new feature's behaviour there |
| Phones | Sampler and memory limits, touch input in row 85-3 and frame cost on tile-based GPUs |

## Reported by users

| Report | What is known | State |
| --- | --- | --- |
| WebGL 2 fails on a phone browser | It reported `MAX_TEXTURE_IMAGE_UNITS` 13; the engine [asked every context for 16](../../src/render/gl/renderer.ts) at creation. | Fix in progress |

The reason for the value 13 is not established.
