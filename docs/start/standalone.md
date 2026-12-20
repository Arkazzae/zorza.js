# Use Zorza.js without a build step

Download `zorza-standalone.zip` from the assets of a [GitHub release](https://github.com/Arkazzae/zorza.js/releases). Use the guide at the same release tag as the archive. Extract the archive and serve the directory on localhost or HTTPS. For example, with Python 3 installed, run this inside the extracted directory.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [the cube](http://127.0.0.1:8000/) to see a red cube spin. Its code is `main.js`, which imports `./zorza.min.js`; edit it and reload. Browsers can block module imports when you open `index.html` straight from disk. No npm install or TypeScript compiler is required.

## Choose a module

Each JavaScript file below is an independent ES module. To use one, copy into your project:

- the `.js` file from the table below;
- the MIT `LICENSE`, which stays with your distribution;
- for editor completion, its matching `.d.ts` file and the whole `types/` directory.

For a renderer in TypeScript 5.x, also [configure `@webgpu/types`](installing.md#typescript-bundlers-and-node).

| File | Equivalent npm import |
| --- | --- |
| `zorza.js` or `zorza.min.js` | `zorzajs` |
| `zorza.2d.min.js` | `zorzajs/2d` |
| `zorza.physics.min.js` | `zorzajs/physics` |
| `zorza.physics2d.min.js` | `zorzajs/physics2d` |

For a 2D project, load your own `main.js` with `<script type="module" src="./main.js"></script>` and import only the 2D module.

```js
import { createEngine2D } from './zorza.2d.min.js';
const engine = await createEngine2D(document.querySelector('#view'));
```

A physics file runs on its own, without either renderer:

```js
import { World } from './zorza.physics.min.js';
const world = new World();
world.step(1 / 60); // advance 1/60 s, in fixed steps
```

`zorza.js` and `zorza.min.js` print short error codes; look them up in the [error reference](../reference/errors.md). `zorza.js` is not minified and keeps descriptive variable names, so use it for debugging. Each renderer file contains both the WebGPU and the WebGL 2 backend, so the first download includes both.

Each file has its own module state and error classes. An error from the 2D module can fail an `instanceof EngineError` check against the 3D module. Use the [npm package](installing.md) for shared class identity, on-demand loading, additional modules or the asset CLI.

To build the archive yourself from a clone, see [Setup and testing](../development/setup-and-testing.md#build-the-standalone-archive).
