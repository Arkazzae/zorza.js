<p align="center">
  <a href="https://zorzajs.vercel.app/">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
      <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/zorzajs"><img src="https://img.shields.io/npm/v/zorzajs?style=flat-square&color=18A46F&labelColor=0F151C&label=npm" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-18A46F?style=flat-square&labelColor=0F151C" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/dependencies-0-18A46F?style=flat-square&labelColor=0F151C" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/WebGPU%20%2B%20WebGL%202-ready-18A46F?style=flat-square&labelColor=0F151C" alt="WebGPU and WebGL 2">
</p>

<p align="center">
  <a href="https://zorzajs.vercel.app/">Website</a> &nbsp;|&nbsp;
  <a href="https://zorzajs.vercel.app/docs/">Docs</a> &nbsp;|&nbsp;
  <a href="https://zorzajs.vercel.app/examples/">Examples</a> &nbsp;|&nbsp;
  <a href="https://zorzajs.vercel.app/playground/">Playground</a> &nbsp;|&nbsp;
  <a href="https://zorzajs.vercel.app/showcase/">Showcase</a>
</p>

<br>

<p align="center">
  <a href="https://zorza-eclipse.vercel.app/">
    <img src="docs/assets/eclipse-still.jpg" alt="Eclipse: a real-time flight over floating forested islands and a waterfall, rendered in Zorza.js." width="680">
  </a><br>
  <sub><a href="https://zorza-eclipse.vercel.app/"><strong>Play Eclipse</strong></a> · Real-time WebGPU flight demo built with Zorza.js · <a href="https://zorzajs.vercel.app/showcase/">More in Showcase →</a></sub>
</p>

# Zorza.js

> A fast, self-contained 3D & 2D game engine for WebGPU and WebGL 2. Zero runtime dependencies, zero WebAssembly.

- **WebGPU first, WebGL 2 fallback.** One codebase and one asset pack format across both backends.
- **Tiny startup.** CI holds the first download to **121.9 kB** (3D WebGPU), **82.6 kB** (3D WebGL 2) or **21.3 kB** (2D), Brotli-compressed, with zero dependencies ([limits](tools/start-ceiling.json)).
- **Modern 3D rendering.** PBR & refractive glass, clustered lighting, cascaded shadows, GPU particles, TAA, portals, and world streaming.
- **Standalone 2D renderer.** Sprites, shape batches, data textures, palettes, text, and bloom (`zorzajs/2d`), without loading the 3D renderer.
- **Deterministic physics.** Built-in 3D (`zorzajs/physics`) and 2D (`zorzajs/physics2d`) rigid bodies, joints, queries, CCD, and bit-identical replays.
- **Complete game kit.** Skeletal animation & IK, spatial Web Audio, unified input & replay, procedural geometry, and adaptive tessellation.
- **Frame diagnostics.** Check `stats.lateCompiles` for shader compilation after startup. See [measured frame loops](docs/development/status-0.8.0.md) for GPU and allocation results.
- **Portal & embed ready.** Runs inside opaque-origin sandboxed iframes under strict CSP, with streaming `.bin` packs.

Everything is written in tree-shakeable TypeScript. Import only what your game uses and let your bundler drop the rest.

## Setup

Start a new game from one of six JavaScript or TypeScript templates in one command:

```sh
npx zorzajs init my-game
cd my-game && npm install && npm run dev
```

Or add Zorza.js to an existing project:

```sh
npm install zorzajs
```

Prefer no build step? Grab `zorza-standalone.zip` from [GitHub Releases](https://github.com/Arkazzae/zorza.js/releases) for drop-in ES modules ([Standalone guide](docs/start/standalone.md)).

## Spin a cube in JavaScript

In a Vite project (`npm init -y && npm install zorzajs && npm install -D vite`), add `<canvas id="view"></canvas><script type="module" src="./main.js"></script>` to `index.html` and save the code below as `main.js`. For TypeScript, use `main.ts` in both places.

<!-- first-mesh -->

```js
import { buildMesh, createEngine, geometry } from 'zorzajs';

async function main() {
  const canvas = document.querySelector('#view');
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Missing canvas#view');
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
    materials: [{ color: [0.6, 0.12, 0.08], roughness: 0.4 }],
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
  });
  const cube = scene.add('cube');
  const camera = engine.createCamera({ position: [2.5, 2, 3.5] });
  const resize = () => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);
  engine.start(scene, camera, (_dt, time) => cube.rotation.set(0, time, 0));
}
main();
```

Run `npx vite`, or open the **[live Playground](https://zorzajs.vercel.app/playground/)** to experiment right in your browser.

## Load a GLB model

Pack assets ahead of time with `npx zorzajs pack`, or pack a `.glb` in the browser with `zorzajs/pack` (experimental). The packer is pure TypeScript: it decodes Draco, Meshopt, KTX2 ETC1S/UASTC, Zstd, PNG and HDR, and encodes BC7/BC5, ASTC and ETC2, with no `.wasm` files and no `wasm-unsafe-eval` CSP exception:

```js
import { placeModel } from 'zorzajs';
import { openPack } from 'zorzajs/asset';
import { buildPack } from 'zorzajs/pack';

const bytes = new Uint8Array(await (await fetch('/model.glb')).arrayBuffer());
const packed = buildPack([{ file: 'model.glb', bytes }]);
const pack = await openPack(packed.bytes);
try {
  const content = await pack.content();
  const statics = placeModel(content, pack.toc.models[0].name, [0, 0, 0]);
  const scene = await engine.createScene({ ...content, statics });
  engine.start(scene, engine.createCamera({ position: [0, 1, 5] }));
} finally {
  pack.release();
}
```

## Explore

- **Learn:** [Quick start](https://zorzajs.vercel.app/docs/3d/guides/quick-start/) · [Your first game](https://zorzajs.vercel.app/docs/3d/guides/first-game/) · [Coming from three.js](https://zorzajs.vercel.app/docs/3d/guides/coming-from-three/) · [2D & Physics 2D](https://zorzajs.vercel.app/docs/2d/guides/2d/)
- **Reference:** [Full Documentation](https://zorzajs.vercel.app/docs/) · [API Reference](https://zorzajs.vercel.app/docs/3d/api/api-reference/) · [0.8.0 Release Notes](docs/development/release-notes-0.8.0.md)
- **Modules:** `zorzajs` · `zorzajs/2d` · `zorzajs/physics` · `zorzajs/physics2d` · `zorzajs/anim` · `zorzajs/audio` · `zorzajs/input` · `zorzajs/geometry` · `zorzajs/asset` · `zorzajs/core` · experimental `zorzajs/gi`, `zorzajs/materials`, `zorzajs/pack`
- **Benchmarks & Internals:** [Measurements](bench/results/README.md) · [Architecture](ARCHITECTURE.md) · [Clean-room internals](docs/architecture/clean-room.md) · [Markdown docs index](docs/README.md)

### Run the examples locally

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` (Node.js 24+).

## Contributing

Bug reports, benchmarks, examples, and PRs are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [ARCHITECTURE.md](ARCHITECTURE.md) before opening a pull request.

## License

*Zorza* is Polish for aurora. Released under the [MIT License](LICENSE).
