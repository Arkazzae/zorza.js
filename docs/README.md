# Documentation

The docs are split into four areas: **Start** (setup and tutorials), **Guides** (how to do specific things), **Reference** (exact APIs, flags, and formats), and **Development** (working on the engine).

Examples throughout the guides import from package names (`zorzajs`, `zorzajs/physics`, etc.). If you're writing a page inside this repository's `examples/` folder without a bundler, swap `zorzajs` for `../../src/index.ts` (or `../../src/engine.ts`) and subpaths like `zorzajs/anim` for `../../src/anim/index.ts`.

## Start

| Document | Covers |
| --- | --- |
| [Quick start](start/quick-start.md) | Run the viewer locally, render a spinning crate, and load a `.bin` pack |
| [Your first game](start/first-game.md) | Walkthrough combining rendering, input, physics, and contact events |
| [Installing](start/installing.md) | npm vs. git installs, subpath exports, TypeScript 5.7.2+, Vite, and Node |
| [Standalone JavaScript](start/standalone.md) | Download a release ZIP, serve it locally and edit `main.js` |
| [Project generator](guides/init.md) | Create a game from one of six templates |
| [0.7.2 release notes](development/release-notes-0.7.2.md) | Upgrade from 0.7.1, pack GLB files in the page, read full error messages in development and opt in to water, weather, dynamic GI and per-view temporal rendering |
| [0.7.1 release notes](development/release-notes-0.7.1.md) | Upgrade from 0.7.0, refine static meshes and opt in to material, lighting and camera features |
| [Conventions](start/conventions.md) | Coordinate system, units, colors, UVs, handles, and frame order |
| [Requirements](start/requirements.md) | Browser WebGPU support, tested environments, and reference budgets |

## Guides

### Rendering and scene

| Guide | Covers |
| --- | --- |
| [Scenes and instances](guides/scenes-and-instances.md) | Statics vs. dynamics, spawning, handles, bulk transforms, scale and mirrors, morphs, UV animation, material swaps, teardown |
| [Attachments and anchors](guides/attachments-and-anchors.md) | Parent-child hierarchies, joint attachments, and HTML overlay labels |
| [Materials](guides/materials.md) | The material object and its defaults, alpha modes, textures and placement, glass and specular, and three ways further: hooks, ready-made looks (`zorzajs/materials`), custom definitions |
| [Materials and textures](guides/materials-and-textures.md) | PBR shading, `MaterialDesc`, alpha and additive modes, specular, unlit, samplers, texture transforms, glTF packing |
| [Procedural textures](guides/procedural-textures.md) | Canvas, `ImageData`, raw pixel uploads, and `normalMapFromHeight` |
| [Lights and shadows](guides/lights-and-shadows.md) | Point, spot, and directional lights, layers, channels, shadow cascades and cache, clustered lighting |
| [Diffuse global illumination](guides/global-illumination.md) | Experimental indirect light with optional sky and further bounces, probe updates and scene integration |
| [Fog](guides/fog.md) | Exponential squared fog, density math, sky opt-out, tone mapping, porting from three.js or Babylon.js |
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

### Subsystems and workflows

| Guide | Covers |
| --- | --- |
| [Animation](guides/animation.md) | Skeletons, clips, layered state graphs, morph weights, IK, look-at, spring bones |
| [Audio](guides/audio.md) | Buses, spatial sound, sprites, ducking, snapshots, reverb, music stems, dialogue |
| [Input](guides/input.md) | Frame snapshots, action maps, contexts, look helper, orbit camera, touch, gestures, picking, replay |
| [Physics](guides/physics.md) | Worlds, fixed stepping, bodies, handles, shapes, filtering, sensors, solver options |
| [Physics: joints, queries, and replays](guides/physics-joints-and-queries.md) | Joints, ray and shape queries, events, CCD, character controller, builders, determinism |
| [2D rendering and physics](guides/2d.md) | `zorzajs/2d` sprites/lines paired with `zorzajs/physics2d` bodies, coordinate mapping, events, snapshots |
| [Coming from three.js](guides/coming-from-three.md) | Class and workflow mapping from three.js |
| [Restrictive embeds](guides/restrictive-embeds.md) | Opaque-origin iframes, strict CSP, range-free loading, sandbox testing |
| [Performance rules](guides/performance.md) | Allocation-free update code, per-feature cost model, key stats |
| [Troubleshooting](guides/troubleshooting.md) | Common WebGPU, scene, handle, asset, physics, and sandbox errors |

## Reference

| Document | Covers |
| --- | --- |
| [API digest](reference/api-digest.md) | Frequently used signatures and defaults |
| [Error codes](reference/errors.md) | Find the message and source location for an error from the installed package |
| [API reference](reference/api-reference.md) | Per-module signature tables under [`reference/api/`](reference/api/engine-and-scene.md) |
| [2D renderer API](reference/api/2d.md) | Cameras, sprites, data textures, palettes, shape batches, tiled updates, bloom and capture |
| [Diffuse GI API](reference/api/gi.md) | Experimental `zorzajs/gi` producer, overlapping probe grids and lit material hooks |
| [Packer API](reference/api/pack.md) | Experimental `zorzajs/pack`: `buildPack` turns GLB files into a pack in a browser, a worker or Node |
| [Volumetric media](reference/api/engine-and-scene.md#volumetric-media) | Experimental density fields, shadows, local light sampling, glass and packs |
| [Physics 2D API](reference/api/physics2d.md) | `zorzajs/physics2d` XY rigid bodies, sensors, queries, CCD, and snapshots |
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
| [Benchmarks and quality](development/benchmarks-and-quality.md) | What to run after a change, plus links into [`bench/`](../bench/README.md) |
| [0.8.0 performance, developer tools and rendering plan](development/plan-0.8.0.md) | Delivery order for profiling, temporal upscaling, path tracing, lightmap baking, GPU probes, cluster streaming and visibility |
| [0.8.0 performance tooling plan](development/plan-0.8.0-performance.md) | Timeline and frame inspection, Analyze Scene experiments, asset reports, CI budgets and optimisation trials |
| [0.7.4 plan](development/plan-0.7.4.md) | The five limits carried from 0.7.2 (ASTC encoding time, the esbuild file count, residual temporal trails, phones and Safari, clearcoat over glass), five further speed and quality items, and the qualification checks and timing comparisons carried from 0.7.2, each with its decision and gate |
| [0.7.2 implementation and checks](development/status-0.7.2.md) | What each 0.7.2 area offers, its evidence and limits, what is not met, and the release qualification still to run |
| [0.7.2 rendering plan](development/plan-0.7.2.md) | Dynamic GI, the cluster LOD hierarchy, water, atmosphere, per-view temporal rendering, adaptive displacement, and the packer and decoders added during the cycle |
| [0.7.1 verification record](development/status-0.7.1.md) | WebGPU and WebGL 2 results, compatibility, experiments and limits |
| [0.7.0 status](development/status-0.7.0.md) | [Release notes and upgrade from 0.6.0](development/release-notes-0.7.0.md), [audit](development/audit-0.7.0.md) and verification |
| [Plan 0.7.0 — worlds as data on the GPU](development/plan-0.7.0.md) | Data textures and colour maps, 2D hooks, blend modes and bloom, shape batches, render targets and capture, fixed-rate stepping, camera fitting, 2D anchors and chunked surfaces. Volumetric media and safe-area framing in 3D. Performance gates against named alternatives, two non-blocking tracks and conditional work |
| [Qualification](../bench/qualification-070.md) | Run and interpret the 0.7.0 measurements on Linux |
| [Architecture internals](architecture/gpu-and-shaders.md) | Deep-dive technical contracts extracted from `ARCHITECTURE.md` |
| [Design RFCs](design/README.md) | Module designs (§§16–24) and decision ledger |
