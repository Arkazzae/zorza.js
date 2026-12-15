<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

<p align="center">
  <strong>A modern WebGPU &amp; WebGL 2 game engine for TypeScript and JavaScript.</strong><br>
  3D &amp; 2D rendering · Rigid-body physics · Animation, audio &amp; input · Zero dependencies, zero WebAssembly
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/zorzajs"><img src="https://img.shields.io/npm/v/zorzajs?style=flat-square&color=18A46F&labelColor=0F151C&label=npm" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-18A46F?style=flat-square&labelColor=0F151C" alt="MIT License"></a>
  <img src="https://img.shields.io/badge/dependencies-0-18A46F?style=flat-square&labelColor=0F151C" alt="Zero runtime dependencies">
  <img src="https://img.shields.io/badge/backends-WebGPU%20%2B%20WebGL%202-18A46F?style=flat-square&labelColor=0F151C" alt="WebGPU and WebGL 2">
  <img src="https://img.shields.io/badge/TypeScript-native-18A46F?style=flat-square&labelColor=0F151C" alt="Native TypeScript">
</p>

<p align="center">
  <a href="https://zorzajs.vercel.app/"><strong>Website</strong></a> &nbsp;·&nbsp;
  <a href="https://zorzajs.vercel.app/docs/"><strong>Documentation</strong></a> &nbsp;·&nbsp;
  <a href="https://zorzajs.vercel.app/examples/"><strong>Examples</strong></a> &nbsp;·&nbsp;
  <a href="https://zorzajs.vercel.app/playground/"><strong>Playground</strong></a> &nbsp;·&nbsp;
  <a href="https://zorzajs.vercel.app/showcase/"><strong>Showcase</strong></a>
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

---

## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>WebGPU first, WebGL 2 fallback</strong><br>
      The same game code and asset packs run on WebGPU and WebGL 2. Shaders compile asynchronously before frame one (<code>stats.lateCompiles === 0</code>).
    </td>
    <td width="50%" valign="top">
      <strong>Zero dependencies, zero WebAssembly</strong><br>
      Everything — 3D, 2D, physics, animation, audio, input, and asset tools — is pure TypeScript. Starts in <strong>113 kB</strong> (3D WebGPU), <strong>76 kB</strong> (3D WebGL 2), or <strong>20 kB</strong> (2D, Brotli).
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Modern 3D &amp; data-driven 2D</strong><br>
      Clustered lights, cascaded shadows, PBR + refractive glass, GPU particles, TAA, portals, world streaming, and an independent 2D renderer with sprites, palettes, and bloom.
    </td>
    <td width="50%" valign="top">
      <strong>Handles &amp; allocation-free frame loops</strong><br>
      Transforms, bounds, joints, and particles live in pre-sized typed arrays updated via integer handles — zero steady-state GC pressure.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Deterministic 3D &amp; 2D physics</strong><br>
      Rigid bodies, joints, ray/shape queries, CCD, character controller, and binary snapshots that replay bit-identically across Node and Chrome.
    </td>
    <td width="50%" valign="top">
      <strong>Built for web portals &amp; strict embeds</strong><br>
      Runs inside opaque-origin sandboxed iframes under strict CSP: no <code>eval</code>, no <code>SharedArrayBuffer</code>, no engine-spawned workers, and range-free streaming <code>.bin</code> packs.
    </td>
  </tr>
</table>

---

## Get started

### 1. Scaffold a project (fastest)

```sh
npx zorzajs init my-game
cd my-game && npm install && npm run dev
```

Pick from six JavaScript or TypeScript templates (`3d`, `2d`, `physics`, `first-person`, `third-person`, `empty`). See [Project generator](docs/guides/init.md).

### 2. Add to an existing project

```sh
npm install zorzajs
```

> [!TIP]
> **No bundler?** Download `zorza-standalone.zip` from [GitHub Releases](https://github.com/Arkazzae/zorza.js/releases) for drop-in ES modules. See [Standalone JavaScript](docs/start/standalone.md).

## Spin a cube in JavaScript

In an empty directory with Vite (`npm init -y && npm install zorzajs && npm install -D vite`), create `index.html`:

```html
<!doctype html>
<title>Zorza.js cube</title>
<canvas id="view" style="width: 100%; height: 75vh"></canvas>
<script type="module" src="./main.js"></script>
```

Save this as `main.js` next to it (the same code works in TypeScript):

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

Run `npx vite` and open the localhost URL it prints. You can also try and edit examples live in the **[Playground](https://zorzajs.vercel.app/playground/)**.

---

## Modules

Import only what your game uses — bundlers drop unused modules and backends automatically.

| Package entry | What it provides | Docs |
| --- | --- | --- |
| `zorzajs` | 3D WebGPU/WebGL 2 renderer, PBR & glass, shadows, particles, post-processing, views, streaming | [3D Guide](https://zorzajs.vercel.app/docs/3d/guides/quick-start/) |
| `zorzajs/2d` | Standalone 2D renderer: sprites, shape batches, data textures, palettes, text, bloom | [2D Guide](https://zorzajs.vercel.app/docs/2d/guides/2d/) |
| `zorzajs/physics` | 3D rigid-body physics, joints, queries, CCD, buoyancy, character controller | [Physics Guide](https://zorzajs.vercel.app/docs/physics/guides/physics/) |
| `zorzajs/physics2d` | 2D rigid bodies, contacts, sensors, queries, CCD, deterministic snapshots | [Physics 2D API](https://zorzajs.vercel.app/docs/physics2d/api/physics2d/) |
| `zorzajs/anim` | Skeletons, clips, layered state graphs, morph targets, IK, spring bones | [Animation Guide](https://zorzajs.vercel.app/docs/anim/guides/animation/) |
| `zorzajs/audio` | Web Audio buses, spatial sound, ducking, snapshots, reverb, music stems | [Audio Guide](https://zorzajs.vercel.app/docs/audio/guides/audio/) |
| `zorzajs/input` | Frame snapshots, action maps, gamepad, touch, gestures, pointer lock, replay | [Input Guide](https://zorzajs.vercel.app/docs/input/guides/input/) |
| `zorzajs/geometry` | Primitives, 3D curves, extrusion, `createModel`, `tessellate` & adaptive subdivision | [Geometry Guide](https://zorzajs.vercel.app/docs/geometry/guides/geometry-in-code/) |
| `zorzajs/asset` | Streaming `.bin` pack reader (`fetchPackStream`, `openPack`, `packLevel`) | [Assets Guide](https://zorzajs.vercel.app/docs/asset/guides/assets-and-packs/) |
| `zorzajs/core` | Allocation-free math (`vec2`–`vec4`, `quat`, `mat4`, `aabb`, `ray`, `color`), `Stepper` | [Core API](https://zorzajs.vercel.app/docs/core/api/core/) |
| `zorzajs/gi` | **Experimental.** CPU-traced diffuse global illumination & worker producers | [GI Guide](https://zorzajs.vercel.app/docs/gi/guides/global-illumination/) |
| `zorzajs/materials` | **Experimental.** Ready-made portable shader looks (`matcap`, `toon`, `rim`) | [Materials API](https://zorzajs.vercel.app/docs/materials/api/materials/) |
| `zorzajs/pack` | **Experimental.** In-browser & worker GLB-to-`.bin` asset packer (also `npx zorzajs pack`) | [Packer Guide](https://zorzajs.vercel.app/docs/pack/guides/packing-in-the-browser/) |

---

## Documentation & resources

Browse the searchable documentation, interactive examples, and live playground at **[zorzajs.vercel.app](https://zorzajs.vercel.app/)**, or read the Markdown source directly in [docs/README.md](docs/README.md).

- **Start:** [Quick start](docs/start/quick-start.md) · [Your first game](docs/start/first-game.md) · [Installing](docs/start/installing.md) · [Coming from three.js](docs/guides/coming-from-three.md) · [Conventions](docs/start/conventions.md)
- **Reference:** [API digest](docs/reference/api-digest.md) · [API reference](docs/reference/api-reference.md) · [Error codes](docs/reference/errors.md) · [0.7.2 release notes](docs/development/release-notes-0.7.2.md)
- **Benchmarks & internals:** [Measurements](bench/results/README.md) · [Benchmark setups](bench/README.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md)

<details>
<summary><strong>Run repository examples locally</strong></summary>

### Run the examples locally

From a clone on Node.js 24 or later:

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials` (change `?scene=` to `glass`, `water`, `particles`, or `instances100k`; add `&tier=low` for another quality tier). The [2D renderer](examples/2d/) and [2D physics](examples/physics2d/) examples run on the same server.

</details>

---

## License

*Zorza* is Polish for aurora. Released under the [MIT License](LICENSE).
