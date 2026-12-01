# Zorza.js

A dependency-free WebGPU 3D game engine written in TypeScript.

> **Pre-1.0 (`0.4.0-dev`).** The API is still evolving.

## Core principles

- **Zero frame-loop allocations.** Runtime state lives in pre-sized typed arrays to avoid GC pauses.
- **No runtime shader compilation.** Every pipeline compiles during `createEngine` or `createScene`, before the first frame.
- **Ahead-of-time assets.** `tools/pack.ts` converts glTF binaries into `.bin` packs whose vertex and index buffers upload directly to the GPU without browser parsing.
- **Work scales with visibility and changes.** Unmoved instances, static chunks outside the frustum, and unchanged shadow views cost nothing.
- **Zero dependencies.** No runtime or build-time npm packages and no WebAssembly.

## Included modules

| Module | Package entry | Status |
| --- | --- | --- |
| Renderer: forward HDR PBR, multiple-scattering GGX, specular AA, `KHR_materials_specular`, unlit, vertex colors, texture transforms, glTF samplers, morph targets, instancing with per-axis scale and mirrors, culled static chunks | `zorzajs` | Working |
| Lighting & FX: cascaded/spot/point shadows with static cache, clustered lights, exp² fog, post-processing (bloom, DoF, auto exposure, LUTs, dynamic resolution), GPU particles | `zorzajs` | Working |
| Lifecycle: generation-checked instance handles, material swaps, attachments, HTML anchors, single-call `destroy()` | `zorzajs` | Working |
| Assets & geometry: streaming `.bin` pack reader, glTF packer, Three.js-compatible primitives, curves, `createModel`, `buildMesh` | `zorzajs`, `zorzajs/asset`, `zorzajs/geometry` | Working |
| Animation: skeletons, clips, layered graphs, morph weights, two-bone IK, look-at, spring bones | `zorzajs/anim` | Working |
| Audio: buses, ducking, snapshots, spatial sound, reverb, music stems, dialogue queues | `zorzajs/audio` | Working |
| Input: action maps, contexts, rebinding, pointer-lock look, touch controls, gestures, ray picking, replay | `zorzajs/input` | Working |
| Physics: 3D rigid bodies, joints, queries, character controller, bit-exact deterministic step | `zorzajs/physics` | Working (dense poured piles do not yet come to rest; see [ARCHITECTURE.md §12](ARCHITECTURE.md#12-physics-srcphysics)) |
| Math & core: allocation-free `vec2`/`vec3`/`vec4`/`quat`/`mat4`/`mat34`/`aabb`/`ray`/`color`/`scalar`, `EngineError` | `zorzajs/core` | Working |

Animation, audio, input, physics, asset loading, geometry builders, and math all work without the renderer.

## Install

```sh
npm install zorzajs
```

```ts
import { createEngine, geometry, buildMesh, lookAt } from 'zorzajs';
import { createAnimWorld } from 'zorzajs/anim';
import { World, box } from 'zorzajs/physics';
```

The npm package ships compiled JavaScript and `.d.ts` declarations (`sideEffects: false`) with zero dependencies. It works in any bundler and imports directly in Node. See [Installing](docs/start/installing.md) for subpath imports, git-tag installs, and TypeScript configuration.

## Try the repository locally

Node.js 24 or newer is the only requirement. There is no install step.

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` in a WebGPU browser.

Viewer scenes (`?scene=`): `materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `particles`, `swap`, `procedural`, `primitives`, and `pack` (with `&file=<url>`). Additional example pages live under `examples/` (`anim`, `audio`, `input`, `lifecycle`).

## Documentation

- [Documentation index](docs/README.md) — start here for all guides and references.
- [Quick start](docs/start/quick-start.md) — run the viewer and render your first scene.
- [Conventions](docs/start/conventions.md) — coordinate system, units, colors, and frame order.
- [Coming from three.js](docs/guides/coming-from-three.md) — class-by-class migration table.
- [API digest](docs/reference/api-digest.md) — the entire public API on one screen.
- [API reference](docs/reference/api-reference.md) — detailed module signatures and defaults.
- [Architecture](ARCHITECTURE.md) — system contract, invariants, and module boundaries.
- [Contributing](CONTRIBUTING.md) — tests, architecture checks, and commit rules.

## Benchmarks and quality

Zorza is benchmarked against three.js, Babylon.js, and PlayCanvas on identical scenes, and its physics module against Rapier, Havok, Jolt, and cannon-es. A separate quality suite compares rendered Khronos glTF sample models pixel by pixel against three.js and Babylon.js.

See [bench/README.md](bench/README.md) for methodology and commands. Published results will include scenes where Zorza loses.

## Requirements

A WebGPU-capable browser in a secure context (`https://` or `localhost`). See [Requirements](docs/start/requirements.md).

## Name and license

*Zorza* is Polish for aurora. Licensed under [MIT](LICENSE). Some files contain code ported from other projects under their own licenses; [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists them with their full texts, and the npm package and git installs include it.
