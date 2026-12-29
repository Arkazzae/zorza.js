# Quick start

Use a [WebGPU or WebGL 2 browser](requirements.md) and a development server on `localhost` or HTTPS. The engine picks WebGPU when available and falls back to WebGL 2 automatically.

## 1. Render a spinning crate

In a Vite project (`npm install zorzajs` and `npm install -D vite`), save this page as `index.html`. It holds the canvas the engine draws to and loads the game as a module.

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>Spinning crate</title>
    <style>
      html, body { margin: 0; height: 100%; }
      #view { display: block; width: 100%; height: 100%; }
    </style>
  </head>
  <body>
    <canvas id="view"></canvas>
    <script type="module" src="./main.ts"></script>
  </body>
</html>
```

Save the game beside it as `main.ts`, then run `npx vite`. See [Installing](installing.md) for TypeScript setup.

```ts
import { createEngine, geometry } from 'zorzajs';

async function main() {
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    materials: {
      stone: { color: '#958d89', roughness: 0.9 },
      paint: { color: '#c83c27', roughness: 0.4 },
    },
    meshes: {
      ground: { ...geometry.box(20, 1, 20), material: 'stone' },
      crate: { ...geometry.box(), material: 'paint', pick: true },
    },
    statics: [{ mesh: 'ground', position: [0, -0.5, 0] }],
    lights: { sun: { kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 } },
  });

  const crate = scene.add('crate', { position: [0, 0.5, 0] });
  crate.on('click', () => { crate.rotation.x += Math.PI / 2; });
  const camera = engine.createCamera({ position: [3, 2.5, 5], target: [0, 0.5, 0] });

  engine.start(scene, camera, dt => { crate.rotation.y += dt * 0.8; });
}

main();
```

Click the crate to tip it a quarter turn. `pick: true` keeps its triangles for pointer events. The loop also turns it around Y at 0.8 radians per second. The object returned by `scene.add` exposes its current pose, so each edit changes just one axis.

Use `statics` for the floor. Without `position` it sits at the origin. Lowering its centre by half a metre puts the top at zero. Try `scene.lights.sun.intensity = 5` to brighten both objects.

With CSS dimensions and no `width` or `height` attributes, the engine follows the canvas size. Use [manual sizing](../reference/api/engine.md) for a canvas without layout. Continue to [Your first game](first-game.md) for controls and physics or [2D](../guides/2d.md) for sprites.

Move the camera with `lookAt`: first the eye, then the point it looks at.

```ts
import { lookAt } from 'zorzajs';

lookAt(camera, 0, 6, 8, 0, 0, 0);
```

`camera.position` and `camera.target` are plain `Float32Array`s, unlike the `position` of an object. `camera.position.set(x, y, z)` does not move the camera: it throws a `RangeError` or writes nothing.

The setup runs inside `main()`: in a Vite build, an entry that awaits at its top level splits the start into many more files. The snippets in the guides await at the top level only to stay short.

## 2. Run the viewer from a clone

From a clone of this repository, build and start the dev server:

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials`.

Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. Use `&tier=low|medium|high|ultra` for quality settings. Set `?scene=` to one of the viewer scenes.

- `materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`
- `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `water`, `particles`, `swap`, `procedural`, `primitives`, `daylight`, `glass`, or `pack` with `&file=<url>`.

If you omit `--mode plain`, `tools/serve.ts` wraps pages in an opaque-origin sandbox iframe to match restrictive game hosts. Open `http://localhost:4180/` in that mode to browse the example pages in this checkout.

## 3. Load a glTF model from a pack

From your game project, pack the model into a file the browser can stream.

```sh
npx zorzajs pack level.glb --out public/level.bin --stats
```

For a level with fixed scenery, keep the page and engine from step 1. Add `loadModel` to the import from `zorzajs`. Replace the scene, camera and loop inside `main` with these lines.

```ts
const room = await loadModel(new URL('level.bin', document.baseURI));
const scene = await engine.createScene({
  models: { room },
  statics: [{ model: 'room' }],
  lights: { sun: { kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 } },
});
const camera = engine.createCamera({ position: [3, 2.5, 5] });
engine.start(scene, camera);
```

Choose a camera position that fits your level. For a character, omit the static placement and use `scene.add` with the key you gave the model. See [model animation](../reference/api/scene.md#packed-models) and [loading GLB directly](../guides/packing-in-the-browser.md).

Call `scene.destroy()` when unloading a level and `engine.destroy()` when unmounting the game.

Read [Conventions](conventions.md) for axes and color spaces, or see [Coming from three.js](../guides/coming-from-three.md) if you're porting a project.
