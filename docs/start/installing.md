# Installing

This page is for games in their own repository using `zorzajs` as a dependency. If you're running example pages inside a clone of this repo, see [Quick start](quick-start.md) instead. For an npm release, read this page at the matching [release tag](https://github.com/Arkazzae/zorza.js/tags).

## Install from npm

```sh
npm install zorzajs
```

Or with pnpm:

```sh
pnpm add zorzajs
```

The npm package ships compiled JavaScript modules and `.d.ts` declarations. You can use it from plain JavaScript without installing TypeScript. The [spinning cube](../../README.md#spin-a-cube-in-javascript) starts with two files, `index.html` and `main.js`.

The package has no dependencies or install scripts. Bundlers can drop unused modules. The `sideEffects` list keeps the message handler when you import `zorzajs/gi/worker` or `zorzajs/pack/worker`. The production and development copies share the declarations. See [Error messages](#error-messages).

| Command | Writes to `package.json` | Behavior |
| --- | --- | --- |
| `npm install zorzajs` | `"^<latest>"` | Tracks compatible releases. Before 1.0, a new minor release needs an explicit upgrade. |
| `npm install --save-exact zorzajs@0.7.2` | `"0.7.2"` | Requires 0.7.2 to be available on npm. `npm update` leaves the pin in place. |
| `npm install zorzajs@latest` | `"^<latest>"` | Moves to the latest release. |
| `npm install zorzajs@next` | `"^<prerelease>"` | Installs the pre-release published to `next`, when available. |

## Shipping a JavaScript game

For the [cube example](../../README.md#spin-a-cube-in-javascript), run `npx vite build --base ./` and serve the entire `dist/` directory on HTTPS or localhost. The relative base lets you move the game to a subdirectory. The browser loads the selected renderer and requests additional modules as it needs them. Keep the generated filenames and directories together.

If your host accepts only one JavaScript file, you can bundle the same `main.js` with esbuild instead. Run these commands in the project directory.

```sh
npm install --save-dev esbuild
npx esbuild main.js --bundle --format=esm --minify --outfile=site/main.js
```

Copy `index.html` next to `site/main.js` and serve `site/`. This puts both renderers and the code behind dynamic imports in the initial download. Assets you fetch by URL still need to be served separately.

## Package entries

| Entry | Contents | Needs renderer? |
| --- | --- | --- |
| `zorzajs` | Renderer (`createEngine`, `Engine`, `Scene`, `Camera`, `PostSettings`, anchors, particles), WebGPU check (`checkSupport`), pack reader (`fetchPackStream`, `openPack`, `placeModel`), orbit camera, `geometry.*` primitives and curves, `createModel`, `buildMesh`, `normalMapFromHeight`, `EngineError` | Yes |
| `zorzajs/2d` | Sprites, RGBA textures, line overlays and an orthographic camera on WebGPU or WebGL 2. [2D renderer](../reference/api/2d.md) | Yes |
| `zorzajs/anim` | Skeletons, clips, layered graphs, `createAnimWorld`, IK, look-at, spring bones | No |
| `zorzajs/audio` | `createAudio`, buses, spatial sound, music, dialogue, sprites, reverb | No |
| `zorzajs/input` | `createInput`, action maps, contexts, `createLook`, touch controls, gestures, picking, replay | No |
| `zorzajs/physics` | `World`, shapes, joints, queries, `CharacterController`, builders, `debugDraw` | No |
| `zorzajs/physics2d` | `World2D`, circles and convex polygons, contacts, sensors, queries and snapshots. [2D physics](../reference/api/physics2d.md) | No |
| `zorzajs/asset` | Streaming and buffer `.bin` pack reader alone | No |
| `zorzajs/geometry` | Primitives (`box`, `sphere`, ...), curves, `createModel`, [`tessellate`](../reference/api/content-and-geometry.md#tessellation-and-height-displacement), `buildMesh`, `buildMeshes` | No |
| `zorzajs/gi` | CPU diffuse-light producer for world-space irradiance grids. [Diffuse GI](../guides/global-illumination.md) | No |
| `zorzajs/gi/worker` | [Worker entry](../reference/api/gi.md#worker-backed-producers) for an application-supplied GI worker | No |
| `zorzajs/materials` | Experimental. Ready-made looks as shader hooks: `matcap`, `toon`, `rim`. [Material looks](../reference/api/materials.md) | No |
| `zorzajs/pack` | Experimental. The asset packer as a library: `buildPack` turns GLB files into a `.bin` pack in a browser, a worker or Node, and `createPackWorkers` packs on workers the application makes. [Packer API](../reference/api/pack.md) | No |
| `zorzajs/pack/worker` | Experimental. [Worker entry](../reference/api/pack.md#packing-on-workers) for an application-supplied pack worker | No |
| `zorzajs/core` | Allocation-free math (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError` | No |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

Internal paths (`zorzajs/src/...`) aren't exported.

## TypeScript, bundlers, and Node

> [!IMPORTANT]
> The npm package supports **TypeScript 5.7.2 and newer**. For browser code, include `"DOM"` in `compilerOptions.lib`. In TypeScript 5.x, install `@webgpu/types` as a development dependency and add `"@webgpu/types"` to `compilerOptions.types`. TypeScript 6.0 and 7.0 include the WebGPU interfaces in `lib.dom`.

The npm package passes strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`, and `"skipLibCheck": false` under both `"bundler"` and `"nodenext"` module resolution. Projects that use only `zorzajs/core`, `zorzajs/physics` or `zorzajs/physics2d` can type-check with `"lib": ["ES2023"]` for Node servers and tests.

Vite and other bundlers work with their default settings. For a game hosted in a portal's sandboxed iframe, build with a relative base (Vite `base: './'`). See [Restrictive embeds](../guides/restrictive-embeds.md).

The installed-package check with Vite 8.4.0 measured [startup downloads for 0.7.0](../development/status-0.7.0.md#startup-downloads). With Brotli compression a page using `createEngine` downloaded 115.7 kB on WebGPU and 90.7 kB on WebGL 2. A page using `createEngine2D` downloaded 20.0 kB and 17.6 kB respectively. These figures assume the requested backend starts successfully. Automatic fallback can load both backends. Features such as hooks, scene edits and picking load on first use.

Including optional features, the gzip totals were 347.3 kB for `createEngine` and 65.1 kB for `createEngine2D`. The app importing only `createOrbit`, `EngineError` and `vec3` used 0.9 kB. Each entry also imports in plain Node. Pure modules such as `zorzajs/physics`, `zorzajs/physics2d`, `zorzajs/core`, `zorzajs/geometry` and `zorzajs/asset` run directly on servers and in tests.

## Error messages

Each package entry has a `development` export condition. It selects the development copy, whose errors carry the message as written in the engine's source:

```
EngineError: no mesh named crate
```

Without the condition you get the production files, which production builds use. They report a short error code, any values and a link to the matching version's message:

```
EngineError: ZEW5LEC crate https://github.com/Arkazzae/zorza.js/blob/v0.7.0/docs/reference/errors.md#zew5lec
```

Look up a code in the [error reference](../reference/errors.md). Apart from error messages and shader comments, the two copies are the same code with the same declarations.

| Tool | Copy it loads |
| --- | --- |
| Vite dev server (`vite`) | Development. Vite sets the `development` condition when it pre-bundles `zorzajs`. |
| `vite build` | Production. A `NODE_ENV` other than `production` in the build's environment, such as `development` or `test`, selects the development copy. |
| Node | Production. `node --conditions=development app.js` loads the development copy. |
| esbuild | Production. `--conditions=development` loads the development copy. |
| TypeScript | Neither. The declarations come first in every entry, so `tsc` reads the same `.d.ts` files with any conditions. |

For the development copy in another bundler, or in a Vite build, add `development` to the bundler's export conditions, in development builds only. In a Vite config that is `resolve: { conditions: ['module', 'browser', 'development'] }`.

Load one copy per program. Each copy has its own `EngineError` class and its own module state, so an error from one copy fails `instanceof EngineError` against the class imported from the other, and neither copy sees the state of the other. Two copies end up in one program in two ways:

- Tests or server-side rendering that load `zorzajs` through Node next to code that the Vite dev server resolved. Node loads the production copy unless it runs with `--conditions=development`, and the dev server loads the development copy. Give both the same conditions.
- A dependency that bundled `zorzajs` into its own files instead of importing it. It brings its own copy, whichever condition it was built with.

To see which copy Node loads, print `import.meta.resolve('zorzajs')`. A path under `dist/dev/` is the development copy.

## Packing glTF assets

The npm package includes the `zorzajs` command. Run it in the project where you installed the engine so the packer and reader match.

```sh
npx zorzajs pack level.glb --out public/level.bin
npx zorzajs inspect public/level.bin
```

Run `npx zorzajs audio --help` for sprite, library manifest, dialogue envelope, and loudness tools. Sprite, envelope, and loudness commands require `ffmpeg` on `PATH`. See [Audio tools](../reference/tools.md#audio-tools) for flags and the `FFMPEG` override.

The installed commands are tested on Node 20.12.0, 22.0.0, and 26.13.0. Node 20.12.0 is the first 20.x release that can inspect a pack with compressed sections. Zstandard-supercompressed KTX2 files (texture variants and UASTC textures) are read with Node's Zstandard where the release has it, and with the packer's own decompressor where it does not.

Use Node 24+ to run `node tools/pack.ts level.glb --out public/level.bin` or the audio tools in a source checkout. When using the packer from a checkout, use the tag that matches the installed engine.

## Installing from a git tag or commit

If you need an unreleased commit, you can install straight from GitHub. Unlike npm releases, a git install delivers raw TypeScript sources (`src/` and `shaders/`) without prebuilt `.js` or `.d.ts` files.

With npm 12, add `allow-git=root` to a committed `.npmrc`, then install:

```sh
npm install github:Arkazzae/zorza.js#<tag-or-commit>
```

To move an existing git install to a new tag under `allow-git=root`, uninstall and reinstall (or pass `--allow-git=all` once). With pnpm 10, `pnpm add github:Arkazzae/zorza.js#<tag-or-commit>` works without `.npmrc`.

Because TypeScript checks the raw `.ts` sources under a git install, you'll also need `"allowImportingTsExtensions": true` (or `"rewriteRelativeImportExtensions": true`), a bundler that compiles TypeScript in `node_modules` (like Vite; plain Node won't strip types inside `node_modules`), and `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, and `exactOptionalPropertyTypes` turned off.
