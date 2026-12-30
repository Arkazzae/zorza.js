# Release record 0.9.0

The checks of commit `35217949`, written by [release-record.ts](../../tools/release-record.ts) from
the [ledger](status-0.9.0.md), a GPU page pass and the linked tests.

## How to read it

A row passes when it is done and every linked test and check page passed. A test covers both backends without a
browser. "Evaluated" is a study or a measurement, proven by the document it links. "No fixture" means the
evidence is in the ledger and not in a test, a page or such a document.

## What the pages ran on

- Revision of the pages: `c3303c20`, `efe5e74e`.
- Browser: Chrome/156.0.8078.4, Chrome/158.0.8127.88, Chrome/159.0.8154.113.
- WebGPU adapter: apple, nvidia lovelace. WebGL 2 reports none.
- Backends: auto, webgl2, webgpu.
- Page size in CSS pixels, with its device pixel ratio: 1920×1080 at 1, 384×288 at 1.
- Page runs with GPU validation errors: none.

## Results by feature

| Feature | Priority | Result | WebGPU | WebGL 2 | Fixtures |
| --- | --- | --- | --- | --- | --- |
| 82-1 Two-scene fixture and loss report | A | pass | pass | pass | authored |
| 82-2 Scenes, node IDs, cameras, lights, extras | A | pass | pass | pass | authored-view |
| 82-3 Optional scene metadata in the pack | A | pass | pass | pass | legacy-pack |
| 82-4 `KHR_node_visibility` | A | pass | pass | pass | authored-visibility |
| 82-5 Variant mappings on import | B | pass | pass | pass | material-variants |
| 82-6 JSON glTF with external resources | B | pass | pass | pass | gltf |
| 82-7 Measure imported instances | B+ | evaluated | no fixture | no fixture | status-0.8.2.md |
| 83-1 Groups | A | pass | pass | pass | groups |
| 83-2 Pick rigid parts and `addMany` instances | A | pass | pass | pass | pick-parts, mesh-picking-engine |
| 83-3 Source index of an imported copy | A | pass | pass | pass | pick-parts |
| 83-4 Shared geometry on GLB import | B+ | pass | pass | pass | shared-geometry-check, shared-geometry |
| 83-5 Tag queries | B | pass | pass | pass | groups |
| 83-6 Prefabs | B | pass | pass | pass | prefabs |
| 83-7 Sorted hits and deforming meshes | B | pass | pass | pass | pick-sorted-posed |
| 84-1 Live PBR edits | A | pass | pass | pass | material-edit-check, material-live |
| 84-2 Separate AO map | A | pass | pass | pass | material-states-check, separate-occlusion |
| 84-3 Select and reset material variants | B | pass | pass | pass | variants-check, variants |
| 84-4 Typed property tracks | B | pass | pass | pass | asset-tracks-check, property-tracks, property-teardown |
| 84-5 Directional 2D blending | B | pass | pass | pass | blend2d |
| 84-6 Bump import | B | pass | pass | pass | bump-check |
| 84-7 AVIF import | B | pass | pass | pass | asset-tracks-check, avif |
| 84-8 Material render states | B | pass | pass | pass | alpha-hash |
| 85-1 Rectangle selection and gizmo | A | pass | pass | pass | gizmo-check, gizmo, selection-rect |
| 85-2 Grid, axes, bounds, frustum and cone guides | A | pass | pass | pass | guides-check, guides |
| 85-3 2D menu controls | B | pass | pass | pass | menu-check |
| 85-4 Automatic 2D layout | B | pass | pass | pass | menu-check |
| 85-5 UI localisation | B | pass | pass | pass | menu-check, locale |
| 85-6 Skeleton, normal and edge helpers | B | pass | pass | pass | guides |
| 85-7 Flight, map and arcball controls | B | pass | pass | pass | controls |
| 85-8 Projected decals | B | pass | pass | pass | geometry-tools |
| 85-9 Rounded boxes | B | pass | pass | pass | geometry-tools |
| 86-1 Ordered pass chain | A | pass | pass | pass | pass-chain-check, screen-chain, screen-chain-teardown |
| 86-2 Water with contact lighting | A | pass | pass | pass | pass-chain-check |
| 86-3 Selection mask and outline | A | pass | pass | pass | outline-check |
| 86-4 Video uploads | B | pass | pass | pass | video-texture-check |
| 86-5 Typed 3D and array textures | B | pass | pass | pass | typed-texture-check, typed-textures |
| 86-6 Asynchronous target readback | B | pass | pass | pass | readback-check |
| 87-1 Screen-space reflections | A | pass | pass | pass | screen-effects-check |
| 87-2 Water reflections selectable on their own | A | pass | pass | pass | pass-chain-check, water-check |
| 87-3 GTAO with a world radius | A | pass | pass | pass | screen-effects-check |
| 87-4 FXAA | A | pass | pass | pass | antialias-check |
| 87-5 SSAO evaluation | B | evaluated | no fixture | no fixture | screen-space.md |
| 87-6 SMAA | B | pass | pass | pass | antialias-check |
| 87-7 Motion blur | B | pass | pass | pass | antialias-check |
| 87-8 SSGI test | B | evaluated | no fixture | no fixture | screen-space.md |
| 87-9 Texture background | B | pass | pass | pass | background-check, background |
| 87-10 Six-face camera | B | pass | pass | pass | cube-capture-check, cube-capture |
| 87-11 Stereo camera pair | B | pass | pass | pass | stereo-check |
| 88-1 `KHR_materials_sheen` | A | pass | pass | pass | lobes-check |
| 88-2 `KHR_materials_anisotropy` | A | pass | pass | pass | lobes-check |
| 88-3 `KHR_materials_iridescence` | A | pass | pass | pass | lobes-check |
| 88-4 `KHR_materials_diffuse_roughness` | A | pass | pass | pass | lobes-check |
| 88-5 Rectangular area lights | B | pass | pass | pass | lights-check, area |
| 88-6 IES spot profiles | B | pass | pass | pass | lights-check, ies |
| 88-7 Projected textures | B | pass | pass | pass | lights-check |
| 88-8 WebGPU compute pass over declared buffers | B | pass | pass | pass | compute-check, compute |
| 89-1 Versioned JSON scene snapshot | A | pass | pass | pass | snapshot-check, snapshot, subtree, check |
| 89-2 Static glTF and GLB export | A | pass | pass | pass | gltf-export, gltf-reimport |
| 89-3 Variant choice in snapshots | B | pass | pass | pass | variants |
| 89-4 Tags in snapshots | B | pass | pass | pass | subtree |
| 89-5 OBJ, PLY and STL modules | B | pass | pass | pass | obj, ply-stl |
| 89-6 OpenEXR input | B | pass | pass | pass | exr-environment-check, exr |
| 89-7 SVG paths and TTF glyphs to extrusion | B | pass | pass | pass | text-3d-check, svg, font |
| 90-1 Combined door test, on both backends | A | pass | pass | pass | door-check |
| 90-2 Two-room game example | B | pass | pass | pass | two-rooms-check |
| 90-3 PlayCanvas checks together | B+ and B | pass | pass | pass | additions-check |
| 90-4 Release checks for each version | A | evaluated | no fixture | no fixture | setup-and-testing.md, measurement-tracks.md |
| 90-5 Proposals to revisit: 3D panels, behaviour graphs, navmesh generation, crowds, … | none | deferred | no fixture | no fixture | – |
| M0-1 Camera tracks, captures and a frozen control | A | pass | pass | pass | tracks |
| M1-1 Per-view coordinate record | A | pass | pass | pass | view-record, view-unjitter |
| M1-2 Separate history validity flags | A | pass | pass | pass | temporal-views |
| M1-3 Inspector counters | A | pass | pass | pass | occlusion-check, inputs |
| M1-4 `min` depth rule for occlusion | A | pass | pass | pass | occlusion-check |
| P0-1 Bounded trace ring | A | pass | pass | pass | trace, alloc |
| P0-2 Tracks, marks and per-view GPU time | A | pass | pass | pass | view-timing-check |
| P0-3 Percentiles, worst frame, missed budgets | A | pass | pass | pass | trace |
| P0-4 Pause, export and `zorzajs/devtools` | A | pass | pass | pass | overlay, profile |
| P0-5 First profiler tests | A | pass | pass | pass | trace |
| P0-6 Paired A/B runner | A | pass | pass | pass | ab-experiment |
| P0-7 CI budgets and `perf --budget` | A | pass | pass | pass | ab-verdict |
| P1-1 Frame debugger | A | pass | pass | pass | frame-debugger-check, frame-debugger |
| P1-2 Memory inspector | A | pass | pass | pass | memory-inspector |
| P1-3 Diagnostic overlays | A | pass | pass | pass | diagnostic-views-check, diagnostics |
| P1-4 Analyze Scene | A | pass | pass | pass | analyze-scene-check, advisor |
| P2-1 Frame capture and replay | independent | pass | pass | pass | replay |
| P2-2 Shader inspector | independent | pass | pass | pass | shaders |
| P2-3 Asset analyzer and `analyze` | independent | pass | pass | pass | analyze, analyze |
| P2-4 Regression dashboard | independent | pass | pass | pass | dashboard |
| R1-1 WGSL traversal of the GI records | A | pass | pass | pass | rays-host |
| R1-2 Matching hit rules | A | pass | pass | pass | gpu-rays-check |
| R1-3 Million-ray comparison | A | pass | pass | pass | gpu-rays-check |
| R2-1 Progressive camera image | A | pass | pass | pass | gi-path-check |
| R2-2 GPU lightmaps | A | pass | pass | pass | gi-bake-check |
| R2-3 Live GI probes in compute | A | pass | pass | pass | gi-probe-check |
| R2-4 Cluster proxy evaluation | A | evaluated | no fixture | no fixture | cluster-gi-0.8.0.md |
| U1-0 Depth and motion inputs | A | pass | pass | pass | upscale-check, upscale-math |
| U1-J Jitter phase count | A | pass | pass | pass | upscale-check |
| U1-B Material sampling bias | A | pass | pass | pass | upscale |
| U1-1 Single-sample main camera and benchmark adapter | A | pass | pass | pass | upscale-check |
| U1-2 Motion and jitter reuse | A | pass | pass | pass | upscale-math |
| U1-3 Accumulation | A | pass | pass | pass | upscale-check |
| U1-4 Output-size history and pass order | A | pass | pass | pass | upscale-check |
| U2-1 Reactive mask | A | evaluated | no fixture | no fixture | measurement-tracks.md |
| U2-2 Independent histories | A | pass | pass | pass | upscale-check |
| U2-3 Dynamic resolution | A | pass | pass | pass | dynres, upscale |
| U2-4 Fallback with a reported reason | A | pass | pass | pass | upscale-check, upscale |
| U2-5 Memory budget | A | pass | pass | pass | target-budget |
| C1-1 Cluster motion and depth under reconstruction | A | pass | pass | pass | cluster-motion-check |
| C1-2 Streaming by group | A | pass | pass | pass | cluster-stream-check |
| C1-3 100 million triangles and terrain | A | evaluated | no fixture | no fixture | cluster-gi-0.8.0.md |
| V1-1 Hierarchy | independent | pass | pass | pass | culling-check, cull-tree |
| V1-2 Conservative bounds | independent | pass | pass | pass | cull-scene, hook-bounds |
| V1-3 Size and distance cutoffs | independent | pass | pass | pass | cutoff-fade-check |
| V1-4 Separate lists per view | independent | pass | pass | pass | culling-check, cull-scene |
| V2-1 Indirect draws | independent | pass | pass | pass | occlusion-check, occlusion |
| V2-2 Two-phase culling | independent | pass | pass | pass | occlusion-check, occlusion |
| V2-3 Screen-rectangle test | independent | pass | pass | pass | occlusion-check |
| V2-4 Occluder admission | independent | pass | pass | pass | occlusion |
| V2-5 Fault tests | independent | pass | pass | pass | occlusion-check |
| V3-1 Cone culling | independent | evaluated | no fixture | no fixture | cone-culling.md |
| V3-2 HLOD | independent | evaluated | no fixture | no fixture | hlod.md |
| V3-3 Shadow LOD | independent | pass | pass | pass | shadow-lod-check, caster |
| V3-4 Rooms, portals and terrain | independent | evaluated | no fixture | no fixture | rooms-portals-terrain.md |
| V3-5 Software occlusion and precomputed visibility for WebGL 2 | none | deferred | no fixture | no fixture | – |
| M2-1 `city100k` and `interior` tracks | A | evaluated | no fixture | no fixture | measurement-tracks.md |
| M2-2 `openfield`, `forest1m` and `mountains` tracks | A | evaluated | no fixture | no fixture | measurement-tracks.md |
| M2-3 Flight and Confluence tracks | A | pass | pass | pass | flight-check, confluence-check |
| M2-4 Developer tools off and recording overhead | A | pass | pass | pass | release-checks |
| M2-5 Developer tools trust and delivery | A | pass | pass | pass | devtools-check, profiler-check, release-checks |
| M2-6 Upscaler comparison | A | evaluated | no fixture | no fixture | upscaler-comparison.md |
| M2-7 Visibility correctness | independent | pass | pass | pass | occlusion-check |
| M2-8 Visibility cost | independent | evaluated | no fixture | no fixture | measurement-tracks.md |
| M2-9 Reconstruction quality | A | pass | pass | pass | upscale-check |
| M2-10 Reconstruction cost | A | evaluated | no fixture | no fixture | measurement-tracks.md |
| M2-11 Measurement quality | A | evaluated | no fixture | no fixture | measurement-tracks.md |
| M2-12 Compatibility and published record | A | evaluated | no fixture | no fixture | benchmarks-and-quality.md |
| X1 Four UV sets and per-texture samplers (0.8.4) | C | evaluated | no fixture | no fixture | four-uv-sets.md |
| X2 CSS 3D elements (0.8.5) | C | pass | pass | pass | css3d-check, panels |
| X3 Typed shader graph (0.8.6) | C | evaluated | no fixture | no fixture | shader-graph.md |
| X4 Route finding for one NPC (0.8.7) | C | pass | pass | pass | route-finding-check, navigation |
| X5 WebXR sessions (0.8.7) | C | evaluated | no fixture | no fixture | webxr.md |
| X6 Gaussian splatting (0.8.8) | C | evaluated | no fixture | no fixture | gaussian-splats.md |
| X7 GPU meshlets and visibility buffer (0.8.8) | C | evaluated | no fixture | no fixture | meshlets.md |
| X8 NURBS and Marching Cubes (0.8.9) | C | pass | pass | pass | marching-cubes-check, marching-cubes |
| X9 FBX and USD import, USDZ export (0.8.9) | C | pass | pass | pass | fbx |
| X10 Visual editor scope (0.9.0) | C | evaluated | no fixture | no fixture | editor.md |
| T1 Animation throttling | trial | pass | pass | pass | throttle |
| T2 Texture streaming and decoding | trial | evaluated | no fixture | no fixture | texture-streaming.md |
| T3 Resource pooling and frame graph | trial | evaluated | no fixture | no fixture | resource-pooling.md |
| T4 Adaptive shadow budgets | trial | evaluated | no fixture | no fixture | shadow-budgets.md |
| T5 Pipeline preparation and instancing audit | trial | evaluated | no fixture | no fixture | pipeline-and-batching-audit.md |
| G1 Report refused shadow casters and lift the cap | addition | pass | pass | pass | shadow-casters-check |
| G2 Hand a shadow slot to another light | addition | pass | pass | pass | shadow-slots-check |
| G3 Shadows of local lights in volumes | addition | pass | pass | pass | volume-shadow-check |
| G5 Which light a light hook shades | addition | pass | pass | pass | light-identity-check |
| G6 Compact hook vertex attributes | addition | pass | pass | pass | attribute-format-check |
| G7 Occlusion culling beside a planar mirror | addition | pass | pass | pass | occlusion-check |
| G8 One stream for hooks that share attributes | addition | pass | pass | pass | attribute-format-check, hook-attribute-formats |
| G9 Merge statics that have vertex attributes | addition | pass | pass | pass | edit-attributes |
| G10 Materials and textures shared between packs | addition | pass | pass | pass | library |
| G11 Statics with light masks in a pack | addition | pass | pass | pass | statics |
| G12 Irradiance grids that move | addition | pass | pass | pass | probe-boxes-check, probe-boxes |
| G13 Vertex attributes in scene edits | addition | pass | pass | pass | edit-attributes |
| G15 Change a view's mask and keep its history | addition | pass | pass | pass | view-mask-check |
| G16 `editable` in the type of scene textures | addition | pass | pass | pass | edits |
| G17 Occlusion culling of hooked statics and editable scenes | addition | pass | pass | pass | occlusion-check |
| G18 Upscaling of a canvas view | addition | pass | pass | pass | upscale-check |
| G19 A smaller directory in packs | addition | pass | pass | pass | pack-toc-compression |
| G20 Shadows of materials with a surface hook | addition | pass | pass | pass | hook-shadow-check |
| G21 Near plane and biases of a live shadow | addition | pass | pass | pass | shadow-slots-check |
| G22 Unpacking off the page's thread | addition | pass | pass | pass | fetch-pack-check, fetch-pack |
| G23 Edit slices of merged statics | addition | pass | pass | pass | edit-slice |
| G24 Dynamic resolution while a level loads | addition | pass | pass | pass | dynres |
| G25 A tier with single settings changed | addition | pass | pass | pass | knobs-check |
| G26 One neutral colour table for the engine | addition | pass | pass | pass | views |
| G27 A game's own film curve | addition | pass | pass | pass | tone-check |
| G28 Strength of automatic exposure | addition | pass | pass | pass | tone-check |
| G29 A clip plane for a camera view | addition | pass | pass | pass | view-clip-check |
| G30 Particles in scenes with several views | addition | pass | pass | pass | views-particles-check |
| G31 Edits that add hooks with 3D or array textures | addition | pass | pass | pass | edit-sources-check |
| G32 Edits that add materials reading a view target | addition | pass | pass | pass | edit-sources-check |
| G33 Volume-faded statics in scene edits | addition | pass | pass | pass | add-volume-check |
| G34 Sun beams in deep volumes | addition | pass | pass | pass | volume-shadow-check |
| G35 Lights with a size | addition | pass | pass | pass | volume-light-check |
| G36 Lights a volume takes | addition | pass | pass | pass | volume-light-check |
| G37 Clear air before the eye | addition | pass | pass | pass | volume-light-check |
| G38 A screen pass before the volumes | addition | pass | pass | pass | before-volumes-check |
| G39 `surfaceFrame` hooks with `volumeFade` on WebGL 2 | addition | pass | pass | pass | add-volume-check, volume-glass-glsl |
| G40 WebGL 2 GPU time | addition | pass | pass | pass | cluster-lamps-check |
| G41 A first-person layer in the world's light | addition | pass | pass | pass | first-person-check |
| G42 Values from a surface hook to its light hook | addition | pass | pass | pass | hook-surface-outputs |
| G43 Light channels of a live instance | addition | pass | pass | pass | instance-live-draw |
| G44 Depth bias of a material | addition | pass | pass | pass | depth-bias-check, depth-bias |
| G45 A live fluid simulation | addition | pass | pass | pass | compute-volume-check, compute-textures, screen-last |
| G46 Scene depth in a material hook | addition | pass | pass | pass | scene-depth-check, hook-scene-depth |
| G47 Emitters shown to chosen views | addition | pass | pass | pass | views-particles-check |
| G48 Culling while a world loads | addition | pass | pass | pass | occlusion-check |
| G49 A pixel that is not a number | addition | pass | pass | pass | history-check |
| G51 A volume that is a function | addition | pass | pass | pass | volume-hook-check, volume-hooks |
| G52 Lamps on particles | addition | pass | pass | pass | particle-lights-check, particle-lamps |
| G53 Decals on the live world | addition | pass | pass | pass | decals-check |
| G54 Several waters | addition | pass | pass | pass | water-check |
| G55 Which lamps cast shadows | addition | pass | pass | pass | shadow-director-check |
| G56 Cloth | addition | pass | pass | pass | cloth-check, solver, draw |
| G57 Sound in rooms | addition | pass | pass | pass | sound-rooms-check |
| G58 Instance fields with per-axis scale | addition | pass | pass | pass | instance-stretch-check, stretch-fields |
| G59 A camera view without the volumes | addition | pass | pass | pass | view-clip-check |
| G60 A fourth value from a screen pass | addition | pass | pass | pass | pass-chain-check |
| G61 Picking in large edited worlds | addition | pass | pass | pass | pick-tree |
| G62 First culled frame of a view | addition | pass | pass | pass | occlusion |
| G63 Sun shadows on particles | addition | evaluated | no fixture | no fixture | measurement-tracks.md |
| G64 One `uv` for vertex and surface hooks | addition | pass | pass | pass | hook-render-check |
| G65 Picking trees of an edit | addition | pass | pass | pass | edit-pick-slices |
| G66 A screen pass that rests | addition | pass | pass | pass | pass-chain-check, screen-rest |
| G67 Depth in a clipped view | addition | pass | pass | pass | view-clip-check, view-clip-depth |
| G68 A cut-out made in a hook, in the shadow | addition | deferred | no fixture | no fixture | – |
| G69 Edits behind a loading screen | addition | pass | pass | pass | edit-publish |
| G70 Lamps of volumes and particles on WebGL 2 | addition | pass | pass | pass | cluster-lamps-check |
| G71 Statics far from their own origin on WebGL 2 | addition | pass | pass | pass | static-centre-check |
| G72 Shadow views that nothing moved touches | addition | pass | pass | pass | shadow-touched |
| G73 Fine cloth and contact between folds | addition | pass | pass | pass | cloth-folds-check, split-scene, simulation |
| G74 A first-person layer for each view | addition | pass | pass | pass | first-person-check |
| G75 Hook values of their own for each view | addition | pass | pass | pass | view-values-check |
| G76 Exposure and picture of their own for each view | addition | pass | pass | pass | view-values |
| G77 Materials and meshes that a level streams in | addition | pass | pass | pass | material-pairs, edit-meshes |
| G78 Shadow director for several cameras | addition | pass | pass | pass | shadow-director |
| G79 A listener for each player | addition | pass | pass | pass | listeners-check |
| G80 Soft particles without multisampling | addition | pass | pass | pass | soft-particles-check |
| G81 Meshes that share one grid of positions | addition | pass | pass | pass | position-step-check |
| G82 A lamp with another fall-off | addition | pass | pass | pass | lights-check, decay |
| G83 Shadows of the first-person layer's own | addition | pass | pass | pass | first-person-check |
| G84 Faint shadows from thin curtains | addition | pass | pass | pass | thin-shadow-check |
| G85 Block encoder that compiles sooner | addition | pass | pass | pass | compress-check |
| P1 Many colliders removed at once | addition | pass | pass | pass | remove-colliders |
| P2 Many meshes replaced in one edit | addition | pass | pass | pass | edit-replace-copies |
| P3 Hidden from the camera, still casting | addition | pass | pass | pass | view-mask-check, camera-mask |
| P4 Cheaper steps with falling rubble | addition | pass | pass | pass | look-ahead |
| S1 Hulls with an outside origin on meshes | addition | pass | pass | pass | hull-origin |
| S2 Sleep on an uneven triangle mesh | addition | pass | pass | pass | mesh-rest |
| S3 Ambient and reflection outputs of a surface hook | addition | pass | pass | pass | surface-output-check |
| S4 Ambient light of volumes in rooms | addition | pass | pass | pass | volume-ambient-check |
| S5 Instance fields with per-axis scale | addition | pass | pass | pass | instance-stretch-check |
| S6 Hooks on additive materials | addition | pass | pass | pass | surface-output-check |
| S7 Alpha to coverage for masks | addition | pass | pass | pass | coverage-check |
| S8 First-person layer | addition | pass | pass | pass | first-person-check, first-person |
| S9 Textures the tier must not shrink | addition | pass | pass | pass | texture-resize |
| S10 Turned probe boxes, one for each room | addition | pass | pass | pass | probe-boxes-check, probe-boxes |
| S11 Box reflection probes for many rooms | addition | pass | pass | pass | reflection-probes-check |
| S12 Textures and parameters all hooks share | addition | pass | pass | pass | hook-shared-check |
| S13 Light hooks on unlit materials | addition | pass | pass | pass | hook-light |
| S14 Volumes added to a live scene | addition | pass | pass | pass | add-volume-check |
| S15 Distance curves and filters for each sound | addition | pass | pass | pass | sound-rooms-check, rooms |
| S16 One-way links and costs in route finding | addition | pass | pass | pass | links-and-costs |
| S17 Clips that are already differences | addition | pass | pass | pass | additive-clip |
| S18 A game's own tone curve, and Vite's dev server | addition | pass | pass | pass | tone-check, tone |

## Deferrals and known limits

- **90-5** (deferred): Listed for after 0.9.0.
- **V3-5** (deferred): Follow-ups if measurements justify them.
- **G68** (deferred): The shadow tests the alpha of `colorTexture`, not a hook's, as the manual says. Workaround: give the material the picture too.
- Physical Macs: Sustained GPU timings on a physical device. The hosted Mac exposed no timestamp queries.
- Safari, on macOS or iOS: Every new feature's behaviour there
- Phones: Sampler and memory limits, touch input in row 85-3 and frame cost on tile-based GPUs
- WebGL 2 fails on a phone browser: It reported 13 `MAX_TEXTURE_IMAGE_UNITS`; the engine needed 16. It now starts from 6 and drops optional maps in order, checked in desktop Chrome at 13.: Fixed on `dev`; not yet run on the phone

## Failed check pages

None.

## Startup bytes

Bytes of what a Vite build of an entry page loads, against the ceilings 0.8.2 was held to. A "ceiling" figure is
the committed limit, which the package check holds the build at or under.

| Page | Minified | Against 0.8.2 | Brotli | Against 0.8.2 | Figure |
| --- | --- | --- | --- | --- | --- |
| start, `createEngine`, webgpu | 323,196 | −41,700 | 108,406 | −13,524 | measured |
| start, `createEngine`, webgl2 | 205,066 | −24,491 | 74,747 | −7,881 | measured |
| start, `createEngine2D`, webgpu | 52,266 | −1,056 | 21,061 | −288 | measured |
| start, `createEngine2D`, webgl2 | 50,171 | −1,066 | 19,696 | −76 | measured |
| first frame, scene, webgpu | 377,400 | −19,232 | 127,613 | −6,328 | measured |
| first frame, scene, webgl2 | 313,666 | −14,799 | 112,768 | −4,135 | measured |
| first frame, png, webgpu | 380,062 | −19,106 | 128,892 | −6,243 | measured |
| first frame, png, webgl2 | 316,862 | −14,721 | 114,274 | −4,072 | measured |
| first frame, blocks, webgpu | 385,421 | −18,912 | 130,983 | −6,205 | measured |
| first frame, blocks, webgl2 | 322,221 | −14,527 | 116,365 | −4,034 | measured |
| first frame, taa, webgpu | 417,777 | −11,464 | 140,675 | −3,548 | measured |
| first frame, taa, webgl2 | 347,056 | −7,746 | 124,192 | −1,686 | measured |
| first frame, screen-depth, webgpu | 435,599 | −61,230 | 147,554 | −20,511 | measured |
| first frame, screen-depth, webgl2 | 385,467 | −75,558 | 137,371 | −24,136 | measured |
| first frame, gi, webgpu | 387,640 | −18,171 | 131,874 | −5,893 | measured |
| first frame, gi, webgl2 | 325,222 | −13,795 | 117,657 | −3,708 | measured |
| first frame, pack, webgpu | 415,332 | −14,582 | 139,515 | −4,357 | measured |
| first frame, pack, webgl2 | 352,189 | −10,176 | 124,846 | −2,184 | measured |
| first frame, pack-variants, webgpu | 420,546 | −14,388 | 141,531 | −4,315 | measured |
| first frame, pack-variants, webgl2 | 357,403 | −9,982 | 126,862 | −2,142 | measured |
| first frame, gi-bake, webgpu | 433,728 | −15,734 | 148,420 | −4,996 | measured |
| first frame, gi-bake, webgl2 | 371,333 | −11,370 | 134,231 | −2,748 | measured |
| first frame, sprite-2d, webgpu | 52,717 | −1,052 | 21,219 | −284 | measured |
| first frame, sprite-2d, webgl2 | 50,614 | −1,066 | 19,844 | −84 | measured |

## API examples

59 of 59 entries have a code example in the reference or a guide.

| Entry | Example |
| --- | --- |
| `zorzajs` | [camera-and-views](../reference/api/camera-and-views.md) |
| `zorzajs/2d` | [2d](../reference/api/2d.md) |
| `zorzajs/anim` | [modules](../reference/api/modules.md) |
| `zorzajs/audio` | [modules](../reference/api/modules.md) |
| `zorzajs/audio/raw` | [modules](../reference/api/modules.md) |
| `zorzajs/input` | [devtools](../reference/api/devtools.md) |
| `zorzajs/input/raw` | [input](../guides/input.md) |
| `zorzajs/physics` | [physics](../reference/api/physics.md) |
| `zorzajs/physics2d` | [physics2d](../reference/api/physics2d.md) |
| `zorzajs/navigation` | [navigation](../reference/api/navigation.md) |
| `zorzajs/cloth` | [cloth](../reference/api/cloth.md) |
| `zorzajs/asset` | [packer](../reference/api/packer.md) |
| `zorzajs/fetch-pack` | [pack-reader](../reference/api/pack-reader.md) |
| `zorzajs/fetch-pack/worker` | [pack-reader](../reference/api/pack-reader.md) |
| `zorzajs/geometry` | [content-and-geometry](../reference/api/content-and-geometry.md) |
| `zorzajs/marching-cubes` | [marching-cubes](../reference/api/marching-cubes.md) |
| `zorzajs/wireframe` | [wireframe](../reference/api/wireframe.md) |
| `zorzajs/controls` | [controls](../reference/api/controls.md) |
| `zorzajs/background` | [background](../reference/api/background.md) |
| `zorzajs/decals` | [decals](../reference/api/decals.md) |
| `zorzajs/upscale` | [upscale](../reference/api/upscale.md) |
| `zorzajs/tone` | [tone](../reference/api/tone.md) |
| `zorzajs/water` | [water](../reference/api/water.md) |
| `zorzajs/capture` | [capture](../reference/api/capture.md) |
| `zorzajs/editing` | [editing](../reference/api/editing.md) |
| `zorzajs/prefabs` | [prefabs](../reference/api/prefabs.md) |
| `zorzajs/shadow-slots` | [shadow-slots](../reference/api/shadow-slots.md) |
| `zorzajs/variants` | [variants](../reference/api/variants.md) |
| `zorzajs/volumes` | [volumes-and-atmosphere](../reference/api/volumes-and-atmosphere.md) |
| `zorzajs/volume-hooks` | [volume-hooks](../reference/api/volume-hooks.md) |
| `zorzajs/exchange` | [exchange](../reference/api/exchange.md) |
| `zorzajs/css3d` | [css3d](../reference/api/css3d.md) |
| `zorzajs/snapshot` | [snapshot](../reference/api/snapshot.md) |
| `zorzajs/exr` | [lights-and-shadows](../guides/lights-and-shadows.md) |
| `zorzajs/svg` | [geometry-in-code](../guides/geometry-in-code.md) |
| `zorzajs/font` | [geometry-in-code](../guides/geometry-in-code.md) |
| `zorzajs/core` | [modules](../reference/api/modules.md) |
| `zorzajs/cluster-lod` | [cluster-lod](../reference/api/cluster-lod.md) |
| `zorzajs/gi` | [gi-gpu](../reference/api/gi-gpu.md) |
| `zorzajs/gi/gpu` | [gi-gpu](../reference/api/gi-gpu.md) |
| `zorzajs/gi/rays` | [gi-rays](../reference/api/gi-rays.md) |
| `zorzajs/gi/worker` | [global-illumination](../guides/global-illumination.md) |
| `zorzajs/pack` | [packer](../reference/api/packer.md) |
| `zorzajs/pack/worker` | [packer](../reference/api/packer.md) |
| `zorzajs/pack/analyze` | [analyzer](../reference/api/analyzer.md) |
| `zorzajs/materials` | [camera-and-views](../reference/api/camera-and-views.md) |
| `zorzajs/ui` | [ui](../reference/api/ui.md) |
| `zorzajs/devtools` | [devtools](../reference/api/devtools.md) |
| `zorzajs/screen-effects` | [screen-effects](../reference/api/screen-effects.md) |
| `zorzajs/compute` | [compute](../reference/api/compute.md) |
| `zorzajs/video` | [video](../reference/api/video.md) |
| `zorzajs/readback` | [readback](../reference/api/readback.md) |
| `zorzajs/lights` | [lights](../reference/api/lights.md) |
| `zorzajs/texels` | [texels](../reference/api/texels.md) |
| `zorzajs/occlusion` | [occlusion](../reference/api/occlusion.md) |
| `zorzajs/pass-times` | [pass-times](../reference/api/pass-times.md) |
| `zorzajs/probe-boxes` | [probe-boxes](../reference/api/probe-boxes.md) |
| `zorzajs/first-person` | [first-person](../reference/api/first-person.md) |
| `zorzajs/reflection-probes` | [reflection-probes](../reference/api/reflection-probes.md) |

## Quiet-machine numbers

<!-- quiet-machine begin -->
The [measurement tracks](measurement-tracks.md#timing-all-five-tracks) compare nine variants over five rounds per scene on WebGPU. The RTX 4070 SUPER held P0 for at least 90% of clock samples in each of 225 accepted windows. These short runs cover bursts. See the separate candidate measurements on [Apple Metal](measurement-tracks.md#candidate-repeat-on-apple) and the [RTX 4070 SUPER](measurement-tracks.md#candidate-measurements-on-the-rtx-4070-super).

- [Depth](measurement-tracks.md#five-track-visibility-and-reconstruction-checks) matched with and without visibility culling on all five tracks at 1× and 4× MSAA, including the first frame after a reveal.
- Hi-Z changed GPU time by −13.7% in the city, +8.4% indoors and +0.3% on open terrain. The last result is inconclusive. The city and interior missed the −30% target. Hi-Z stays opt-in.
- At ⅔ scale the [gallery and rotunda](measurement-tracks.md#gallery-and-rotunda) saved 37.84% and 47.25% of GPU time at 1080p with 48 lights. Recovery took seven and six frames. Upscaling alone cost time on four of the five other tracks. It stays opt-in.
- [Image comparison](benchmarks-and-quality.md#090-image-comparison) preserved 51 of 51 verdicts against 0.8.2 on both backends. [Frames with the features off](benchmarks-and-quality.md#frames-with-both-options-off) kept the same pass and resource counts.
- [Twenty small sheets](benchmarks-and-quality.md#cloth-step-cost) took 0.640 ms per tick against 0.753 ms with the earlier solver. Fast folds can still cross.

### Scope of the checks

The [release check](setup-and-testing.md#write-the-release-record) compared the engine, shaders, examples and browser tools used for these pages with the candidate. The Linux pages ran at `efe5e74ef`. The [eight Apple cases](https://github.com/Arkazzae/zorza.js/actions/runs/52814160359) ran at `c3303c20e`. Chrome for Testing ran on an RTX 4070 SUPER under Linux and on an Apple M1 (Virtual) under macOS 26. The Apple adapter reported no fallback.

The package at `0ee4dfe00` passed 59 checks. Later changes affected checks, examples, benchmarks and documentation. The full Node test run with the pack fixture and garbage collection enabled passed 7,733 tests, skipped one WebGL 2 video case and failed none. The shader check validated 99 WGSL modules and compiled and linked 38 GLSL ES programs.

### GPU page coverage

All 392 [planned cases](../../tools/gpu-pass-cases.ts) passed over 300 frames each, including both origins for the two pages that exercise origin policy. The report uses the last result for each case ID and backend. Across 117,600 measured frames, no page reported GPU validation errors. The last column counts cases that expose a late compilation counter. Every reported counter was zero.

| Backend choice | Passed | Median heap change in bytes | With late compilation counter |
| --- | ---: | ---: | ---: |
| WebGPU | 191 | −292 | 33 |
| WebGL 2 | 187 | −424 | 34 |
| Page chooses | 14 | −1,028 | 2 |

The WebGPU flight quality page exceeded its 120-second startup limit during a concurrent run. In isolation it passed 19 of 19 checks within the same limit on the RTX. Both Apple backends also passed. The history page lost its WebGPU devices during an earlier run. The final Linux run passed all 28 checks.

Median heap change across pages cannot establish that an individual scene allocates nothing. Of the 392 cases, 177 ended above their starting heap. The largest change was 591,002 bytes in the WebGPU weather map. The [900-frame traces](benchmarks-and-quality.md#candidate-heap-traces) held ArrayBuffer storage flat. See also the [earlier heap snapshots](benchmarks-and-quality.md#retained-memory-in-skinned200).

### First visible frame under load

The [hooked flag scene](../../examples/hook-first-frame/main.ts) measures from the first `engine.frame` call through synchronous canvas readback. The 60 Hz limit is 16.67 ms. In the isolated candidate run, Chrome 158 with ANGLE on Vulkan took 15.0 ms including 4.1 ms of CPU work. The median warmed frame took 1.6 ms. The run used the performance cores of the Core i7-12700K. The first image matched a warmed repeat, the flags cast shadows and there were no late compiles.

Earlier launches at `3c893e7c1` on this shared machine show how much load matters. The first group run with ANGLE on GL took 108.6 ms while other applications also used the GPU. Each row below gives every launch in a separate series.

| Chrome with ANGLE on Vulkan | First frame in five launches, ms | Within limit |
| --- | --- | ---: |
| 156 under load | 18.2, 24.0, 24.1, 26.1, 17.5 | 0/5 |
| 158 under varying load | 21.8, 24.8, 14.8, 16.2, 21.7 | 2/5 |
| 158 after three low GPU samples | 17.4, 15.2, 14.9, 23.1, 16.5 | 3/5 |

A single passing frame gives no guarantee under concurrent GPU load. See the [Linux browser settings](gpu-testing.md) to reproduce the case.

### Hardware limits

The RTX exposes neither native ASTC nor native ETC2 in these browsers. The [Apple runner](measurement-tracks.md#texture-formats-and-temporal-reconstruction) sampled both formats on both backends and passed the Apple rail checks at all three scales. The Linux [compressed texture page](../../examples/compressed-check/index.html) also checked the PNG fallback. No part of this run verifies Safari, mobile GPU limits or the speed of a physical Mac.

### Reproduce the fallback check

After building the examples, run the following for each backend. Use the same browser and adapter for both families.

```sh
node bench/gen/compressed-check.ts dist/examples/compressed-check
for backend in webgpu webgl2; do
  for family in astc etc2; do
    node tools/shot.ts --page examples/compressed-check/index.html --url-params "backend=$backend&family=$family&fallback=1" --frames 300 --mode opaque --timeout 180
  done
done
```
<!-- quiet-machine end -->
