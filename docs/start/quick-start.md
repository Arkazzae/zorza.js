# Quick start

Get the built-in viewer running, render a spinning crate with the public API, and load a binary asset pack.

## Prerequisites

- **Node.js 24+** (runs the TypeScript tools directly with no install step)
- **A browser with WebGPU** served from `localhost` or `https://` ([Requirements](requirements.md))

## 1. Run the viewer

From a clone of this repository:

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials`.

- Switch scenes with `?scene=<name>`: `materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `particles`, `swap`, `procedural`, `primitives`, `pack` (with `&file=<url>`).
- Switch quality tier with `&tier=low|medium|high|ultra`.
- Controls: left-drag to orbit, right-drag or Shift-drag to pan, scroll wheel to zoom.

Without `--mode plain`, `tools/serve.ts` runs in `opaque` mode (a sandboxed iframe matching restrictive game hosts). Open `http://localhost:4180/` to browse all example pages (`viewer`, `anim`, `audio`, `input`, `lifecycle`).

## 2. Render a spinning crate

In a Vite / TypeScript project after `npm install zorzajs` ([Installing](installing.md)), create a canvas and run this script:

```ts
import {
  buildMesh,
  createEngine,
  geometry,
  lookAt,
  type MaterialDesc,
  type SceneContent,
} from 'zorzajs';
import { color } from 'zorzajs/core';

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas, {
    tier: 'high',
    onError: (msg) => console.error(msg),
  });

  const groundColor = color.fromHex(new Float32Array(3), 0x96928a);
  const crateColor = color.fromHex(new Float32Array(3), 0xc83c28);

  const materials: MaterialDesc[] = [
    {
      name: 'stone',
      baseColorFactor: [groundColor[0], groundColor[1], groundColor[2], 1],
      emissiveFactor: [0, 0, 0],
      roughnessFactor: 0.9,
      metallicFactor: 0,
      normalScale: 1,
      occlusionStrength: 1,
      alphaMode: 'opaque',
      alphaCutoff: 0.5,
      doubleSided: false,
    },
    {
      name: 'paint',
      baseColorFactor: [crateColor[0], crateColor[1], crateColor[2], 1],
      emissiveFactor: [0, 0, 0],
      roughnessFactor: 0.4,
      metallicFactor: 0,
      normalScale: 1,
      occlusionStrength: 1,
      alphaMode: 'opaque',
      alphaCutoff: 0.5,
      doubleSided: false,
    },
  ];

  const ground = buildMesh({
    name: 'ground',
    ...geometry.plane(20, 20),
    material: 0,
  });
  const crateMesh = buildMesh({
    name: 'crate',
    ...geometry.box(1, 1, 1),
    material: 1,
  });

  const content: SceneContent = {
    meshes: [ground, crateMesh],
    textures: [],
    materials,
    statics: [
      {
        mesh: 0,
        position: [0, 0, 0],
        // PlaneGeometry faces +Z; rotate -90° around X so it lies flat facing +Y.
        rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2],
        scale: 1,
      },
    ],
    lights: [
      {
        kind: 'directional',
        position: [0, 0, 0],
        range: 0,
        direction: [-0.45, -1, -0.35],
        color: [1, 0.94, 0.85],
        intensity: 3,
        layer: 0,
      },
    ],
  };

  const scene = await engine.createScene(content);
  const crate = scene.spawn('crate');

  const camera = engine.createCamera();
  lookAt(camera, 3, 2.5, 5, 0, 0.5, 0);

  const resize = (): void => {
    engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  };
  resize();
  new ResizeObserver(resize).observe(canvas);

  engine.start(scene, camera, (_dt, time) => {
    const half = time * 0.4;
    scene.setTransform(crate, 0, 0.5, 0, 0, Math.sin(half), 0, Math.cos(half), 1);
  });
}

main().catch((err) => {
  document.body.textContent = err instanceof Error ? err.message : String(err);
});
```

Key concepts shown above:

- **`createEngine(canvas, options)`** initializes WebGPU, configures the canvas, and compiles base pipelines.
- **`geometry.box` / `geometry.plane` + `buildMesh`** build GPU-ready `MeshDesc` records with Three.js-compatible dimensions.
- **`content.statics`** holds immovable world geometry (merged into culled chunks at scene build).
- **`scene.spawn('crate')`** creates a dynamic instance and returns an integer handle. A mesh merged into statics cannot also be spawned unless `keepMergedSources: true` is set in `SceneOptions`.
- **`engine.start(scene, camera, update)`** runs the frame loop. Keep `update` allocation-free to avoid GC hitches.

## 3. Load a glTF model via an asset pack

Convert a `.glb` file into a `.bin` pack ahead of time:

```sh
node tools/pack.ts level.glb --out public/level.bin --stats
```

Stream it in the browser and place its static meshes:

```ts
import { fetchPackStream, placeModel } from 'zorzajs';

const pack = await fetchPackStream(new URL('./level.bin', import.meta.url).href);
const content = await pack.content();

const scene = await engine.createScene({
  meshes: content.meshes,
  textures: content.textures,
  materials: content.materials,
  statics: placeModel(content, 'level', [0, 0, 0]),
  lights,
});
pack.release(); // free decoded CPU buffers after GPU upload
```

When switching levels or unmounting the canvas, release all GPU resources with one call:

```ts
scene.destroy();
engine.destroy();
```

## Next steps

- Build a playable mini-scene with controls and physics in [Your first game](first-game.md).
- Check coordinate axes, units, and color spaces in [Conventions](conventions.md).
- Coming from three.js? See [Coming from three.js](../guides/coming-from-three.md).
