# Documentation

Zorza.js is a WebGPU game engine for the web, written in TypeScript with no dependencies. It is built for games, with web projects as a secondary use: nothing allocates in the frame loop, every shader pipeline exists before the first frame, assets are converted ahead of time to a binary pack whose buffers go to the GPU as they are, and cost follows what is visible and what changed. Rendering, shadows, clustered lights, post-processing, particles, animation, audio, input and physics are in the repository today. This is the development version of 0.4.0 (`0.4.0-dev`), and the API will change.

> [!TIP]
> **New to Zorza?** Follow the [Quick start](start/quick-start.md): `node tools/build.ts`, `node tools/serve.ts --mode plain`, then a spinning crate on screen from a short TypeScript page. Before promising a game to a platform, read [Requirements](start/requirements.md) for the browsers it has been tested in and the features that are planned and not built.

A game in its own repository installs the engine from npm (`npm install zorzajs`) or from a git tag, and imports it as `zorzajs` ([Installing](start/installing.md)). The examples in these docs import by relative path, as the example pages in this repository do: a page there is served from `dist/` with no bundler to resolve a package name. In a game, `../../src/engine.ts` becomes `zorzajs`, and `../../src/anim/index.ts` becomes `zorzajs/anim` (likewise `audio`, `input`, `physics` and `core`; `../../src/asset/geometry.ts` becomes `zorzajs/geometry`).

## Start

Run the viewer, write a first game, install the engine in a game of your own.

| Guide | Scope |
| --- | --- |
| [Quick start](start/quick-start.md) | Node 24, `node tools/build.ts`, `node tools/serve.ts --mode plain`, the viewer's 20 scenes, `createEngine`, `createScene`, `spawn`, `setTransform`, `engine.start`, loading a pack with `fetchPackStream` and `placeModel`, `scene.destroy()` and `engine.destroy()` |
| [Installing](start/installing.md) | The package entries (`zorzajs`, `zorzajs/anim`, `/audio`, `/input`, `/physics`, `/asset`, `/geometry`, `/core`), what each install gives (npm from 0.4.0: JavaScript and declarations; npm releases before 0.4.0 and git tags: the sources), installing from npm, pinning with `--save-exact` and updating with `zorzajs@latest`, installing from a git tag with npm 12 (`allow-git=root`) or pnpm, the TypeScript settings (none for the npm package from 0.4.0; 6.0+, `allowImportingTsExtensions` and unsupported checks for the sources), WebGPU types, Vite and other bundlers, Node, `v0.2.0` |
| [Requirements](start/requirements.md) | WebGPU and the other browser features used, where 0.1.0, 0.2.0 and 0.3.0 were tested (0.3.1 is the same engine), Node 24 and `ffmpeg`, the planned WebGL 2 tier and transparent canvas, planned modules, restrictive embeds in brief, the design budgets |

## Guides

How to do things, built only from what exists in the code today.

| Guide | Scope |
| --- | --- |
| [Scenes and instances](guides/scenes-and-instances.md) | Statics and dynamic instances, `spawn` and its options, handles and the `generationLimit` of 16 383, `handleEpoch` and `isAliveSince`, the `transforms` array and `markMoved`, per-axis scale and mirrors (`SceneOptions.stretch`, `setScale`, `setTransformAxes`), `setMorphWeights`, `despawn` and the frame's flush, `attach` and its policies, anchors and `applyAnchorElements`, teardown |
| [Materials and textures](guides/materials-and-textures.md) | The PBR model, every `MaterialDesc` field, alpha modes, `MaterialSampler`, texture transforms, unlit and vertex colours, `KHR_materials_specular`, what the packer does with each glTF extension and which it refuses |
| [Lights and shadows](guides/lights-and-shadows.md) | Point, spot and directional lights, the 8 light layers and channel masks, `ShadowDesc` fields and defaults, shadow views per tier, the static shadow cache and `moveThreshold`, clustered lighting from 12 lights |
| [Fog](guides/fog.md) | `SceneOptions.fog` and the live `scene.fog`, choosing a density, the view depth as distance, `MaterialDesc.fog: false` for a sky dome, translucent surfaces, fog before tone mapping and `sceneColorForDisplay` for colours ported from three.js's `WebGLRenderer`, cost |
| [Particles](guides/particles.md) | Kinds in `SceneOptions.particles` and emitters at run time through `scene.particles`, every `ParticleKindDesc` field, spawn shapes, the velocity cone, gravity, drag, turbulence, ground bounce and kill, colour and size over life, sprite sheets, additive, premultiplied and sorted blending, soft particles on high and ultra, lit particles, fog, attaching to an instance, removal, the particle clock and `timeScale`, cost |
| [Post-processing and quality tiers](guides/post-processing-and-quality.md) | Every `PostSettings` field with its default, tone mappers, bloom, depth of field, auto exposure, colour LUTs (`generateLut`, `lutFromStrip`), dynamic resolution and `targetGpuMs`, the four tiers' knobs |
| [Coming from three.js](guides/coming-from-three.md) | What each three.js class and call becomes: renderer and loop, cameras, `BoxGeometry` and the other primitives, `Mesh` and `Group`, `position`, `rotation` and `scale.set`, `InstancedMesh` and `setMatrixAt`, `MeshStandardMaterial`, textures and `CanvasTexture`, lights, `FogExp2`, `AdditiveBlending`, `OrbitControls`, loaders; what is planned or not built; a model side by side; Euler rotations and colours |
| [Geometry built in code](guides/geometry-in-code.md) | The primitives with three.js's parameters (`geometry.box`, `sphere`, `cylinder`, …, `tube` along a curve), models of placed parts (`createModel`, groups, mirrors, materials per group, vertex colours, flat shading), and `buildMesh` and `buildMeshes`: arrays in, `MeshDesc` out; smooth normals and generated tangents, vertex colours, skinned meshes, submeshes, precision, the 65 535-vertex limit and `wideIndices`, every error, how it compares with the packer |
| [Assets and packs](guides/assets-and-packs.md) | `tools/pack.ts` flags, `--group`, what is baked, instancing expansion, morph targets, node animation, warnings, `fetchPackStream`, `openPack`, `openPackStream`, `PackContent`, merging several packs, culling bounds, no HTTP ranges |
| [Animation](guides/animation.md) | `createSkeleton`, `createClip`, `compileGraph` (params, layers, masks, transitions, events), `createAnimWorld`, several clips on one skeleton with `clipMask`, morph weights and `bindMorph`, two-bone IK, look-at, spring bones, attaching to joints |
| [Audio](guides/audio.md) | `createAudio`, `define` and `SoundDef`, sprites and libraries, voices and handles, buses, ducking, snapshots, reverb presets, spatial audio, `music` and `dialogue`, languages, the audio tools |
| [Physics](guides/physics.md) | `World`, `step` and `fixedStep`, joining bodies to scene instances with `writeTransforms` and `slotOf`, `BodyDef` fields and defaults, handles and what a destroyed body's handle does, shapes (meshes and heightfields included), filtering and sensors, the seven joint types, queries and `QueryFilter`, events, continuous collision, `CharacterController`, the builders and `debugDraw`, `hash`, `snapshot` and `restore`, `WorldOptions`, profiling |
| [Input](guides/input.md) | `createInput` and `beginFrame`, action maps and binding specs (`2d(KeyW,KeyS,KeyA,KeyD)`), contexts, rebinding, `createLook`, the orbit camera (`attachOrbit`, damping, inertia, pan, `focusOrbit`), touch controls, gestures, picking with `createPickList`, recording and replay |
| [Running in restrictive embeds](guides/restrictive-embeds.md) | The opaque-origin frame (no storage, workers from `blob:` only, no ranges, strict CSP), what the engine does about it, what a game must do, `tools/serve.ts --mode opaque` and `--mode origin` |
| [Performance rules for game code](guides/performance.md) | No allocation per frame, allocation-free math with `out` arguments, what each kind of content costs, the stats fields to watch, the design budgets |

## Reference

Signatures, flags, fields and formats.

| Document | Scope |
| --- | --- |
| [API digest](reference/api-digest.md) | The public API on one screen, signatures and defaults only, to keep beside you or paste into an assistant's context |
| [API reference](reference/api-reference.md) | `createEngine` and `EngineOptions`, `Engine`, `SceneOptions`, every `Scene` method, `SpawnOptions`, `AttachOptions`, `Particles`, `EmitterOptions` and `ParticleKindDesc`, `Camera`, `Post` helpers, anchors, `LightDesc`, `SceneContent`, `buildMesh`, `buildMeshes` and `MeshInput`, the primitives, curves and `createModel`, the pack reader (`Pack`, `PackContent`, `PackError`), the physics module's `World` and exports, the other modules' entry points |
| [Tools](reference/tools.md) | `build.ts`, `serve.ts`, `pack.ts`, `shot.ts` (and its JSON), `bench.ts`, `bench-physics.ts`, `check-architecture.ts`, `typecheck.ts`, `chrome-gamescope.sh`, the four tools in `tools/audio/`, `brdf-fit.ts`: flags, defaults, exit codes |
| [Stats](reference/stats.md) | Every field of `engine.stats` with its unit: CPU and GPU splits, draws, memory, shadows, clusters, instance lifecycle, particles, and the `__zorza` test record |
| [Pack format](reference/pack-format.md) | The `.bin` file: magic `ZRZ1`, version 1, the TOC, sections and codecs, limits, why the TOC comes first. Byte layouts stay in `src/asset/pack-format.ts` |
| [Architecture](../ARCHITECTURE.md) | The contract: ground rules, conventions, module map, GPU layer, shaders, rendering, assets, tools, public API shape, planned modules |

## Development

Working on the engine itself.

| Guide | Scope |
| --- | --- |
| [Setup and testing](development/setup-and-testing.md) | Repository layout, `npm test`, `node tools/check-architecture.ts`, `node tools/typecheck.ts` with `TSC`, the commit message rule of `.githooks/commit-msg`, the CI workflow |
| [GPU testing](development/gpu-testing.md) | `CHROME`, `CHROME_FLAGS` and `CHROME_HEADLESS`, the gamescope wrapper for Linux, `adapter.fallback`, reading `tools/shot.ts` output, making a page testable, the example pages |
| [Benchmarks and quality](development/benchmarks-and-quality.md) | The render benchmark's six scenes and the particle scene run on request, capped and uncapped launches, clean and dirty launches, the physics suite, `tools/bench-physics.ts` and the physics gate over many seeds, the quality suite's 41 models and its 4 cases that draw three of them again (copies at depth with and without fog, copies scaled per axis), its verdicts and tolerance |

Also: [CONTRIBUTING.md](../CONTRIBUTING.md), [bench/README.md](../bench/README.md), [SECURITY.md](../SECURITY.md) and the [license](../LICENSE) (MIT).

## Not built yet

[ARCHITECTURE.md](../ARCHITECTURE.md) also describes what does not exist in the code: engine-drawn text and interface (§16, apart from anchors), the analytic sky, height fog and a moving sun (§17; exponential squared distance fog is built), of the particles of §18 the volume emitters, mesh particles, ribbons, the compute variant and the `unlit` hook, vertex deformation (§19), custom shaders and refractive glass (§20; of that section only the material feature word and the split main pass are built), a second UV set and material animation (§8), a WebGL 2 compatibility tier and a transparent canvas (§1). Hemisphere ambient light and a custom environment, liquids, levels of detail and texture compression are planned too, with no design written down yet. These docs describe only what exists and mark planned features as planned.
