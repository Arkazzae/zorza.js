<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

<p align="center">
  <strong>A WebGPU and WebGL 2 game engine for JavaScript and TypeScript.</strong><br>
  2D and 3D rendering · Rigid-body physics · No runtime dependencies or WebAssembly
</p>

<p align="center">
  <a href="https://zorza-eclipse.vercel.app/">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset="docs/assets/eclipse-still.jpg">
      <img src="docs/assets/eclipse.gif" alt="The camera climbs over a waterfall to reveal forested islands floating above a valley." width="600">
    </picture>
  </a><br>
  <a href="https://zorza-eclipse.vercel.app/">Play Eclipse</a> · A real-time flight rendered in Zorza.js
</p>

**[JavaScript & TypeScript playground](docs/start/playground.md)** · [Open the live viewer](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=materials) · [Try 2D physics](https://arkazzae.github.io/zorza.js/examples/physics2d/) · [Browse examples](#gallery)

**Start from a ZIP.** Download `zorza-standalone.zip` from the assets of a [GitHub release](https://github.com/Arkazzae/zorza.js/releases) that includes it. Extract the folder, serve it over HTTP and edit `main.js`. [Standalone files and local server](docs/start/standalone.md)

**Start with npm.** Run `npm install zorzajs` in your project. You get JavaScript modules and TypeScript declarations. A bundler can drop unused code and load just the renderer your browser needs.

**Try the 0.7.2 preview.** On `dev`, [build the offline playground](docs/start/playground.md#build-the-site) or [install a local tarball](docs/guides/init.md#try-the-development-build) to try six JavaScript and TypeScript templates and [`zorzajs/simple`](docs/reference/api/simple.md). Once 0.7.2 is on npm, you can start a project from the registry with `npx zorzajs init my-game`.

## Spin a cube in JavaScript

To start in an empty directory with Vite, run these commands.

```sh
npm init -y
npm install zorzajs
npm install --save-dev vite
```

Create `index.html`.

```html
<!doctype html>
<title>Zorza.js cube</title>
<canvas id="view" style="width: 100%; height: 75vh"></canvas>
<script type="module" src="./main.js"></script>
```

Save this as `main.js` next to it. The same code works in TypeScript.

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

Run `npx vite` and open the localhost URL it prints. You should see a spinning red cube. [Build for a static host or make a single JavaScript file](docs/start/installing.md#shipping-a-javascript-game).

## Gallery

Open a scene in your browser. Drag to orbit in the 3D viewer, or try the controls in the 2D examples.

| [500 lights](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=lights500) | [Daylight](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=daylight) | [Materials](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=materials) |
| --- | --- | --- |
| <a href="https://arkazzae.github.io/zorza.js/examples/viewer/?scene=lights500"><img src="docs/assets/gallery/lights500.png" alt="Coloured pools of light among rows of columns"></a> | <a href="https://arkazzae.github.io/zorza.js/examples/viewer/?scene=daylight"><img src="docs/assets/gallery/daylight.png" alt="A city block lit by the sun"></a> | <a href="https://arkazzae.github.io/zorza.js/examples/viewer/?scene=materials"><img src="docs/assets/gallery/materials.png" alt="Rows of spheres with varying metalness and roughness"></a> |
| [Water](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=water) | [Particles](https://arkazzae.github.io/zorza.js/examples/viewer/?scene=particles) | [2D physics](https://arkazzae.github.io/zorza.js/examples/physics2d/) |
| <a href="https://arkazzae.github.io/zorza.js/examples/viewer/?scene=water"><img src="docs/assets/gallery/water.png" alt="Animated water surfaces and a waterfall"></a> | <a href="https://arkazzae.github.io/zorza.js/examples/viewer/?scene=particles"><img src="docs/assets/gallery/particles.png" alt="A fire, a cloud of blue sparks and a shower of embers"></a> | <a href="https://arkazzae.github.io/zorza.js/examples/physics2d/"><img src="docs/assets/gallery/physics2d.png" alt="A tower of boxes and moving platforms"></a> |

### Run the examples locally

From a clone on Node.js 24 or later, run the following commands.

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
node tools/build.ts
node tools/serve.ts --mode plain
```

Open [the viewer](http://localhost:4180/examples/viewer/index.html?scene=materials). Change `?scene=` to `glass`, `water`, `particles` or `instances100k`. Add `&tier=low` to try another quality setting. The [2D renderer](examples/2d/) and [2D physics playground](examples/physics2d/) use the same server.

## Features and status

Zorza tries WebGPU first and falls back to WebGL 2. Import 3D from `zorzajs` and 2D from `zorzajs/2d`. Both physics engines also run in Node.

| Area | Where to start | Status |
| --- | --- | --- |
| Rendering | [3D scenes](docs/guides/scenes-and-instances.md), [2D worlds](docs/guides/2d.md), [materials](docs/guides/materials.md) | [Backend requirements and limits](docs/start/requirements.md) |
| Physics, animation, audio and input | [Independent package entries](docs/start/installing.md#package-entries) | Included in npm |
| Lighting and atmosphere | [Diffuse GI](docs/reference/api/gi.md), [volumetric media](docs/reference/api/engine-and-scene.md#volumetric-media) | Experimental |
| GLB conversion | [Packer](docs/reference/api/pack.md) | CLI included, in-browser packer experimental |

- **Reusable storage.** Transforms, bounds, joints and particles live in pre-sized typed arrays. Integer handles let you update them in place.
- **Control over startup.** Declare shader variants at engine or scene creation. Await `scene.ready` before drawing a 2D scene with new variants. Check `engine.stats.lateCompiles` to see whether compilation reached a frame. The [package checks](docs/development/setup-and-testing.md) measure the initial download separately for each renderer and backend.
- **Data-driven 2D worlds.** Upload a grid of material IDs or temperatures, colour it with a palette and update just the tiles that changed. The [two interactive worlds](examples/2d-worlds/) also show camera controls, labels, minimaps and PNG export.
- **Code builders or streaming `.bin` packs.** Create meshes directly with `geometry.*`, `createModel`, and `buildMesh`, or bake `.glb` files ahead of time with `npx zorzajs pack` so quantized buffers stream straight to the GPU without browser glTF parsing or HTTP `Range` requests.
- **Built for restrictive iframes and deterministic replays.** Runs inside opaque-origin sandboxed iframes (strict CSP, no `eval`, no `SharedArrayBuffer`, no engine-spawned workers). `zorzajs/physics` and `zorzajs/physics2d` replay bit-identically across Node and Chrome with binary snapshots.
- **Surface detail.** Refine a static mesh and its shadow at load time with [`tessellate`](docs/reference/api/content-and-geometry.md#tessellation-and-height-displacement). A [material hook](docs/reference/api/engine-and-scene.md#portable-shader-hooks) can adjust the UVs shared by the material's maps.

## Docs

Open the [documentation index](docs/README.md) at the [tag](https://github.com/Arkazzae/zorza.js/tags) matching your installed version. See the [0.7.2 upgrade notes](docs/development/release-notes-0.7.2.md) for changes since [0.7.1](docs/development/release-notes-0.7.1.md).

- [Installing](docs/start/installing.md) · [Quick start](docs/start/quick-start.md) · [Your first game](docs/start/first-game.md) · [Conventions](docs/start/conventions.md) · [Requirements](docs/start/requirements.md)
- [2D and Physics 2D](docs/guides/2d.md) · [Coming from three.js](docs/guides/coming-from-three.md)
- [API digest](docs/reference/api-digest.md) · [API reference](docs/reference/api-reference.md)

## Benchmarks

Read the [measurements](bench/results/README.md) alongside the [test setups](bench/README.md). Frame times depend on the scene, hardware, backend and adapter. The [3D rendering tests](bench/render.md) describe differences in transform inputs and antialiasing. Compare [physics step times](bench/physics/README.md) alongside settling and constraint error.

## Engine development

[Architecture](ARCHITECTURE.md) · [Verification record](docs/development/status-0.7.2.md) · [Contributing](CONTRIBUTING.md)

## License

*Zorza* is Polish for aurora. [MIT](LICENSE).
