# Zorza.js

A WebGPU game engine for the web, written in TypeScript with no dependencies.

> **Early development.** This is the development version of 0.4.0 (`0.4.0-dev`), and the API will change. Version 0.3.1 has the engine of 0.3.0 unchanged; only the package metadata and the documentation changed. 0.3.0 was tested in Chrome 148 and Chrome for Testing 158 on a Linux desktop with an NVIDIA GPU. It has not been measured on Apple silicon since 0.1.0.

## Design

Zorza is built for games, around a few rules:

- **No allocation in the frame loop.** State lives in typed arrays sized at load time, which keeps garbage collection out of the frame.
- **No shader compilation after loading.** Every pipeline exists before the first frame.
- **Work is done ahead of time.** Assets are converted to a binary pack whose buffers go to the GPU as they are, with nothing to parse in the browser.
- **Cost follows what is visible and what changed,** not the size of the scene.
- **No dependencies.** No runtime or build-time packages, and no WebAssembly.

## What is in it

| Module | State |
| --- | --- |
| Rendering: forward HDR, energy-conserving PBR with footprint-filtered highlights, `KHR_materials_specular`, unlit materials, vertex colours, texture transforms, glTF samplers, morph targets, instancing with per-axis scale and mirrors, culled static geometry | working |
| Shadows, clustered lights, exponential squared fog, post-processing, dynamic resolution | working |
| Asset packs, a glTF converter that expands GPU instancing and turns node animation into a skeleton, and meshes built in code: primitives with three.js's parameters, models of placed parts, arrays (`geometry.box`, `createModel`, `buildMesh`) | working |
| Animation: clips, several clips on one skeleton, blending, morph target weights, IK, spring bones | working |
| Lifecycle: instance removal with generation handles, attachments, anchors for HTML labels, a scene or the engine released with one call (`destroy()`) | working |
| Audio: buses, spatial sound, music, dialogue | working |
| Input: action mapping for keyboard, pointer, gamepad and touch | working |
| Physics: 3D rigid bodies, joints, queries, a character controller, a deterministic step that replays bit for bit | working; dense poured piles do not come to rest yet ([§12](ARCHITECTURE.md#12-physics-srcphysics)) |
| Package: `import … from 'zorzajs'` and the subpaths `zorzajs/anim`, `/audio`, `/input`, `/physics`, `/asset` and `/core`, installed from npm ([npm](#npm)) | working |

Animation, audio, input and physics can be used on their own, without the renderer. [ARCHITECTURE.md](ARCHITECTURE.md) describes how the parts fit together and what is planned next.

## Try it

Node.js 24 or newer is all you need. There is nothing to install.

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Then open `http://localhost:4180/examples/viewer/index.html?scene=materials` in a browser with WebGPU. Other scenes: `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, and `pack`, which draws the pack given by `file=<url>`. The animation, audio, input and lifecycle pages are under `examples/`.

[CONTRIBUTING.md](CONTRIBUTING.md) lists the test, type-check and pack commands.

## Documentation

The [documentation](docs/README.md) has a quick start, guides for each part of the engine, a guide for [coming from three.js](docs/guides/coming-from-three.md), an API and tools reference with a one-screen [API digest](docs/reference/api-digest.md), and notes for working on the engine. [ARCHITECTURE.md](ARCHITECTURE.md) is the contract the code follows.

## Performance

Zorza is measured against three.js, Babylon.js and PlayCanvas on the same scenes and the same hardware. The suite is in [`bench/`](bench/README.md), and the results will be published here, including the scenes where Zorza loses. A quality suite in the same folder draws public Khronos glTF sample models in Zorza, three.js and Babylon.js under the same conditions and compares the pictures (bench/README.md, "Quality suite").

## Requirements

A browser with WebGPU. A reduced WebGL 2 mode for older browsers is planned. A transparent canvas, for a scene drawn over page content, is planned too.

## npm

The package is on npm as [`zorzajs`](https://www.npmjs.com/package/zorzajs). A game installs it and imports it by name:

```sh
npm install zorzajs
```

```ts
import { createEngine, fetchPackStream } from 'zorzajs';
import { createAnimWorld } from 'zorzajs/anim';
```

The entries are `zorzajs`, `zorzajs/anim`, `zorzajs/audio`, `zorzajs/input`, `zorzajs/physics`, `zorzajs/asset`, `zorzajs/geometry` and `zorzajs/core`. From 0.4.0 the npm package is JavaScript with TypeScript declarations: it needs no TypeScript settings, works in any bundler, and imports in plain Node. Before 0.4.0 the npm package is the TypeScript source, as an install from a git tag of this repository is: it needs TypeScript 6 or newer with `allowImportingTsExtensions`, and a bundler that compiles TypeScript in `node_modules`, such as Vite. [Installing](docs/start/installing.md) has the settings, how to pin and update a release, how to install from a git tag of this repository instead, and what to do on `v0.2.0`, which has no package entry.

## Name

*Zorza* is Polish for aurora.

## License

[MIT](LICENSE)

Some files contain code ported from other projects under their own licenses, which [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists with their full texts; the npm package and git installs include it.
