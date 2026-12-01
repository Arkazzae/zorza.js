# Quick start

From a clean checkout to a spinning crate on screen, then to the same scene loaded from a pack. It takes a few minutes and installs nothing. It is for someone who writes TypeScript and wants a first picture before reading the guides.

## Before you start

- **Node.js 24 or newer.** Node runs the `.ts` tools and strips types for the browser; there is no install step and no `node_modules`.
- **A browser with WebGPU.** Chrome is what the engine is tested in; see [requirements](requirements.md). Without WebGPU, `createEngine` throws an `EngineError` that names the reason (no secure context, no `navigator.gpu`, no adapter) and what to do; `checkSupport()` reports the same before you start.
- Pages in this repository import the engine by relative path, always with the `.ts` extension, and `tools/build.ts` rewrites those to `.js` in `dist/`. A game in its own repository installs the engine from npm instead (`npm install zorzajs`) and imports `zorzajs` ([Installing](installing.md)).

## 1. See the viewer

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials`. Other scenes: `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `particles`, `primitives`, and `pack`, which draws the pack at `file=<url>`. Add `tier=low|medium|high|ultra` to change the [quality tier](../guides/post-processing-and-quality.md#quality-tiers). Drag to orbit, right-drag or Shift-drag to pan, wheel to zoom towards the cursor; on a touch screen one finger orbits and two pinch and pan.

`--mode plain` serves `dist/` directly. Without it the server runs in `opaque` mode, which puts the page in a sandboxed frame like a restrictive host does ([guide](../guides/restrictive-embeds.md)); its address is `http://localhost:4180/?page=examples/viewer/index.html&scene=materials`, and `http://localhost:4180/` lists the pages.

The animation, audio, input and lifecycle pages are under `examples/` too; they are worked examples for their [guides](../README.md#guides).

## 2. A minimal game

`tools/build.ts` builds `src/`, `shaders/` and `examples/`, so a first page that uses this checkout lives under `examples/`. (In a game of your own, with the engine [installed](installing.md), the imports below become `from 'zorzajs'`; the two helpers from `examples/shared/` are example code that is not in the package.) Create `examples/hello/index.html`:

```html
<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Hello, Zorza</title>
<style>
  html, body { margin: 0; height: 100%; background: #0b0a09; color: #d8d2c8; font: 14px ui-monospace, monospace; }
  canvas { display: block; width: 100vw; height: 100vh; }
</style>
</head>
<body>
<canvas id="view"></canvas>
<script type="module" src="./main.js"></script>
</body>
</html>
```

and `examples/hello/main.ts`:

```ts
import { createEngine, lookAt } from '../../src/engine.ts';
import { box, builder, finish, plane } from '../shared/mesh-gen.ts';
import { addMaterial, addMesh, addStatic, contentBuilder, finishContent, srgb } from '../shared/content.ts';

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine = await createEngine(canvas, {
    tier: 'high',
    onError: (message) => console.error(message),
  });

  // Content: a ground that never moves (a static) and a crate that does (a dynamic instance).
  const c = contentBuilder();
  const stone = addMaterial(c, { name: 'stone', baseColorFactor: srgb(150, 146, 138), roughnessFactor: 0.9 });
  const paint = addMaterial(c, { name: 'paint', baseColorFactor: srgb(200, 60, 40), roughnessFactor: 0.4 });
  let b = builder();
  plane(b, 20, 20, 1, 1, 1);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: stone })) });
  b = builder();
  box(b, 1, 1, 1);
  addMesh(c, finish(b, 'crate', { material: paint }));
  c.lights.push({
    kind: 'directional', position: [0, 0, 0], range: 0, direction: [-0.45, -1, -0.35],
    color: [1, 0.94, 0.85], intensity: 3, layer: 0,
  });

  const scene = await engine.createScene(finishContent(c));
  const crate = scene.spawn('crate');

  const camera = engine.createCamera();
  lookAt(camera, 3, 2.5, 5, 0, 0.5, 0);

  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);

  engine.start(scene, camera, (_dt, time) => {
    const half = time * 0.4; // half of the turning angle, in radians
    scene.setTransform(crate, 0, 0.5, 0, 0, Math.sin(half), 0, Math.cos(half), 1);
  });
}

main().catch((e: unknown) => {
  document.body.textContent = e instanceof Error ? e.message : String(e);
});
```

Build and open it:

```sh
node tools/build.ts
node tools/serve.ts --mode plain
# http://localhost:4180/examples/hello/index.html
```

What each part does:

| Step | Notes |
| --- | --- |
| `createEngine(canvas, options)` | Requests the adapter and device, configures the canvas and compiles the base pipelines. `tier` defaults to `'high'`. `onError` receives every uncaptured GPU error. |
| `contentBuilder`, `addMaterial`, `builder`, `finish`, `box`, `plane` | Helpers from `examples/shared/` that assemble a `SceneContent` by hand. They are example code, not engine API: the shape helpers fill arrays and `finish` hands them to the engine's [`buildMesh`](../guides/geometry-in-code.md). A real game loads a [pack](../guides/assets-and-packs.md), or calls `buildMesh` with geometry it makes itself. Colours are linear, so `srgb()` converts from 8-bit values. |
| `addStatic` | A static placement: it never moves after `createScene` and is merged into culled chunk geometry. |
| a light with `kind: 'directional'` | `position` and `range` are required by the type and ignored for a directional light; `direction` is where its light travels. See [lights](../guides/lights-and-shadows.md). |
| `engine.createScene(content)` | Uploads the content and compiles the pipelines it needs. Asynchronous. |
| `scene.spawn('crate')` | A dynamic instance of the mesh named `crate`. It returns a handle, a small integer, which every later call takes. A mesh that is placed as a static cannot be spawned, which is why `crate` is not. |
| `engine.resize(cssWidth, cssHeight, dpr)` | Sets the canvas backing store. Call it at start and when the canvas changes size. |
| `engine.start(scene, camera, update)` | Runs the `requestAnimationFrame` loop. `update(dt, time)` runs first in each frame, with seconds. |
| `scene.setTransform(handle, px, py, pz, qx, qy, qz, qw, scale)` | Units are metres, +Y is up and -Z is forward; the quaternion is `[x, y, z, w]`. The turn here is about +Y. |

Nothing in `update` allocates. Keep it that way: it is the rule that keeps garbage collection out of the frame ([performance](../guides/performance.md)).

## 3. The same scene from a pack

A pack is what a real game ships: geometry already in GPU layout, images stored as they are, a table of contents in front. Convert a prepared GLB once, with the packer:

```sh
node tools/pack.ts crate.glb --out examples/hello/level.bin --stats
```

(`node tools/build.ts` copies every file under `examples/` that is not TypeScript to `dist/` unchanged, so this pack ends up at `dist/examples/hello/level.bin`. Run the build again after repacking.)

Load it in place of the hand-made content:

```ts
import { fetchPackStream, placeModel } from '../../src/asset/pack-reader.ts';

const pack = await fetchPackStream(new URL('./level.bin', import.meta.url).href, {
  onProgress: (loaded, total) => console.log(`${Math.round((100 * loaded) / total)} %`),
});
const content = await pack.content();
const scene = await engine.createScene({
  meshes: content.meshes,
  textures: content.textures,
  materials: content.materials,
  statics: placeModel(content, 'crate', [0, 0, 0]),   // every static mesh of the model 'crate', once
  lights: [{
    kind: 'directional', position: [0, 0, 0], range: 0, direction: [-0.45, -1, -0.35],
    color: [1, 0.94, 0.85], intensity: 3, layer: 0,
  }],
});
```

`placeModel` places the model's static meshes. To get a moving instance instead, leave the model out of `statics` and spawn it, by mesh index (`content.models.get('crate')!.meshes[0]`) or, for a model that is a single mesh, by name (`scene.spawn('crate')`). The [assets guide](../guides/assets-and-packs.md) covers models with several meshes, skeletons and warnings.

## 4. Clean up

```ts
scene.destroy();    // the level ends: its GPU memory is released, its handles are dead
engine.destroy();   // the page drops the canvas: the device is destroyed
```

Both are safe to call twice. See [scenes and instances](../guides/scenes-and-instances.md#teardown).

## Where to go next

| You want | Read |
| --- | --- |
| Many things appearing and disappearing, things carried by other things, labels over objects | [Scenes and instances](../guides/scenes-and-instances.md) |
| To know what the engine does to a glTF material | [Materials and textures](../guides/materials-and-textures.md) |
| Lights and shadows | [Lights and shadows](../guides/lights-and-shadows.md) |
| Bloom, tone mapping, a colour grade, a frame-time budget | [Post-processing and quality tiers](../guides/post-processing-and-quality.md) |
| Characters | [Animation](../guides/animation.md) |
| Sound and controls | [Audio](../guides/audio.md), [Input](../guides/input.md) |
| To run in a sandboxed frame | [Restrictive embeds](../guides/restrictive-embeds.md) |
| The whole API | [API reference](../reference/api-reference.md) |
