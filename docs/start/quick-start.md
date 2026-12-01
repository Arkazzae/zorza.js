# Quick start

You need Node.js 24+ (for the CLI tools) and a WebGPU browser running on `localhost` or `https://` ([Requirements](requirements.md)).

## 1. Run the viewer

From a clone of this repository, build and start the dev server:

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials`.

Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. You can swap `?scene=` to any of the 25 built-in scenes (`materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `water`, `particles`, `swap`, `procedural`, `primitives`, `daylight`, or `pack` with `&file=<url>`) and add `&tier=low|medium|high|ultra` to test quality tiers.

If you omit `--mode plain`, `tools/serve.ts` wraps pages in an opaque-origin sandbox iframe to match restrictive game hosts. Open `http://localhost:4180/` in that mode to browse all five example pages (`viewer`, `anim`, `audio`, `input`, `lifecycle`).

## 2. Render a spinning crate

In your own Vite or TypeScript project after `npm install zorzajs` ([Installing](installing.md)), put a `<canvas id="view">` on the page and run:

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

Notice how the scene splits into static and dynamic pieces. The ground goes into `content.statics`, so `createScene` merges it into culled chunk geometry and won't let you spawn it later (unless you pass `keepMergedSources: true`). The crate stays unplaced at build time and gets created with `scene.spawn('crate')`, returning a small integer handle you pass to `setTransform`. Keep the `update` callback free of allocations so garbage collection never interrupts a frame.

## 3. Load a glTF model from a pack

Zorza packs glTF files ahead of time instead of parsing them in the browser:

```sh
node tools/pack.ts level.glb --out public/level.bin --stats
```

Stream the pack at runtime, build the scene, and free the decoded CPU buffers once they're on the GPU:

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
pack.release();
```

When switching levels or unmounting the canvas, one call frees everything:

```ts
scene.destroy();
engine.destroy();
```

From here, try [Your first game](first-game.md) to wire up input and physics, read [Conventions](conventions.md) for axes and color spaces, or check [Coming from three.js](../guides/coming-from-three.md) if you're porting an existing project.
