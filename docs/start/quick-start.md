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
import { buildMesh, createEngine, geometry } from 'zorzajs';

async function main() {
  const canvas = document.querySelector<HTMLCanvasElement>('#view')!;
  const engine = await createEngine(canvas);
  const scene = await engine.createScene({
    meshes: [
      buildMesh({ name: 'ground', ...geometry.box(20, 1, 20) }),
      buildMesh({ name: 'crate', ...geometry.box(), material: 1 }),
    ],
    materials: [
      { baseColorFactor: [0.3, 0.28, 0.25, 1], roughnessFactor: 0.9 },
      { baseColorFactor: [0.58, 0.045, 0.021, 1], roughnessFactor: 0.4 },
    ],
    statics: [{ mesh: 0, position: [0, -0.5, 0] }],
    lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
  });

  const crate = scene.spawn('crate', { position: [0, 0.5, 0] });
  const camera = engine.createCamera({ position: [3, 2.5, 5], target: [0, 0.5, 0] });

  const resize = () => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);

  engine.start(scene, camera, (_dt, time) => scene.setRotation(crate, 'y', time * 0.8));
}

main();
```

The floor's static description supplies its mesh and position. Without `position`, a static sits at `[0, 0, 0]`. The rotation and scale default to the identity. The crate sits half a meter above the origin and turns around the Y axis at 0.8 radians per second. See [Your first game](first-game.md) to add a controller and physics.

The setup runs inside `main()`: in a Vite build, an entry that awaits at its top level splits the start into many more files. The snippets in the guides await at the top level only to stay short.

## 2. Run the viewer from a clone

From a clone of this repository, build and start the dev server:

```sh
node tools/build.ts
node tools/serve.ts --mode plain
```

Open `http://localhost:4180/examples/viewer/index.html?scene=materials`.

Drag to orbit, right-drag or Shift-drag to pan, and scroll to zoom. You can swap `?scene=` to any of the 26 built-in scenes (`materials`, `stress`, `normals`, `static10k`, `instances100k`, `post`, `dynres`, `shadows`, `sun`, `lights500`, `placement`, `unlit`, `morph`, `specular`, `fog`, `stretch`, `additive`, `uvanim`, `water`, `particles`, `swap`, `procedural`, `primitives`, `daylight`, `glass`, or `pack` with `&file=<url>`) and add `&tier=low|medium|high|ultra` to test quality tiers.

If you omit `--mode plain`, `tools/serve.ts` wraps pages in an opaque-origin sandbox iframe to match restrictive game hosts. Open `http://localhost:4180/` in that mode to browse the example pages in this checkout.

## 3. Load a glTF model from a pack

From your game project, pack the model into a file the browser can stream.

```sh
npx zorzajs pack level.glb --out public/level.bin --stats
```

In Vite, `public/level.bin` is served as `level.bin` beside the game's `index.html`. If you deploy under `/game/`, set Vite's `base` to `'/game/'` or use `'./'` for a build you can move between directories. Resolve the pack URL from the game page, then use its scene descriptions.

```ts
import { fetchPackStream, placeModel } from 'zorzajs';

const pack = await fetchPackStream(new URL('level.bin', document.baseURI).href);
const content = await pack.content();
const scene = await engine.createScene({
  meshes: content.meshes,
  textures: content.textures,
  materials: content.materials,
  statics: placeModel(content, 'level', [0, 0, 0]),
  lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
});
pack.release();
```

Call `scene.destroy()` when unloading a level and `engine.destroy()` when unmounting the game.

Read [Conventions](conventions.md) for axes and color spaces, or see [Coming from three.js](../guides/coming-from-three.md) if you're porting a project.
