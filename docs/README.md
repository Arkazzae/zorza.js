# Documentation

Zorza.js documentation is split into four tracks: **Start** (setup and tutorials), **Guides** (task-oriented how-tos), **Reference** (exact APIs, flags, and formats), and **Development** (working on the engine itself).

Code examples in guides use package imports (`zorzajs`, `zorzajs/physics`, etc.). When writing a page directly inside this repository's `examples/` folder without a bundler, replace `zorzajs` with `../../src/index.ts` (or `../../src/engine.ts`) and subpaths like `zorzajs/anim` with `../../src/anim/index.ts`.

## Start

| Document | Covers |
| --- | --- |
| [Quick start](start/quick-start.md) | Run the viewer locally, render a minimal scene, and load a `.bin` pack |
| [Your first game](start/first-game.md) | Step-by-step tutorial combining rendering, input, physics, and audio |
| [Installing](start/installing.md) | npm vs git installs, subpath exports, TypeScript 6+, Vite, and Node usage |
| [Conventions](start/conventions.md) | Coordinate system, units, colors, UVs, handles, and frame-loop order |
| [Requirements](start/requirements.md) | Browser WebGPU support, tested environments, design budgets, and roadmap |

## Guides

### Rendering & scene

| Guide | Covers |
| --- | --- |
| [Scenes and instances](guides/scenes-and-instances.md) | Statics vs dynamics, spawning, handles, bulk transforms, scale/mirrors, morphs, UV animation, material swaps, teardown |
| [Attachments and anchors](guides/attachments-and-anchors.md) | Parent-child hierarchies, joint attachments, and HTML overlay anchors |
| [Materials and textures](guides/materials-and-textures.md) | PBR shading model, `MaterialDesc`, alpha/additive modes, specular, unlit, samplers, texture transforms, glTF support |
| [Procedural textures](guides/procedural-textures.md) | Canvas, `ImageData`, raw pixel uploads, and `normalMapFromHeight` |
| [Lights and shadows](guides/lights-and-shadows.md) | Point/spot/directional lights, layers, channels, shadow cascades/cache, clustered lighting |
| [Fog](guides/fog.md) | Exponential squared fog, density tuning, sky opt-out, tone mapping, porting from three.js/Babylon.js |
| [Particles](guides/particles.md) | GPU billboard particle kinds, emitters, shapes, physics bounce, soft particles, sorting, cost |
| [Post-processing and quality tiers](guides/post-processing-and-quality.md) | Tone mapping, bloom, DoF, auto exposure, LUTs, dynamic resolution, quality tier knobs |

### Geometry & assets

| Guide | Covers |
| --- | --- |
| [Geometry in code](guides/geometry-in-code.md) | Three.js-compatible primitives, curves, and multi-part `createModel` trees |
| [Custom meshes](guides/custom-meshes.md) | `buildMesh` / `buildMeshes`, vertex precision, tangents, skinning, >65,535 vertices |
| [Assets and packs](guides/assets-and-packs.md) | glTF → `.bin` packing, streaming loads, merging packs, skinned bounds |

### Subsystems & workflows

| Guide | Covers |
| --- | --- |
| [Animation](guides/animation.md) | Skeletons, clips, layered state graphs, morph weights, IK, look-at, spring bones |
| [Audio](guides/audio.md) | Buses, spatial sound, sprites, ducking, snapshots, reverb, music stems, dialogue |
| [Input](guides/input.md) | Frame snapshot model, action maps, contexts, look helper, orbit camera, touch, gestures, picking, replay |
| [Physics](guides/physics.md) | Worlds, fixed stepping, bodies, handles, shapes, filtering, sensors, solver options |
| [Physics: joints, queries, and replays](guides/physics-joints-and-queries.md) | Joints, ray/shape queries, events, CCD, character controller, builders, determinism |
| [Coming from three.js](guides/coming-from-three.md) | Direct class and workflow mapping from three.js |
| [Restrictive embeds](guides/restrictive-embeds.md) | Opaque-origin iframes, strict CSP, no-range loading, sandbox testing |
| [Performance rules](guides/performance.md) | Zero-allocation game code, per-feature cost model, key stats |
| [Troubleshooting](guides/troubleshooting.md) | Common errors, WebGPU issues, stale handles, sandbox failures, Linux GPU setup |

## Reference

| Document | Covers |
| --- | --- |
| [API digest](reference/api-digest.md) | Compact one-screen signature sheet (ideal for quick lookup or LLM context) |
| [API reference](reference/api-reference.md) | Hub linking to per-module API tables in [`reference/api/`](reference/api/engine-and-scene.md) |
| [CLI tools](reference/tools.md) | Flags, defaults, and exit codes for all scripts in `tools/` |
| [Stats](reference/stats.md) | Every field of `engine.stats` and the `__zorza` test harness record |
| [Pack format](reference/pack-format.md) | `ZRZ1` binary pack structure, TOC, codecs, and limits |
| [Architecture](../ARCHITECTURE.md) | Top-level contract, invariants, module boundaries, and links to deep-dive internals |

## Development

| Document | Covers |
| --- | --- |
| [Setup and testing](development/setup-and-testing.md) | Repo layout, coding rules, local checks, and CI workflows |
| [GPU testing](development/gpu-testing.md) | Driving Chrome via `tools/shot.ts`, Linux gamescope setup, testable pages, example suite |
| [Benchmarks and quality](development/benchmarks-and-quality.md) | When to run each suite and map to [`bench/`](../bench/README.md) |
| [Plan 0.5.0: performance](development/plan-0.5.0.md) | Performance release gate, milestones, and [baseline inventory](development/plan-0.5.0-baseline.md) |
| [Architecture internals](architecture/gpu-and-shaders.md) | Deep-dive technical contracts extracted from `ARCHITECTURE.md` |
| [Design RFCs](design/README.md) | Upcoming module designs (§§16–23) and recorded design decisions |
