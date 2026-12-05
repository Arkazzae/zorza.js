<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

<p align="center">
  <strong>WebGPU game engine in pure TypeScript.</strong><br>
  Zero runtime dependencies · Zero WebAssembly · Zero frame-loop allocations · 160 KiB gzipped
</p>

Rendering, animation, audio, input, 2D sprites, and deterministic 3D + 2D rigid-body physics in one tree-shakeable package. Pre-1.0, so the API is still moving; for an npm release, read the docs at its [release tag](https://github.com/Arkazzae/zorza.js/tags).

## Spin a cube in 15 lines

```sh
npm install zorzajs
```

Add a `<canvas id="view"></canvas>` to the page and run this in any WebGPU browser:

<!-- first-mesh -->

```ts
import { buildMesh, createEngine, geometry } from 'zorzajs';

const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
const engine = await createEngine(canvas);
const scene = await engine.createScene({
  meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
  materials: [{ baseColorFactor: [0.6, 0.12, 0.08, 1], roughnessFactor: 0.4 }],
  lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
});

const cube = scene.spawn('cube');
const camera = engine.createCamera({ position: [2.5, 2, 3.5] });
engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
engine.start(scene, camera, (_dt, time) => scene.setRotation(cube, 'y', time));
```

Ships compiled ES modules and `.d.ts` declarations (`"sideEffects": false`), with no install scripts. TypeScript projects need **TypeScript 5.7.2+** (plus `@webgpu/types` on TS 5.x). See [Installing](docs/start/installing.md) for subpaths and git installs.

## Why Zorza?

- **Zero frame-loop allocations.** Transforms, bounds, joints, and particles sit in pre-sized typed arrays addressed by integer handles, keeping GC out of your frame loop.
- **Zero mid-game shader hitches.** Every pipeline variant compiles during `createEngine` or `createScene` before frame one (`engine.stats.lateCompiles` tracks it at runtime).
- **Small and self-contained.** Pure TypeScript with no external deps or WASM. Full entry is **160 KiB gzip** (`createEngine` alone is 125 KiB, `zorzajs/physics` 78 KiB, `zorzajs/2d` 9.2 KiB); in the WebGPU render benchmark adapter, Zorza measures **169 KiB gzip** vs. three.js 367 KiB, PlayCanvas 744 KiB, and Babylon.js 1,947 KiB ([bundle sizes](bench/results/release-050-r2-bundle.md), [benchmarks](bench/results/README.md)).
- **Code builders or streaming `.bin` packs.** Create meshes directly with `geometry.*`, `createModel`, and `buildMesh`, or bake `.glb` files ahead of time with `npx zorzajs pack` so quantized buffers stream straight to the GPU without browser glTF parsing or HTTP `Range` requests.
- **Built for restrictive iframes and deterministic replays.** Runs inside opaque-origin sandboxed iframes (strict CSP, no `eval`, no `SharedArrayBuffer`, no engine-spawned workers). `zorzajs/physics` and `zorzajs/physics2d` replay bit-identically across Node and Chrome with binary snapshots.

> [!TIP]
> **When to pick something else:** if you need WebGL 2 fallback today, a visual scene editor, runtime loading of arbitrary user-uploaded `.glb` files, or a frozen API with a large plugin ecosystem, three.js, Babylon.js, or PlayCanvas will fit better right now.

## Subpaths

Every non-rendering module runs standalone in browsers or Node:

- `zorzajs`: WebGPU forward HDR PBR renderer (shadows, clustered lights, HDR/IBL environments, refractive glass, fog, bloom, DoF, auto exposure, 3D LUTs, GPU billboard particles, HTML anchors)
- `zorzajs/2d`: orthographic 2D WebGPU renderer (atlas sprites, live RGBA textures, line overlays)
- `zorzajs/physics`: deterministic 3D rigid bodies, 7 joint types, water buoyancy, queries, character controller, snapshots
- `zorzajs/physics2d`: deterministic XY rigid bodies, sensors, circle CCD, queries, snapshots
- `zorzajs/anim`: skeletons, clips, layered state graphs, morph weights, material UV tracks, IK, look-at, spring bones
- `zorzajs/audio`: Web Audio buses, ducking, snapshots, spatial sound, procedural reverb, music stems, dialogue queues
- `zorzajs/input`: action maps, contexts, rebinding, pointer-lock look, touch controls, gestures, ray picking, replay
- `zorzajs/geometry` & `zorzajs/asset`: Three.js-compatible primitives and curves, `createModel`, `buildMesh`, `.bin` pack reader
- `zorzajs/core`: allocation-free math (`vec2`/`vec3`/`vec4`/`quat`/`mat4`/`mat34`/`aabb`/`ray`/`color`/`scalar`) and `EngineError`

## Try the examples locally

Runs straight from a clone on Node.js 24+:

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` and swap `?scene=` to try any of the 26 built-in scenes (such as `glass`, `water`, `particles`, `instances100k`, `lights500`, or `daylight`, with optional `&tier=low|medium|high|ultra`). The [2D renderer](examples/2d/) and [2D physics playground](examples/physics2d/) run on the same server.

## Docs

Full [documentation index](docs/README.md):

- [Installing](docs/start/installing.md) · [Quick start](docs/start/quick-start.md) · [Your first game](docs/start/first-game.md) · [Conventions](docs/start/conventions.md) · [Requirements](docs/start/requirements.md)
- [2D and Physics 2D](docs/guides/2d.md) · [Coming from three.js](docs/guides/coming-from-three.md) · [Benchmarks](bench/README.md)
- [API digest](docs/reference/api-digest.md) · [API reference](docs/reference/api-reference.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md)

## License

*Zorza* is Polish for aurora. [MIT](LICENSE).
