<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/banner-dark.svg">
    <img alt="Zorza.js" src="docs/assets/brand/banner-light.svg" width="100%">
  </picture>
</h1>

<p align="center">
  <strong>A TypeScript game engine for WebGPU and WebGL 2.</strong><br>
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

Build a 3D scene, draw a changing 2D world or use the physics, animation, audio and input modules separately. Zorza tries WebGPU first and falls back to WebGL 2. For the API that matches your installed version, open the documentation at its [release tag](https://github.com/Arkazzae/zorza.js/tags).

## Spin a cube in JavaScript

In an existing browser project, run `npm install zorzajs`. To start in an empty directory with Vite, run these commands.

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

## Why Zorza?

- **Reusable storage.** Transforms, bounds, joints and particles live in pre-sized typed arrays. Integer handles let you update them in place.
- **Control over startup.** Declare shader variants at engine or scene creation. Await `scene.ready` before drawing a 2D scene with new variants. Check `engine.stats.lateCompiles` to see whether compilation reached a frame. The [package checks](docs/development/setup-and-testing.md) measure the initial download separately for each renderer and backend.
- **Data-driven 2D worlds.** Upload a grid of material IDs or temperatures, colour it with a palette and update just the tiles that changed. The [two interactive worlds](examples/2d-worlds/) also show camera controls, labels, minimaps and PNG export.
- **Code builders or streaming `.bin` packs.** Create meshes directly with `geometry.*`, `createModel`, and `buildMesh`, or bake `.glb` files ahead of time with `npx zorzajs pack` so quantized buffers stream straight to the GPU without browser glTF parsing or HTTP `Range` requests.
- **Built for restrictive iframes and deterministic replays.** Runs inside opaque-origin sandboxed iframes (strict CSP, no `eval`, no `SharedArrayBuffer`, no engine-spawned workers). `zorzajs/physics` and `zorzajs/physics2d` replay bit-identically across Node and Chrome with binary snapshots.

## Modules

Import the 3D engine from `zorzajs` and the 2D renderer from `zorzajs/2d`. The [package entries](docs/start/installing.md#package-entries) let you use subsystems independently. Both physics engines also run in Node.

In 0.7.1, [`tessellate`](docs/reference/api/content-and-geometry.md#tessellation-and-height-displacement) in `zorzajs/geometry` can refine part of a static mesh and displace it with a height map. Run it at load time to give the mesh a new silhouette that also appears in its shadow. For finer details, a [material hook](docs/reference/api/engine-and-scene.md#portable-shader-hooks) can adjust the UVs shared by the material's maps.

[Diffuse global illumination](docs/reference/api/gi.md) and [volumetric media](docs/reference/api/engine-and-scene.md#volumetric-media) remain experimental. So is the new [`zorzajs/pack`](docs/reference/api/pack.md), the packer as a library: it turns a GLB into a pack in the browser, without WebAssembly or anything to configure. The [verification record](docs/development/status-0.7.1.md) covers the tested configurations and limits.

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

[Documentation index](docs/README.md) · [0.7.1 release notes and upgrade guide](docs/development/release-notes-0.7.1.md)

- [Installing](docs/start/installing.md) · [Quick start](docs/start/quick-start.md) · [Your first game](docs/start/first-game.md) · [Conventions](docs/start/conventions.md) · [Requirements](docs/start/requirements.md)
- [2D and Physics 2D](docs/guides/2d.md) · [Coming from three.js](docs/guides/coming-from-three.md) · [Benchmarks](bench/README.md)
- [API digest](docs/reference/api-digest.md) · [API reference](docs/reference/api-reference.md) · [Architecture](ARCHITECTURE.md) · [Contributing](CONTRIBUTING.md)

## License

*Zorza* is Polish for aurora. [MIT](LICENSE).
