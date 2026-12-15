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
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/eclipse-still.jpg">
      <img src="docs/assets/eclipse.gif" alt="Eclipse — a real-time flight over floating forested islands and a waterfall, rendered in Zorza.js." width="680">
    </picture>
  </a><br>
  <sub><a href="https://zorza-eclipse.vercel.app/"><strong>Play Eclipse</strong></a> — real-time WebGPU flight demo built with Zorza.js · <a href="https://zorzajs.vercel.app/showcase/">More in Showcase →</a></sub>
</p>

# Zorza.js

> A fast, self-contained 3D & 2D game engine for WebGPU and WebGL 2 — zero runtime dependencies, zero WebAssembly.

- **WebGPU first, WebGL 2 fallback** — one codebase and one asset pack format across both backends
- **Tiny startup** — starts in **113 kB** (3D WebGPU), **76 kB** (3D WebGL 2), or **20 kB** (2D, Brotli) with zero dependencies
- **Modern 3D rendering** — PBR & refractive glass, clustered lighting, cascaded shadows, GPU particles, TAA, portals & world streaming
- **Standalone 2D renderer** — sprites, shape batches, data textures, palettes, text & bloom (`zorzajs/2d`), sharing zero runtime code with 3D
- **Built-in deterministic physics** — 3D (`zorzajs/physics`) and 2D (`zorzajs/physics2d`) rigid bodies, joints, queries, CCD & bit-identical replays
- **Complete game kit** — skeletal animation & IK, spatial Web Audio, unified input & replay, procedural geometry & adaptive tessellation
- **Zero-hitch runtime** — shaders compile before frame one (`stats.lateCompiles === 0`) and frame loops stay allocation-free
- **Portal & embed ready** — runs inside opaque-origin sandboxed iframes under strict CSP, with streaming `.bin` packs

Everything is written in clean, tree-shakeable TypeScript — import only what your game needs and let your bundler drop the rest.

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

In a Vite project (`npm init -y && npm install zorzajs && npm install -D vite`), add a `<canvas id="view">` in `index.html` and save this as `main.js` (works identically in TypeScript):

<!-- first-mesh -->

```js
import { buildMesh, createEngine, geometry } from 'zorzajs';

async function main() {
  const canvas = document.querySelector('#view');
  if (!(canvas instanceof HTMLCanvasElement)) throw new Error('Missing canvas#view');
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
    materials: [{ baseColorFactor: [0.6, 0.12, 0.08, 1], roughnessFactor: 0.4 }],
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
  });
  const cube = scene.spawn('cube');
  const camera = engine.createCamera({ position: [2.5, 2, 3.5] });
  const resize = () => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);
  engine.start(scene, camera, (_dt, time) => scene.setRotation(cube, 'y', time));
}
main();
```

Run `npx vite` — or open the **[live Playground](https://zorzajs.vercel.app/playground/)** to experiment right in your browser.

## Explore

- **Learn:** [Quick start](https://zorzajs.vercel.app/docs/3d/guides/quick-start/) · [Your first game](https://zorzajs.vercel.app/docs/3d/guides/first-game/) · [Coming from three.js](https://zorzajs.vercel.app/docs/3d/guides/coming-from-three/) · [2D & Physics 2D](https://zorzajs.vercel.app/docs/2d/guides/2d/)
- **Reference:** [Full Documentation](https://zorzajs.vercel.app/docs/) · [API Reference](https://zorzajs.vercel.app/docs/3d/api/api-reference/) · [0.7.2 Release Notes](docs/development/release-notes-0.7.2.md)
- **Modules:** `zorzajs` · `zorzajs/2d` · `zorzajs/physics` · `zorzajs/physics2d` · `zorzajs/anim` · `zorzajs/audio` · `zorzajs/input` · `zorzajs/geometry` · `zorzajs/asset` · `zorzajs/core` · plus experimental `zorzajs/gi`, `zorzajs/materials`, and `zorzajs/pack`
- **Benchmarks & Internals:** [Measurements](bench/results/README.md) · [Architecture](ARCHITECTURE.md) · [Markdown docs index](docs/README.md)

<details>
<summary>Run repository examples locally</summary>

### Run the examples locally

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` (Node.js 24+).

</details>

## Contributing

Bug reports, benchmarks, examples, and PRs are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) and [ARCHITECTURE.md](ARCHITECTURE.md) before opening a pull request.

## License

*Zorza* is Polish for aurora. Released under the [MIT License](LICENSE).
