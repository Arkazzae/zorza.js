<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

A WebGPU 3D game engine written in TypeScript with zero dependencies.

> Pre-1.0 (`0.4.0-dev`). The API is still moving.

## How it works

Zorza is built around a few simple constraints:

- Nothing allocates in the frame loop. Runtime state lives in pre-sized typed arrays so garbage collection stays out of your frames.
- Shaders don't compile mid-game. Every pipeline finishes compiling during `createEngine` or `createScene`, before frame one.
- Assets are packed ahead of time. `tools/pack.ts` turns glTF binaries into `.bin` packs whose buffers upload straight to the GPU without parsing in the browser.
- Frame cost follows what's visible and what changed, not total scene size.
- Zero runtime or build dependencies, and no WebAssembly.

## What's in the box

| Area | Import | Notes |
| --- | --- | --- |
| Renderer | `zorzajs` | Forward HDR PBR (GGX with multiple scattering and specular AA), `KHR_materials_specular`, unlit, vertex colors, texture transforms, morph targets, instancing with per-axis scale and mirrors, culled static chunks |
| Lighting & FX | `zorzajs` | Cascaded, spot, and point shadows with a static depth cache, clustered lighting, hemisphere ambient light, exp² fog, bloom, DoF, auto exposure, LUTs, dynamic resolution, GPU billboard particles |
| Scene lifecycle | `zorzajs` | Generation-checked instance handles, in-place material swaps, parent/joint attachments, HTML anchors, single-call `destroy()` |
| Assets & geometry | `zorzajs`, `zorzajs/asset`, `zorzajs/geometry` | Streaming `.bin` pack reader, glTF packer, Three.js-compatible primitives and curves, `createModel`, `buildMesh` |
| Animation | `zorzajs/anim` | Skeletons, clips, layered state graphs, morph weights, two-bone IK, look-at, spring bones |
| Audio | `zorzajs/audio` | Buses, ducking, snapshots, spatial audio, procedural reverb, music stems, dialogue queues |
| Input | `zorzajs/input` | Action maps, layered contexts, rebinding, pointer-lock look, touch controls, gestures, ray picking, replay |
| Physics | `zorzajs/physics` | 3D rigid bodies, 7 joint types, queries, character controller, bit-exact deterministic step (dense poured piles don't settle cleanly yet; see [ARCHITECTURE.md §12](ARCHITECTURE.md#12-physics-srcphysics)) |
| Math & core | `zorzajs/core` | Allocation-free `vec2`/`vec3`/`vec4`/`quat`/`mat4`/`mat34`/`aabb`/`ray`/`color`/`scalar` and `EngineError` |

Animation, audio, input, physics, asset loading, geometry builders, and math all work standalone without the renderer.

## Install

```sh
npm install zorzajs
```

```ts
import { createEngine, geometry, buildMesh, lookAt } from 'zorzajs';
import { createAnimWorld } from 'zorzajs/anim';
import { World, box } from 'zorzajs/physics';
```

The npm package ships compiled JavaScript and `.d.ts` declarations (`sideEffects: false`), so it works in any bundler and imports directly in Node. See [Installing](docs/start/installing.md) for subpath imports, TypeScript 6+ details, and git-tag installs.

## Try the examples locally

You only need Node.js 24 or newer. There's no install step.

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` in a WebGPU browser.

You can switch `?scene=` to any of the 23 built-in scenes (`materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `particles`, `swap`, `procedural`, `primitives`, or `pack` with `&file=<url>`). There are also dedicated pages for animation, audio, input, and lifecycle under `examples/`.

## Docs

Start at the [documentation index](docs/README.md), or jump straight to:

- [Quick start](docs/start/quick-start.md) to run the viewer and render your first scene
- [Your first game](docs/start/first-game.md) for a walkthrough combining rendering, input, and physics
- [Conventions](docs/start/conventions.md) for axes, units, colors, and frame order
- [Coming from three.js](docs/guides/coming-from-three.md) if you already know three.js
- [API digest](docs/reference/api-digest.md) for the whole public API on one screen
- [API reference](docs/reference/api-reference.md) for detailed module tables
- [Architecture](ARCHITECTURE.md) for system invariants and module boundaries
- [Contributing](CONTRIBUTING.md) for tests, checks, and commit rules

## Benchmarks and visual quality

We benchmark Zorza against three.js, Babylon.js, and PlayCanvas on identical scenes, and its physics module against Rapier, Havok, Jolt, and cannon-es. A separate quality suite compares rendered Khronos glTF sample models pixel by pixel against three.js and Babylon.js.

Methodology and commands live in [bench/README.md](bench/README.md). Published results will include scenes where Zorza loses.

## Requirements

A browser with WebGPU running in a secure context (`https://` or `localhost`). See [Requirements](docs/start/requirements.md).

## Name and license

*Zorza* is Polish for aurora. [MIT](LICENSE).
