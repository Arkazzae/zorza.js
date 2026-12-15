# Use Zorza.js without a build step

Download `zorza-standalone.zip` from a [GitHub release](https://github.com/Arkazzae/zorza.js/releases) that includes it. Extract the archive and serve the directory on localhost or HTTPS. For example, with Python 3 installed, run this inside the extracted directory.

```sh
python3 -m http.server 8000 --bind 127.0.0.1
```

Open [the cube](http://127.0.0.1:8000/) and edit `main.js`. Browsers can block module imports when you open `index.html` directly from disk. No npm install or TypeScript compiler is required.

## Choose a module

Each JavaScript file below is an independent ES module. Copy the file you need beside your own script and keep the MIT `LICENSE` with your distribution. For editor completion, also copy its matching `.d.ts` file and the entire `types/` directory. For a renderer in TypeScript 5.x, also [configure `@webgpu/types`](installing.md#typescript-bundlers-and-node).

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

Both 3D files use production diagnostics. The readable file keeps descriptive variable names. Each renderer bundles its WebGPU and WebGL 2 backends, so the first download includes both. A physics file can run on its own without either renderer.

Each independent file has its own module state and error classes. An error from the 2D module can fail an `instanceof EngineError` check against the 3D module. Use the [npm package](installing.md) for shared class identity, on-demand loading, additional modules or the asset CLI.

## Build and check the archive locally

> [!NOTE]
> Only repository maintainers need this section. End users should download `zorza-standalone.zip` from [GitHub Releases](https://github.com/Arkazzae/zorza.js/releases).

From a checkout with Node 24+, `zip` and `unzip`, use the same compiled package and pinned esbuild version as the release workflow.

```sh
npm ci --ignore-scripts
node tools/build-package.ts
version=$(node -p "require('./bench/vendor-package.json').dependencies.esbuild")
npm install --prefix .shots/bundler --ignore-scripts --no-audit --no-fund "esbuild@$version"
node tools/build-standalone.ts --esbuild .shots/bundler/node_modules/.bin/esbuild
node tools/check-standalone.ts
```

The builder writes `.shots/zorza-standalone.zip` and refuses to replace an existing file. For a second build, pass a fresh filename with `--out` and the same filename to the checker with `--zip`. A manual run of the [standalone workflow](../../.github/workflows/standalone.yml) produces an artifact for review. Only a published release event attaches the verified ZIP to the release.
