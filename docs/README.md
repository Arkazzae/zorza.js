# Documentation

Browse the searchable documentation, examples, and live playground at **[zorzajs.vercel.app](https://zorzajs.vercel.app/docs/)**.

The docs are split into four areas: **Start** (setup and tutorials), **Guides** (how to do specific things), **Reference** (exact APIs, flags, and formats), and **Development** (working on the engine).

Examples throughout the guides import from package names (`zorzajs`, `zorzajs/physics`, etc.). If you're writing a page inside this repository's `examples/` folder without a bundler, swap `zorzajs` for `../../src/index.ts` (or `../../src/engine.ts`) and subpaths like `zorzajs/anim` for `../../src/anim/index.ts`.

## Start

| Document | Covers |
| --- | --- |
| [First 2D sprite](guides/2d.md) | Load an image, click it and move it. See [Coming from PixiJS](guides/2d.md#coming-from-pixijs). |
| [3D quick start](start/quick-start.md) | Build a scene by name, turn a crate and load a level. See [Coming from three.js](guides/coming-from-three.md). |
| [Your first game](start/first-game.md) | Walkthrough combining rendering, input, physics, and contact events |
| [Installing](start/installing.md) | npm vs. git installs, subpath exports, TypeScript 5.7.2+, Vite, and Node |
| [Standalone JavaScript](start/standalone.md) | Download a release ZIP, serve it locally and edit `main.js` |
| [Project generator](guides/init.md) | Create a game from one of six templates |
| [0.9.0 release notes](development/release-notes-0.9.0.md) | Large levels with many rooms and lamps, tools for building them, and what changes for a 0.8.2 project |
| [0.8.2 release notes](development/release-notes-0.8.2.md) | Create an app with its first scene and camera, and import cameras, lights and visibility from glTF |
| [0.8.1 release notes](development/release-notes-0.8.1.md) | Cache panels, mask layers, draw paths and check changes to physics replays |
| [0.8.0 release notes](development/release-notes-0.8.0.md) | [Upgrade from 0.7.2](guides/migrating-to-0.8.0.md), control scene objects, load a GLB in the browser and prepare effects for the first frame |
| [0.7.2 release notes](development/release-notes-0.7.2.md) | Upgrade from 0.7.1, pack GLB files in the page, read full error messages in development and opt in to water, weather, dynamic GI and per-view temporal rendering |
| [0.7.1 release notes](development/release-notes-0.7.1.md) | Upgrade from 0.7.0, refine static meshes and opt in to material, lighting and camera features |
| [Conventions](start/conventions.md) | Coordinate system, units, colors, UVs, handles, and frame order |
| [Requirements](start/requirements.md) | Browser WebGPU support, tested environments, and reference budgets |

## Guides

### Rendering and scene

| Guide | Covers |
| --- | --- |
| [Scenes and instances](guides/scenes-and-instances.md) | Statics vs. dynamics, spawning, handles, bulk transforms, scale and mirrors, morphs, UV animation, material swaps, teardown |
| [HTML in the scene](guides/html-in-the-scene.md) | Experimental `zorzajs/css3d`: screens, signs and menus that turn with the camera |
| [Saving a scene](guides/saving-scenes.md) | Snapshots: ids, packed placements, changed assets and what is left out |
| [Selecting and moving objects](guides/editing.md) | `zorzajs/editing`: rectangle selection, outlines and a gizmo that moves, turns and scales |
| [3D picking, points, and lines](guides/picking-and-lines.md) | Triangle picking (`scene.pick`), multi-view picking (`viewAt`, `toOutputPixels`), and 3D point/line sets (`createLines`, `pickLines`) |
| [Runtime scene edits and world streaming](guides/world-streaming-and-edits.md) | Staged `scene.edit()` updates, groups, mutable meshes, editable textures, `createWorldStreamer`, and `packLevel` |
| [Camera views, portals, and temporal rendering](guides/views-portals-and-temporal.md) | Split-screen, view targets, portals, per-view `temporalScale` TAA/upscaling, and camera cuts |
| [Attachments and anchors](guides/attachments-and-anchors.md) | Parent-child hierarchies, joint attachments, and HTML overlay labels |
| [Materials and textures](guides/materials.md) | PBR shading, `MaterialDesc`, alpha/additive modes, samplers, UV animation, glass, hooks, `zorzajs/materials`, custom definitions, glTF packing |
| [Procedural textures](guides/procedural-textures.md) | Canvas, `ImageData`, raw pixel uploads, and `normalMapFromHeight` |
| [Lights and shadows](guides/lights-and-shadows.md) | Point, spot, and directional lights, layers, channels, shadow cascades and cache, clustered lighting |
| [Diffuse global illumination](guides/global-illumination.md) | Bake lightmaps for walls and update indirect light as objects and lights move |
| [Fog](guides/fog.md) | Exponential squared fog, density math, sky opt-out, tone mapping, porting from three.js or Babylon.js |
| [Backgrounds](guides/backgrounds.md) | Screen images, turning skies and background hooks |
| [Decals](guides/decals.md) | Bullet marks, soot, stains and footprints on whatever is hit |
| [Captured environments](guides/captured-environments.md) | Reflections and probes captured from the scene |
| [Water, atmosphere, and volumetric media](guides/water-and-atmosphere.md) | Experimental `zorzajs/water`, depth screen hooks, `createAtmosphere` clouds/weather, and `SceneOptions.volumes` |
| [Particles](guides/particles.md) | GPU billboard kinds, emitters, shapes, ground bounce, soft particles, sorting |
| [Post-processing and quality tiers](guides/post-processing-and-quality.md) | Tone mapping, bloom, DoF, auto exposure, LUTs, dynamic resolution, tier knobs |

### Geometry and assets

| Guide | Covers |
| --- | --- |
| [Geometry in code](guides/geometry-in-code.md) | Three.js-compatible primitives, curves, and multi-part `createModel` trees |
| [Tessellation and height displacement](reference/api/content-and-geometry.md#tessellation-and-height-displacement) | Adaptive subdivision, triangle budgets, height maps and seam handling |
| [Custom meshes](guides/custom-meshes.md) | `buildMesh` and `buildMeshes`, vertex precision, tangents, skinning, splitting above 65,535 vertices |
| [Assets and packs](guides/assets-and-packs.md) | glTF to `.bin` packing, streaming loads, merging packs, skinned bounds |
| [Packing in the browser](guides/packing-in-the-browser.md) | Experimental `zorzajs/pack`: a dropped `.glb` to a model on screen, what differs from the CLI, time and memory |
| [Pack a JSON glTF model](guides/json-gltf.md) | Experimental `glbFromGltf`: a `.gltf` file with separate buffers and images |

### Subsystems and workflows

| Guide | Covers |
| --- | --- |
| [Animation](guides/animation.md) | Skeletons, clips, layered state graphs, morph weights, IK, look-at, spring bones |
| [Audio](guides/audio.md) | Buses, spatial sound, sprites, ducking, snapshots, reverb, music stems, dialogue |
| [Input](guides/input.md) | Actions, keys by name, contexts, rebinding, fixed steps, look helper, orbit camera, touch, picking, replay |
| [Menus](guides/menus.md) | `zorzajs/ui`: buttons, choices and sliders, row and column layout, localised text |
| [Physics](guides/physics.md) | Worlds, fixed stepping, bodies, handles, shapes, filtering, sensors, solver options |
| [Physics: joints, queries, and replays](guides/physics-joints-and-queries.md) | Joints, ray and shape queries, events, CCD, character controller, builders, determinism |
| [2D rendering and physics](guides/2d.md) | Draw sprites and lines, move a group, handle clicks and update a label |
| [Advanced 2D rendering](guides/2d-advanced.md) | Move crowds, draw shapes, update tiled surfaces, write sprite hooks and render a minimap |
| [2D physics](guides/physics2d.md) | Match sprites to bodies, detect sensor crossings, share fixed ticks and restore snapshots |
| [Route finding](guides/navigation.md) | Where a navigation mesh comes from, and a character that walks to a goal (experimental) |
| [Cloth](guides/cloth.md) | Curtains, flags and coats that hang, swing and give way to the player |
| [Coming from three.js](guides/coming-from-three.md) | Class and workflow mapping from three.js |
| [Migrating to 0.9.0](guides/migrating-to-0.9.0.md) | What a project of 0.8.2 can notice: pictures, code, types, packs and replays |
| [Migrating to 0.8.0](guides/migrating-to-0.8.0.md) | The calls of 0.7.2 that changed or moved, module by module, with the calls that replace them |
| [Restrictive embeds](guides/restrictive-embeds.md) | Opaque-origin iframes, strict CSP, range-free loading, sandbox testing |
| [Performance rules](guides/performance.md) | Allocation-free update code, per-feature cost model, key stats |
| [Find what makes a frame slow](guides/find-what-makes-a-frame-slow.md) | The performance advisor: timed trials of one change at a time |
| [Troubleshooting](guides/troubleshooting.md) | Common WebGPU, scene, handle, asset, physics, and sandbox errors |

## Reference

| Document | Covers |
| --- | --- |
| [API digest](reference/api-digest.md) | Frequently used signatures and defaults |
| [Error codes](reference/errors.md) | Find the message and source location for an error from the installed package |
| [API reference](reference/api-reference.md) | Signature tables of `zorzajs` and the other entries, page by page under [`reference/api/`](reference/api/engine.md) |
| [Runtime exports](reference/runtime-exports.md) | Every importable JavaScript value by package entry |
| [Engine API](reference/api/engine.md) | `createEngine` and its options, the `Engine` object, support checks, backends and GPU pacing |
| [Scene API](reference/api/scene.md) | The `Scene` object: instances, picking, scene edits, points and lines, groups |
| [Scene options API](reference/api/scene-options.md) | Every option of `createScene`, size and distance cutoffs, fog |
| [Camera, views and labels API](reference/api/camera-and-views.md) | Cameras, orbit and follow controls, camera views, portals and HTML labels |
| [Post-processing API](reference/api/post-processing.md) | `engine.post` and colour LUTs |
| [2D renderer API](reference/api/2d.md) | `zorzajs/2d` cameras, sprites, data textures, palettes, shape batches, tiled updates, bloom and capture |
| [Particles API](reference/api/particles.md) | GPU billboard kinds, emitters, bursts, bounce, and sorting |
| [Physics 3D API](reference/api/physics.md) | `zorzajs/physics` rigid bodies, shapes, joints, queries, CCD, and character controller |
| [Physics 2D API](reference/api/physics2d.md) | `zorzajs/physics2d` XY rigid bodies, sensors, queries, CCD, and snapshots |
| [Navigation API](reference/api/navigation.md) | Experimental `zorzajs/navigation`: navigation meshes, shortest routes and a follower for the character controller |
| [Cloth API](reference/api/cloth.md) | `zorzajs/cloth`: nets of points, capsules and the meshes they drive |
| [Animation, Audio, Input & Core API](reference/api/modules.md) | `zorzajs/anim`, `zorzajs/audio`, `zorzajs/audio/raw`, `zorzajs/input`, `zorzajs/input/raw`, and `zorzajs/core` (including `Stepper`) |
| [Marching Cubes API](reference/api/marching-cubes.md) | `zorzajs/marching-cubes` (experimental): surfaces and editable field chunks |
| [Content and geometry API](reference/api/content-and-geometry.md) | Scene content, `zorzajs/geometry`, `zorzajs/exr`, `zorzajs/svg` and `zorzajs/font` |
| [Camera controls API](reference/api/controls.md) | `zorzajs/controls` flight, map and arcball cameras, stereo pair |
| [Background API](reference/api/background.md) | `zorzajs/background` images, skies and hooks |
| [Decals API](reference/api/decals.md) | `zorzajs/decals`: marks on surfaces, placed while the game runs |
| [Lights API](reference/api/lights.md) | `zorzajs/lights`: area lights, IES profiles and lamps that project a picture |
| [Shadow slots API](reference/api/shadow-slots.md) | `zorzajs/shadow-slots`: hand the shadows of a scene to the lamps near the player |
| [Upscaling API](reference/api/upscale.md) | `zorzajs/upscale` temporal upscaling on WebGPU |
| [Tone API](reference/api/tone.md) | `zorzajs/tone` exposure meter and a film curve of your own |
| [Captured environments API](reference/api/capture.md) | `zorzajs/capture` environments captured from a scene |
| [Typed textures API](reference/api/texels.md) | `zorzajs/texels`: 3D and array textures for material hooks and screen passes |
| [Video textures API](reference/api/video.md) | `zorzajs/video`: a scene texture that follows a video |
| [Readback API](reference/api/readback.md) | `zorzajs/readback`: the pixels of a frame, without waiting for the GPU |
| [Material looks API](reference/api/materials.md) | Experimental `zorzajs/materials` hooks for matcaps, cel shading, rim lighting, reflections, wet surfaces and contact shading |
| [Material variants API](reference/api/variants.md) | `zorzajs/variants`: the finishes an imported model declares, one object at a time |
| [Occlusion culling API](reference/api/occlusion.md) | `zorzajs/occlusion`: GPU culling of static instances hidden behind others |
| [Pass times API](reference/api/pass-times.md) | `zorzajs/pass-times`: GPU time of each screen pass, and of the engine's passes under a view list |
| [Probe boxes API](reference/api/probe-boxes.md) | `zorzajs/probe-boxes`: irradiance probes in many turned boxes, one for each room |
| [Reflection probes API](reference/api/reflection-probes.md) | `zorzajs/reflection-probes`: reflections of the room a surface is in |
| [First-person layer API](reference/api/first-person.md) | Experimental `zorzajs/first-person`: hands and a weapon with their own angle of view that never sink into a wall |
| [Screen effects API](reference/api/screen-effects.md) | `zorzajs/screen-effects`: FXAA, SMAA, motion blur, ambient occlusion and reflections |
| [Devtools API](reference/api/devtools.md) | `zorzajs/devtools`: frame traces, statistics, the trace file, the overlay, the frame debugger, the GPU memory and shader inspectors, capture and replay |
| [World streaming API](reference/api/streaming.md) | `createWorldStreamer`, `createSceneStreamTarget`, `distancePolicy`, and `heightPolicy` |
| [Editing API](reference/api/editing.md) | `zorzajs/editing`: rectangle selection, outlines and a transform gizmo |
| [Prefabs API](reference/api/prefabs.md) | `zorzajs/prefabs`: independent copies of a group and what is in it |
| [Wireframe API](reference/api/wireframe.md) | Experimental `zorzajs/wireframe`: the edges of a mesh as line segments |
| [Elements in the scene API](reference/api/css3d.md) | Experimental `zorzajs/css3d`: `createPanels`, HTML elements placed in a 3D scene |
| [Scene snapshot API](reference/api/snapshot.md) | `zorzajs/snapshot`: `saveScene`, `restoreScene`, `hashAsset` and the JSON they read and write |
| [Asset exchange API](reference/api/exchange.md), [model files](reference/api/model-files.md) | `zorzajs/exchange` writes glTF and reads and writes OBJ, PLY and STL (experimental) |
| [Cluster LOD API](reference/api/cluster-lod.md) | `zorzajs/cluster-lod` builds and streams meshes, selects detail per camera and culls hidden objects |
| [Diffuse GI API](reference/api/gi.md) | `zorzajs/gi` and `zorzajs/gi/worker` producers, probe grids and HDR lightmap baking |
| [GPU ray queries API](reference/api/gi-rays.md) | Experimental `zorzajs/gi/rays`: GI scene rays in compute shaders |
| [GPU light transport API](reference/api/gi-gpu.md) | Experimental `zorzajs/gi/gpu`: a path-traced picture, a lightmap bake and probe updates on WebGPU |
| [UI API](reference/api/ui.md) | `zorzajs/ui`: menus, row and column layout and localisation |
| [Packer API](reference/api/packer.md) | Experimental `zorzajs/pack` and `zorzajs/pack/worker`: `buildPack` and `createPackWorkers` |
| [Asset analyzer](reference/api/analyzer.md) | `zorzajs/pack/analyze`, behind `zorzajs analyze` |
| [Pack reader API](reference/api/pack-reader.md) | `zorzajs/asset`: `fetchPackStream`, `openPack`, `placeModel`, and `packLevel`. Experimental `zorzajs/fetch-pack` and `zorzajs/fetch-pack/worker` load a whole pack in a worker |
| [Shaders and hooks API](reference/api/shaders-and-hooks.md) | Portable material hooks, custom definitions, screen hooks and depth hooks |
| [Water API](reference/api/water.md) | `createWaters`: shapes, live fields, rings, mirror views |
| [Compute passes API](reference/api/compute.md) | `zorzajs/compute`: declared buffers, WebGPU compute passes, their WebGL 2 path, and buffers drawn as lines. Guide: [compute passes](guides/compute.md) |
| [Volumetric media](reference/api/volumes-and-atmosphere.md#volumetric-media) | Experimental `zorzajs/volumes` and `SceneOptions.volumes`: density fields, `createAtmosphere`, shadows, local light sampling, glass and packs |
| [Volume hooks API](reference/api/volume-hooks.md) | Experimental `zorzajs/volume-hooks`: flames, veils and mist from a WGSL function |
| [CLI tools](reference/tools.md) | Flags, defaults, and exit codes for scripts in `tools/` |
| [Stats](reference/stats.md) | Every field of `engine.stats` and the `__zorza` test record |
| [glTF support](reference/gltf-support.md) | Core glTF features and extensions the packer keeps, skips, or rejects |
| [Pack format](reference/pack-format.md) | `ZRZ1` binary pack layout, TOC, codecs, and limits |
| [Architecture](../ARCHITECTURE.md) | System contract, invariants, and module boundaries |

## Development

| Document | Covers |
| --- | --- |
| [Setup and testing](development/setup-and-testing.md) | Repo layout, coding rules, local checks, and CI workflows |
| [GPU testing](development/gpu-testing.md) | Driving Chrome with `tools/shot.ts`, Linux gamescope setup, testable pages, example suite |
| [Measuring tracks](development/measurement-tracks.md) | Seeded scenes and camera tracks, captures, the control revision and what to record |
| [Developer tools: release checks](development/devtools-release-checks.md) | What proves each promise of `zorzajs/devtools`, and what the tools cost |
| [Benchmarks and quality](development/benchmarks-and-quality.md) | What to run after a change, plus links into [`bench/`](../bench/README.md) |
| [0.7.2 implementation and checks](development/status-0.7.2.md) | What each 0.7.2 area offers, its evidence, limits, and release qualification |
| [0.8.0 implementation and checks](development/status-0.8.0.md) | Source, installed package, GPU checks and visual comparisons with 0.7.2 |
| [0.8.1 development checks](development/status-0.8.1.md) | PixiJS comparisons, frame allocations, sparse edits and camera counters |
| [0.8.2 development checks](development/status-0.8.2.md) | First-frame checks, app and engine output, import costs and compatibility |
| [0.9.0 cluster streaming](development/cluster-streaming-0.9.0.md) | Group-paged clusters: what was checked, bench numbers and limits |
| [0.8.0 3D checks](development/cluster-gi-0.8.0.md) | Cluster LOD, streaming, diffuse GI, lighting and interior rendering measurements on both backends |
| [0.8.0 plan](development/plan-0.8.0.md) | Follow-ups and quality gates planned for 0.8.0 |
| [0.9.0 progress](development/status-0.9.0.md) | State of every item of the three 0.9.0 plans |
| [0.9.0 verification record](development/release-record-0.9.0.md) | Checks by feature and backend, measured startup sizes, timing limits and unsupported texture formats |
| [3D roadmap from 0.8.2 through 0.9.0](development/plan-0.9.0-3d.md) | Scope and acceptance checks from the Three.js r187, Babylon.js 9.38.0 and PlayCanvas 2.24.3 comparisons |
| [0.9.0 plan](development/plan-0.9.0.md) | Delivery order for profiling, temporal upscaling, path tracing, GPU lightmaps and probes, and visibility |
| [Architecture internals](architecture/gpu-and-shaders.md) | Deep-dive technical contracts extracted from `ARCHITECTURE.md` |
| [Clean-room implementations](architecture/clean-room.md) | Every first-party codec, solver, compiler, and tool with its specification or paper |
| [Design RFCs](design/README.md) | Module designs (§§16–24) and decision ledger |
