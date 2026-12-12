# Documentation

The docs are split into four areas: **Start** (setup and tutorials), **Guides** (how to do specific things), **Reference** (exact APIs, flags, and formats), and **Development** (working on the engine).

Examples throughout the guides import from package names (`zorzajs`, `zorzajs/physics`, etc.). If you're writing a page inside this repository's `examples/` folder without a bundler, swap `zorzajs` for `../../src/index.ts` (or `../../src/engine.ts`) and subpaths like `zorzajs/anim` for `../../src/anim/index.ts`.

## Start

| Document | Covers |
| --- | --- |
| [Quick start](start/quick-start.md) | Run the viewer locally, render a spinning crate, and load a `.bin` pack |
| [Your first game](start/first-game.md) | Walkthrough combining rendering, input, physics, and contact events |
| [Installing](start/installing.md) | npm vs. git installs, subpath exports, TypeScript 5.7.2+, Vite, and Node |
| [Conventions](start/conventions.md) | Coordinate system, units, colors, UVs, handles, and frame order |
| [Requirements](start/requirements.md) | Browser WebGPU support, tested environments, and reference budgets |

## Guides

### Rendering and scene

| Guide | Covers |
| --- | --- |
| [Scenes and instances](guides/scenes-and-instances.md) | Statics vs. dynamics, spawning, handles, bulk transforms, scale and mirrors, morphs, UV animation, material swaps, teardown |
| [Attachments and anchors](guides/attachments-and-anchors.md) | Parent-child hierarchies, joint attachments, and HTML overlay labels |
| [Materials and textures](guides/materials-and-textures.md) | PBR shading, `MaterialDesc`, alpha and additive modes, specular, unlit, samplers, texture transforms, glTF packing |
| [Procedural textures](guides/procedural-textures.md) | Canvas, `ImageData`, raw pixel uploads, and `normalMapFromHeight` |
| [Lights and shadows](guides/lights-and-shadows.md) | Point, spot, and directional lights, layers, channels, shadow cascades and cache, clustered lighting |
| [Diffuse global illumination](guides/global-illumination.md) | Experimental single-bounce indirect light, probe updates and scene integration |
| [Fog](guides/fog.md) | Exponential squared fog, density math, sky opt-out, tone mapping, porting from three.js or Babylon.js |
| [Particles](guides/particles.md) | GPU billboard kinds, emitters, shapes, ground bounce, soft particles, sorting |
| [Post-processing and quality tiers](guides/post-processing-and-quality.md) | Tone mapping, bloom, DoF, auto exposure, LUTs, dynamic resolution, tier knobs |

### Geometry and assets

| Guide | Covers |
| --- | --- |
| [Geometry in code](guides/geometry-in-code.md) | Three.js-compatible primitives, curves, and multi-part `createModel` trees |
| [Custom meshes](guides/custom-meshes.md) | `buildMesh` and `buildMeshes`, vertex precision, tangents, skinning, splitting above 65,535 vertices |
| [Assets and packs](guides/assets-and-packs.md) | glTF to `.bin` packing, streaming loads, merging packs, skinned bounds |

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
| [Diffuse GI API](reference/api/gi.md) | Experimental `zorzajs/gi` producer and irradiance grid |
| [Volumetric media](reference/api/engine-and-scene.md#volumetric-media) | Density fields, shadows, local lights, glass and packs, unqualified in 0.7.0 |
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
| [Plan 0.5.0: performance and first use](development/plan-0.5.0.md) | Release gate, tracks and order of work, with the [baseline and findings](development/plan-0.5.0-baseline.md) and the [physics reading pass](development/physics-reading-pass.md) |
| [Plan 0.6.0 — programmable rendering, editable worlds and WebGL 2](development/plan-0.6.0.md) | Custom shaders, TAA and SSR, scene edits and streaming, physics bindings, cameras, mesh picking, asset preparation and backend qualification |
| [Plan 0.7.0 — worlds as data on the GPU](development/plan-0.7.0.md) | Data textures and colour maps, 2D hooks, blend modes and bloom, shape batches, render targets and capture, fixed-rate stepping, camera fitting, 2D anchors and chunked surfaces. Volumetric media and safe-area framing in 3D. Performance gates against named alternatives, two non-blocking tracks and conditional work |
| [Native 2D plan](development/plan-2d.md) | 0.5.0 WebGPU 2D renderer and standalone rigid-body solver |
| [Architecture internals](architecture/gpu-and-shaders.md) | Deep-dive technical contracts extracted from `ARCHITECTURE.md` |
| [Design RFCs](design/README.md) | Upcoming module designs (§§16–23) and decision ledger |
