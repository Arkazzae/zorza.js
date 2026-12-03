<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

A WebGPU game engine written in TypeScript with zero dependencies. Rendering, animation, audio, input, and deterministic rigid-body physics ship in one tree-shakeable package with no WebAssembly.

> [!NOTE]
> Pre-1.0. The API is still moving. For an npm release, use the docs at its [release tag](https://github.com/Arkazzae/zorza.js/tags).

## Install

```sh
npm install zorzajs
```

Add a `<canvas id="view"></canvas>` to the page and run this TypeScript in a browser with WebGPU.

<!-- first-mesh -->

```ts
import { buildMesh, createEngine, geometry, lookAt } from 'zorzajs';

const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const engine = await createEngine(canvas);
const scene = await engine.createScene({
  meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
  materials: [{ baseColorFactor: [0.6, 0.12, 0.08, 1], roughnessFactor: 0.4 }],
  lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
});

const cube = scene.spawn('cube');
const camera = engine.createCamera();
lookAt(camera, 2.5, 2, 3.5, 0, 0, 0);
engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
engine.start(scene, camera, (_dt, time) => {
  const half = time * 0.5;
  scene.setTransform(cube, 0, 0, 0, 0, Math.sin(half), 0, Math.cos(half), 1);
});
```

![Materials viewer showing metallic and rough surfaces, texture maps, cutouts and transparency](docs/assets/viewer-materials.png)

The package ships compiled ES modules and `.d.ts` declarations (`"sideEffects": false`), with no runtime dependencies and no install scripts. It works in any bundler or plain Node; if you use TypeScript, you need **TypeScript 5.7.2+** and `@webgpu/types` for browser projects on TypeScript 5.x. See [Installing](docs/start/installing.md) for subpath imports and git installs.

## What sets Zorza apart

Most web 3D engines grew out of WebGL scene graphs and added WebGPU later. Zorza starts from WebGPU with a narrower, stricter set of rules:

- Zero steady-state frame allocations. Live transforms, bounds, joints, and particles sit in pre-sized typed arrays addressed by integer handles, so garbage collection stays out of your frame loop.
- No mid-game shader hitches. Every pipeline variant finishes compiling during `createEngine` or `createScene` before frame one (`engine.stats.lateCompiles` tracks this at runtime).
- Zero dependencies and no WebAssembly. Renderer, animation, audio, input, deterministic 3D physics, geometry builders, and math are all pure TypeScript. Every non-rendering subsystem imports standalone under `zorzajs/*` and runs in browsers or Node.
- Build-time asset packs or meshes in code. Build geometry directly with `geometry.*`, `createModel`, and `buildMesh`, or bake glTF `.glb` files ahead of time with `npx zorzajs pack` into streaming `.bin` packs whose quantized buffers upload straight to the GPU without browser parsing or HTTP `Range` requests.
- Built for restrictive iframes and deterministic simulation. Everything runs cleanly inside opaque-origin sandboxed iframes (strict CSP, no `eval`, no `SharedArrayBuffer`, no `blob:` workers), and `zorzajs/physics` produces bit-identical results across Node and Chrome with FNV-1a hashing and binary snapshots.

## How it compares to other web 3D engines

| | Zorza.js | three.js (WebGPU) | Babylon.js (WebGPU) | PlayCanvas (WebGPU) |
| --- | --- | --- | --- | --- |
| Graphics backend | WebGPU only (forward HDR PBR, reverse-Z) | WebGL 2 + WebGPU | WebGL 2 + WebGPU | WebGL 2 + WebGPU |
| WebGPU benchmark adapter, gzip / Brotli (KiB)* | 164 / 137 | 362 / 292 | 1,941 / 1,415 | 739 / 575 |
| External deps / WASM | None | None for renderer; extra packages/WASM for physics, audio, etc. | External WASM (Havok/Ammo) for physics | None for renderer; Ammo WASM for physics |
| Scene model & shader compile | Flat typed arrays + integer handles; all pipelines compiled at load | Scene-graph objects; shaders compile lazily on first draw unless pre-warmed | Scene-graph objects; lazy compile unless pre-warmed | Entity-component scene graph; lazy compile |
| Asset pipeline | Code builders + build-time streaming `.bin` packs (no browser glTF parser) | Runtime glTF/GLB loaders in the browser | Runtime glTF/GLB loaders in the browser | Runtime glTF/GLB loaders + editor pipeline |
| Included subsystems | Renderer, animation, audio, input, deterministic physics, geometry, math | Renderer + math | Full engine (renderer, anim, audio, input, GUI, physics bridge) | Full engine (renderer, anim, audio, input, UI, physics bridge) |
| Visual editor & ecosystem | Code-first, no visual editor, pre-1.0 | Huge ecosystem, community editors (e.g. R3F) | Built-in Inspector, Playground, large ecosystem | Cloud/self-hosted visual editor, mature ecosystem |

*\*Each adapter includes the engine code it imports. The harness uses minified ESM with esbuild 0.28.2, gzip level 9 and Brotli quality 11. [Exact benchmark sizes](bench/results/release-050-r2-bundle.md).*

For applications using the npm package, the full Zorza.js entry measures 160 KiB with gzip and 135 KiB with Brotli. Importing only `createEngine` measures 125 KiB with gzip. The separate 3D physics entry measures 78 KiB with gzip. [Installed package entry sizes](docs/development/plan-0.5.0-baseline.md#installed-package-entry-sizes)

When should you pick one of the established engines instead? If you need WebGL 2 fallback today, a visual scene editor, runtime loading of arbitrary user-uploaded `.glb` files without a packing step, a large library of community plugins, or a frozen API, three.js, Babylon.js, or PlayCanvas will serve you better right now. Zorza is for projects that want a small, self-contained WebGPU codebase with predictable frame times and zero external dependencies.

## What's in the box

| Area | Import | Included |
| --- | --- | --- |
| Renderer | `zorzajs` | Forward HDR PBR (GGX with multiple scattering and specular AA), `KHR_materials_specular`, unlit, vertex colors, per-instance and animated texture transforms (`setTextureTransform`), morph targets, instancing with per-axis scale and mirrors, culled static chunks |
| 2D renderer | `zorzajs/2d` (0.5.0 development) | [Orthographic camera, atlas sprites, live RGBA textures, and line overlays](docs/reference/api/2d.md) |
| Lighting & FX | `zorzajs` | Cascaded, spot, and point shadows with a static depth cache, clustered lighting, hemisphere ambient light, exp² fog, bloom, DoF, auto exposure, 3D LUTs, dynamic resolution, GPU billboard particles |
| Scene lifecycle | `zorzajs` | Generation-checked instance handles, in-place material swaps, parent and joint attachments, projected HTML anchors, single-call `destroy()` |
| Assets & geometry | `zorzajs`, `zorzajs/asset`, `zorzajs/geometry` | Streaming `.bin` pack reader, glTF packer (`npx zorzajs pack`), Three.js-compatible primitives and curves, `createModel`, `buildMesh`, `normalMapFromHeight` |
| Animation | `zorzajs/anim` | Skeletons, clips, layered state graphs, morph weights, material UV tracks, two-bone IK, look-at, spring bones |
| Audio | `zorzajs/audio` | Buses, ducking, snapshots, spatial audio, procedural reverb, music stems, dialogue queues |
| Input | `zorzajs/input` | Action maps, layered contexts, rebinding, pointer-lock look, touch controls, gestures, ray picking, replay |
| Physics | `zorzajs/physics` | 3D rigid bodies, 7 joint types, ray/shape/overlap queries, character controller, deterministic step, binary snapshots |
| Physics 2D | `zorzajs/physics2d` | [Standalone XY rigid bodies, sensors, circle CCD, queries, deterministic ticks and snapshots](docs/reference/api/physics2d.md) |
| Math & core | `zorzajs/core` | Allocation-free `vec2`/`vec3`/`vec4`/`quat`/`mat4`/`mat34`/`aabb`/`ray`/`color`/`scalar` and `EngineError` |

Animation, audio, input, physics, asset loading, geometry builders, and math all run standalone without WebGPU or the renderer.

## Try the examples locally

From a clone of this repository, you only need Node.js 24 or newer (there's no `npm install` step):

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` in a WebGPU browser. The viewer ships with 26 built-in scenes (listed in [Quick start](docs/start/quick-start.md#2-run-the-viewer-from-a-clone)). The [2D renderer](examples/2d/) and [2D physics playground](examples/physics2d/) also run from the local example server.

## Benchmarks and visual quality

This repository includes three cross-engine suites driven by `node tools/bench.ts`: render timing against three.js, Babylon.js, and PlayCanvas (`--suite render`), 11 physics scenes against Rapier, Havok, Jolt, and cannon-es in Node and Chrome (`--suite physics`), and image comparisons of Khronos glTF assets and lighting fixtures against three.js and Babylon.js (`--suite quality`).

Setup and commands live in [bench/README.md](bench/README.md).

## Docs

Start at the [documentation index](docs/README.md), or jump straight to:

- [Installing](docs/start/installing.md) for npm, subpaths, TypeScript, and git installs
- [Upgrading from 0.4 to 0.5](docs/start/upgrading-from-0.4.md) for breaking changes
- [Quick start](docs/start/quick-start.md) to run the viewer and build a scene
- [Your first game](docs/start/first-game.md) for a walkthrough combining rendering, input, and physics
- [Conventions](docs/start/conventions.md) for axes, units, colors, and frame order
- [Coming from three.js](docs/guides/coming-from-three.md) if you already know three.js
- [API digest](docs/reference/api-digest.md) for the whole public API on one screen
- [API reference](docs/reference/api-reference.md) for module-by-module tables
- [Architecture](ARCHITECTURE.md) for system invariants and module boundaries
- [Contributing](CONTRIBUTING.md) for tests, checks, and commit rules

## Requirements

Running in the browser requires WebGPU in a secure context (`https://` or `localhost`). Type-checking the npm package requires TypeScript 5.7.2 or newer, with `@webgpu/types` for browser projects on TypeScript 5.x. Running the tools from a source checkout requires Node.js 24+. [Installing](docs/start/installing.md) · [Requirements](docs/start/requirements.md)

## Name and license

*Zorza* is Polish for aurora. [MIT](LICENSE).
