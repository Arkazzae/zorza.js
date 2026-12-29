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
- **Modern 3D rendering.** PBR & refractive glass, clustered lighting, cascaded shadows, probes for each room, decals, GPU particles, TAA, temporal upscaling (WebGPU), portals, and world streaming.
- **Standalone 2D renderer.** Sprites, shape batches, data textures, palettes, text, and bloom (`zorzajs/2d`), without loading the 3D renderer.
- **Deterministic physics.** Built-in 3D (`zorzajs/physics`) and 2D (`zorzajs/physics2d`) rigid bodies, joints, queries, CCD, and bit-identical replays.
- **Complete game kit.** Skeletal animation & IK, cloth, route finding, spatial Web Audio, unified input & replay, procedural geometry, and adaptive tessellation.
- **Frame diagnostics.** [`zorzajs/devtools`](docs/reference/api/devtools.md) shows a frame draw by draw, what holds the GPU memory and what makes a frame slow. `stats.lateCompiles` counts shaders compiled after startup. See [measured frame loops](docs/development/status-0.8.0.md) for GPU and allocation results.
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

In a Vite project (`npm init -y && npm install zorzajs && npm install -D vite`), add `<canvas id="view" style="width: 480px; height: 320px"></canvas><script type="module" src="./main.js"></script>` to `index.html` and save the code below as `main.js`. For TypeScript, use `main.ts` in both places.

<!-- first-mesh -->

```js
import { createApp3D, geometry } from 'zorzajs';

async function main() {
  const canvas = document.querySelector('canvas');
  if (!canvas) throw new Error('Missing canvas');
  const app = await createApp3D(canvas, {
    camera: { position: [2.5, 2, 3.5] },
    objects: { cube: { geometry: geometry.box(), material: { color: '#cb613f', roughness: 0.4 } } },
  });
  app.scene.addLight({ kind: 'directional', direction: [-1, -2, -1], intensity: 3 });
  await app.start(dt => { app.objects.cube.rotation.y += dt; });
}
main();
```

Run `npx vite`. Size the canvas with CSS. The engine tracks its size and pixel ratio. To add a floor and make the cube clickable, follow the [quick start](docs/start/quick-start.md).

## Spin a sprite in 2D

Use the same page, put `ship.png` beside `main.js` and replace the script with this example. Click the ship to flip it.

<!-- first-sprite -->

```js
import { createApp2D } from 'zorzajs/2d';

async function main() {
  const canvas = document.querySelector('canvas');
  if (!canvas) throw new Error('Missing canvas');
  const app = await createApp2D(canvas);
  const texture = await app.engine.loadTexture('./ship.png');
  const ship = app.scene.addSprite({ texture, anchor: 0.5, width: 64, height: 64 });
  ship.on('click', () => { ship.flipX = !ship.flipX; });
  await app.start(dt => { ship.rotation += dt; });
}
main();
```

Both loops receive seconds. Move a sprite with `ship.x += 60 * dt` and a 3D object with `app.objects.cube.position.x += 2 * dt`. Use `app.stop()` to pause and `app.destroy()` to release resources. See the [2D guide](docs/guides/2d.md) for groups, labels and physics.

## Load a GLB model

Put a character about two metres tall in `public/hero.glb`. Use the same canvas and replace `main.js` with this script. It plays the first animation if the file has one.

<!-- first-model -->

```js
import { createEngine } from 'zorzajs';
import { loadGlb } from 'zorzajs/pack';

async function main() {
  const canvas = document.querySelector('canvas');
  if (!canvas) throw new Error('Missing canvas');
  const engine = await createEngine(canvas);
  const hero = await loadGlb('hero.glb');
  const scene = await engine.createScene({
    models: { hero },
    lights: { sun: { kind: 'directional', direction: [-1, -2, -1], intensity: 3 } },
  });
  const actor = scene.add('hero');
  const clip = actor.clips[0];
  if (clip) actor.play(clip);
  engine.start(scene, engine.createCamera({ position: [0, 1, 5], target: [0, 1, 0] }));
}
main();
```

`loadGlb` uses the [experimental browser packer](docs/guides/packing-in-the-browser.md). For a game you ship, [pack once](docs/start/quick-start.md#3-load-a-gltf-model-from-a-pack) and use `loadModel` from `zorzajs`. The scene and animation code stays the same.

## Explore

- **Learn:** [Quick start](https://zorzajs.vercel.app/docs/3d/guides/quick-start/) · [Your first game](https://zorzajs.vercel.app/docs/3d/guides/first-game/) · [Coming from three.js](https://zorzajs.vercel.app/docs/3d/guides/coming-from-three/) · [2D & Physics 2D](https://zorzajs.vercel.app/docs/2d/guides/2d/)
- **Reference:** [Full Documentation](https://zorzajs.vercel.app/docs/) · [API Reference](https://zorzajs.vercel.app/docs/3d/api/api-reference/) · [0.9.0 Release Notes](docs/development/release-notes-0.9.0.md) · [0.8.2 Release Notes](docs/development/release-notes-0.8.2.md)
- **Modules:** `zorzajs` · `zorzajs/2d` · `zorzajs/physics` · `zorzajs/physics2d` · `zorzajs/cloth` · `zorzajs/anim` · `zorzajs/audio` · `zorzajs/audio/raw` · `zorzajs/input` · `zorzajs/input/raw` · `zorzajs/geometry` · `zorzajs/controls` · `zorzajs/background` · `zorzajs/upscale` · `zorzajs/decals` · `zorzajs/tone` · `zorzajs/capture` · `zorzajs/editing` · `zorzajs/prefabs` · `zorzajs/variants` · `zorzajs/ui` · `zorzajs/exchange` · `zorzajs/snapshot` · `zorzajs/exr` · `zorzajs/svg` · `zorzajs/font` · `zorzajs/asset` · `zorzajs/core` · `zorzajs/cluster-lod` · `zorzajs/gi` · `zorzajs/gi/worker` · `zorzajs/devtools` · `zorzajs/pass-times` · `zorzajs/screen-effects` · `zorzajs/compute` · `zorzajs/texels` · `zorzajs/video` · `zorzajs/readback` · `zorzajs/lights` · `zorzajs/shadow-slots` · `zorzajs/reflection-probes` · `zorzajs/probe-boxes` · `zorzajs/occlusion` · experimental `zorzajs/water`, `zorzajs/volumes`, `zorzajs/volume-hooks`, `zorzajs/navigation`, `zorzajs/marching-cubes`, `zorzajs/css3d`, `zorzajs/wireframe`, `zorzajs/first-person`, `zorzajs/gi/rays`, `zorzajs/gi/gpu`, `zorzajs/materials`, `zorzajs/pack`, `zorzajs/pack/worker`, `zorzajs/pack/analyze`, `zorzajs/fetch-pack`, `zorzajs/fetch-pack/worker`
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
