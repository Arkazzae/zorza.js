# Installing

This page sets up a game in its own repository with `zorzajs` as a dependency. To run the example pages inside a clone of this repository, see [Quick start](quick-start.md). For an npm release, read this page at the matching [release tag](https://github.com/Arkazzae/zorza.js/tags). Run `npm ls zorzajs` to see which version you have.

## Install from npm

```sh
npm install zorzajs
```

Or with pnpm:

```sh
pnpm add zorzajs
```

The npm package ships compiled JavaScript modules and `.d.ts` declarations. You can use it from plain JavaScript without installing TypeScript. The [spinning cube](../../README.md#spin-a-cube-in-javascript) starts with two files, `index.html` and `main.js`.

The package has no dependencies and no install scripts. Bundlers drop the modules you do not import.

| Command | Writes to `package.json` | Behavior |
| --- | --- | --- |
| `npm install zorzajs` | `"^<latest>"` | Tracks compatible releases. Before 1.0, a new minor release needs an explicit upgrade. |
| `npm install --save-exact zorzajs@0.9.0` | `"0.9.0"` | Pins the game to 0.9.0. `npm update` leaves it in place. |
| `npm install zorzajs@latest` | `"^<latest>"` | Moves to the latest release. |
| `npm install zorzajs@next` | `"^<prerelease>"` | Installs the pre-release published to `next`, when available. |

## Shipping a JavaScript game

Build the [cube example](../../README.md#spin-a-cube-in-javascript) with Vite:

```sh
npx vite build --base ./
```

Serve the whole `dist/` directory on HTTPS or localhost. The relative base lets you move the game to a subdirectory. The browser loads the renderer that starts, and fetches other modules the first time the game uses them. Keep the generated files and directories together.

To keep the relative base without the flag, put it in `vite.config.js`:

```js
export default { base: './' };
```

If your host accepts only one JavaScript file, you can bundle the same `main.js` with esbuild instead. Run these commands in the project directory.

```sh
npm install --save-dev esbuild
npx esbuild main.js --bundle --format=esm --minify --outfile=site/main.js
```

Copy `index.html` next to `site/main.js` and serve `site/`. This puts both renderers and the code behind dynamic imports in the initial download. Assets you fetch by URL still need to be served separately.

## Package entries

The entries most games use. [The index](../README.md) names all of them.

| Entry | Contents | Needs renderer? |
| --- | --- | --- |
| `zorzajs` | The 3D renderer and what a first scene needs. [Full list below the table](#the-zorzajs-entry) | Yes |
| `zorzajs/2d` | Sprites, lines and text on WebGPU or WebGL 2. [Turn a sprite](../guides/2d.md) · [2D renderer](../reference/api/2d.md) | Yes |
| `zorzajs/anim` | Skeletons, clips, layered graphs, `createAnimWorld`, IK, look-at, spring bones | No |
| `zorzajs/audio` | `createAudio`, buses, spatial sound, music, dialogue, sprites, reverb | No |
| `zorzajs/input` | `createInput`, action maps, contexts, `createLook`, touch controls, gestures, picking, replay | No |
| `zorzajs/physics` | `World`, shapes, joints, queries, `CharacterController`, builders, `debugDraw` | No |
| `zorzajs/physics2d` | `World2D`, circles and convex polygons, contacts, sensors, queries and snapshots. [2D physics](../reference/api/physics2d.md) | No |
| `zorzajs/navigation` | Experimental: shortest routes over a prepared navigation mesh, and a follower for the character controller. [Route finding](../guides/navigation.md) | No |
| `zorzajs/asset` | Streaming and buffer `.bin` pack reader alone | No |
| `zorzajs/marching-cubes` | Experimental: surfaces from a scalar field, and field chunks a game digs or fills | No |
| `zorzajs/geometry` | Primitives (`box`, `sphere`, ...), curves, `createModel`, [`tessellate`](../reference/api/content-and-geometry.md#tessellation-and-height-displacement), `buildMesh`, `buildMeshes` | No |
| `zorzajs/gi` | CPU diffuse-light producer for world-space irradiance grids. [Diffuse GI](../guides/global-illumination.md) | No |
| `zorzajs/gi/worker` | [Worker entry](../reference/api/gi.md#worker-backed-producers) for an application-supplied GI worker | No |
| `zorzajs/materials` | Experimental. Ready-made looks as shader hooks: `matcap`, `toon`, `rim`. [Material looks](../reference/api/materials.md) | No |
| `zorzajs/pack` | Experimental. `buildPack` turns GLB files into a `.bin` pack in a browser, a worker or Node. `createPackWorkers` packs on your workers. [Packer API](../reference/api/packer.md) | No |
| `zorzajs/pack/worker` | Experimental. [Worker entry](../reference/api/packer.md#packing-on-workers) for an application-supplied pack worker | No |
| `zorzajs/core` | Allocation-free math (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError` | No |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

Internal paths (`zorzajs/src/...`) are not exported.

### The `zorzajs` entry

- The renderer: `createEngine`, `Engine`, `Scene`, `Camera`, `PostSettings`, anchors and particles.
- The WebGPU check: `checkSupport`.
- The pack reader: `fetchPackStream`, `openPack` and `placeModel`.
- The orbit camera.
- Meshes in code: the `geometry.*` primitives and curves, `createModel`, `buildMesh` and `normalMapFromHeight`.
- `EngineError`.

## TypeScript, bundlers, and Node

The npm package needs TypeScript 5.7.2 or later. Browser code needs `"DOM"` in `compilerOptions.lib`. On TypeScript 5.x, also install the WebGPU types:

```sh
npm install --save-dev @webgpu/types
```

```json
{
  "compilerOptions": {
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "types": ["@webgpu/types"]
  }
}
```

TypeScript 6.0 and 7.0 include the WebGPU interfaces in `lib.dom`, so leave `types` out there.

The package type-checks under `"bundler"` and `"nodenext"` module resolution with these settings on:

- `strict`, `noUncheckedIndexedAccess` and `exactOptionalPropertyTypes`;
- `verbatimModuleSyntax` and `isolatedModules`;
- `"skipLibCheck": false`.

A Node server or test that uses only `zorzajs/core`, `zorzajs/physics` or `zorzajs/physics2d` can type-check with `"lib": ["ES2023"]`.

Vite and other bundlers build with their default settings. For a game in a portal's sandboxed iframe, build with the relative base `base: './'` shown above. See [Restrictive embeds](../guides/restrictive-embeds.md).

Vite's dev server bundles dependencies ahead of time. When a module loaded late imports a package entry the server had not seen, it bundles again and may reload the page. Excluding the package prevents that, since it is plain ES modules with no dependencies:

```js
// vite.config.js
export default { optimizeDeps: { exclude: ['zorzajs'] } };
```

At startup the page downloads the backend that starts. Hooks, scene edits and picking load the first time you use them. If WebGPU fails and the engine falls back to WebGL 2, the page downloads both backends. CI holds each start to the limits in [`tools/start-ceiling.json`](../../tools/start-ceiling.json).

## Error messages

Each package entry has a `development` export condition. It selects the development copy, whose errors carry the full message:

```
EngineError: no mesh named crate
```

Without the condition you get the production copy, which production builds use. Its errors give a short code, any values and a link to the message for your version:

```
EngineError: ZEW5LEC crate https://github.com/Arkazzae/zorza.js/blob/v0.9.0/docs/reference/errors.md#zew5lec
```

Look up a code in the [error reference](../reference/errors.md). The two copies have the same declarations.

Some checks are in the development copy only, so run your game with it while you write. A misspelt field of a material, such as `colour`, is refused there, and so is a misspelt engine, scene or light option. The production copy ignores the name and goes on without it. A scene that was not awaited and a second engine on one canvas are named there too, and so are the option names of an earlier version.

| Tool | Copy it loads |
| --- | --- |
| Vite dev server (`vite`) | Development. Vite sets the `development` condition when it pre-bundles `zorzajs`. |
| `vite build` | Production. A `NODE_ENV` other than `production` in the build's environment, such as `development` or `test`, selects the development copy. |
| Node | Production. `node --conditions=development app.js` loads the development copy. |
| esbuild | Production. `--conditions=development` loads the development copy. |
| TypeScript | Neither. The declarations come first in every entry, so `tsc` reads the same `.d.ts` files with any conditions. |

To get full messages in a Vite build, add `development` to the export conditions in the config of that build only:

```js
// vite.config.js for a development build
export default {
  resolve: { conditions: ['module', 'browser', 'development'] },
};
```

In another bundler, add `development` to its export conditions the same way.

Load one copy of `zorzajs` per program. Two copies do not share module state, and each has its own `EngineError` class. An error from one copy fails `instanceof EngineError` against the class from the other. Two copies end up in one program when:

- tests or server-side rendering load `zorzajs` in Node next to code that the Vite dev server resolved. Node loads the production copy and the dev server the development copy, so run Node with `--conditions=development`.
- a dependency bundled `zorzajs` into its own files instead of importing it. It brings its own copy, built with whichever condition it chose.

To see which copy Node loads, print the resolved path:

```js
console.log(import.meta.resolve('zorzajs'));
```

A path under `dist/dev/` is the development copy.

## Packing glTF assets

The npm package includes the `zorzajs` command. Run it in the project where you installed the engine so the packer and reader match.

```sh
npx zorzajs pack level.glb --out public/level.bin
npx zorzajs inspect public/level.bin
```

The first command writes `public/level.bin`. The second prints what the pack holds.

Run `npx zorzajs audio --help` for the sprite, library manifest, dialogue envelope and loudness tools. The sprite, envelope and loudness commands need `ffmpeg` on `PATH`. See [Audio tools](../reference/tools.md#audio-tools) for flags and the `FFMPEG` override.

The `zorzajs` command is tested on Node 20.12.0, 22.0.0 and 26.13.0. On Node 20, use 20.12.0 or later: earlier 20.x releases cannot inspect a pack with compressed sections. To pack from a clone of the repository instead, see [Setup and testing](../development/setup-and-testing.md#packing-from-a-clone).

## Installing from a git tag or commit

To use an unreleased commit, install it from GitHub. A git install delivers the TypeScript sources (`src/` and `shaders/`), with no built `.js` or `.d.ts` files.

With npm 12, add `allow-git=root` to a committed `.npmrc`, then install:

```sh
npm install github:Arkazzae/zorza.js#<tag-or-commit>
```

To move an existing git install to a new tag under `allow-git=root`, uninstall and reinstall (or pass `--allow-git=all` once). With pnpm 10, `pnpm add github:Arkazzae/zorza.js#<tag-or-commit>` works without `.npmrc`.

TypeScript checks the `.ts` sources of a git install, so your project needs:

- `"allowImportingTsExtensions": true` or `"rewriteRelativeImportExtensions": true`;
- a bundler that compiles TypeScript inside `node_modules`, such as Vite. Node does not strip types there;
- `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature` and `exactOptionalPropertyTypes` turned off.

## How it works

The CLI reads Zstandard-supercompressed KTX2 files (texture variants and UASTC textures) with Node's Zstandard where the Node release has it. On an older release it uses the packer's own decompressor.
