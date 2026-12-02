# Installing

This page is for games in their own repository using `zorzajs` as a dependency. If you're running example pages inside a clone of this repo, see [Quick start](quick-start.md) instead.

## Install from npm

```sh
npm install zorzajs
```

Or with pnpm:

```sh
pnpm add zorzajs
```

The package has no dependencies and no install scripts. It ships compiled ES modules (`dist/`) and `.d.ts` declarations with `"sideEffects": false`, so bundlers drop whatever you don't import.

| Command | Writes to `package.json` | Behavior |
| --- | --- | --- |
| `npm install zorzajs` | `"^0.4.0"` | Tracks compatible 0.4.x releases (pre-1.0 minor bumps won't auto-upgrade). |
| `npm install --save-exact zorzajs@0.4.0` | `"0.4.0"` | Pins an exact version; `npm update` leaves it alone. |
| `npm install zorzajs@latest` | `"^<latest>"` | Moves to the latest release. |
| `npm install zorzajs@next` | `"^<prerelease>"` | Installs a pre-release (`0.4.0-alpha.1`, etc.). |

## Package entries

| Entry | Contents | Needs renderer? |
| --- | --- | --- |
| `zorzajs` | Renderer (`createEngine`, `Engine`, `Scene`, `Camera`, `PostSettings`, anchors, particles), WebGPU check (`checkSupport`), pack reader (`fetchPackStream`, `openPack`, `placeModel`), orbit camera, `geometry.*` primitives and curves, `createModel`, `buildMesh`, `normalMapFromHeight`, `EngineError` | Yes |
| `zorzajs/anim` | Skeletons, clips, layered graphs, `createAnimWorld`, IK, look-at, spring bones | No |
| `zorzajs/audio` | `createAudio`, buses, spatial sound, music, dialogue, sprites, reverb | No |
| `zorzajs/input` | `createInput`, action maps, contexts, `createLook`, touch controls, gestures, picking, replay | No |
| `zorzajs/physics` | `World`, shapes, joints, queries, `CharacterController`, builders, `debugDraw` | No |
| `zorzajs/asset` | Streaming and buffer `.bin` pack reader alone | No |
| `zorzajs/geometry` | Primitives (`box`, `sphere`, ...), curves, `createModel`, `buildMesh`, `buildMeshes` | No |
| `zorzajs/core` | Allocation-free math (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError` | No |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

> [!WARNING]
> `zorzajs/geometry` and `zorzajs/physics` both export `box`, `sphere`, `capsule`, `cylinder`, and `plane` with different arguments (full sizes vs. half extents). If one file uses both, import `geometry` as a namespace (`import * as geometry from 'zorzajs/geometry'` or `import { geometry } from 'zorzajs'`).

Internal paths (`zorzajs/src/...`) aren't exported.

## TypeScript, bundlers, and Node

> [!IMPORTANT]
> You need **TypeScript 6.0 or newer**, because TypeScript 6.0 added WebGPU interfaces to `lib.dom`. Include `"DOM"` in `compilerOptions.lib` for browser code (`zorzajs/core` and `zorzajs/physics` type-check without `"DOM"` for Node servers and tests).

You don't need any special compiler flags for the npm package: it passes strict mode, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`, and `"skipLibCheck": false` under both `"bundler"` and `"nodenext"` module resolution. You also don't need `@webgpu/types`, since `zorzajs` ships the five flag globals `lib.dom` omits (`GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `GPUMapMode`, `GPUColorWrite`). If another dependency pulls in `@webgpu/types`, keep `"skipLibCheck": true` so its interfaces don't collide with `lib.dom`.

Vite and other bundlers work with no extra config. A minimal page importing `createEngine` bundles to ~89 kB gzipped; importing only `createOrbit`, `EngineError`, and `vec3` is ~0.8 kB gzipped. Every entry also imports cleanly in plain Node (no browser globals are read at module load), so pure modules like `zorzajs/physics`, `zorzajs/core`, `zorzajs/geometry`, and `zorzajs/asset` run directly on servers and in tests.

## Packing glTF assets

From 0.5.0, the npm package includes the `zorzajs` command. Run it in the project where you installed the engine so the packer and the reader come from the same version.

```sh
npx zorzajs pack level.glb --out public/level.bin
npx zorzajs inspect public/level.bin
```

The installed commands are tested on Node 20.12.0, 22.0.0, and 26.13.0. Node 20.12.0 is the first 20.x release that can inspect a pack with compressed sections.

Use Node 24+ to run `node tools/pack.ts level.glb --out public/level.bin` or the audio tools in a source checkout. When using the packer from a checkout, use the tag that matches the installed engine.

## Installing from a git tag or commit

If you need an unreleased commit, you can install straight from GitHub. Unlike npm releases, a git install delivers raw TypeScript sources (`src/` and `shaders/`) without prebuilt `.js` or `.d.ts` files.

With npm 12, add `allow-git=root` to a committed `.npmrc`, then install:

```sh
npm install github:Arkazzae/zorza.js#<tag-or-commit>
```

To move an existing git install to a new tag under `allow-git=root`, uninstall and reinstall (or pass `--allow-git=all` once). With pnpm 10, `pnpm add github:Arkazzae/zorza.js#<tag-or-commit>` works without `.npmrc`.

Because TypeScript checks the raw `.ts` sources under a git install, you'll also need `"allowImportingTsExtensions": true` (or `"rewriteRelativeImportExtensions": true`), a bundler that compiles TypeScript in `node_modules` (like Vite; plain Node won't strip types inside `node_modules`), and `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, and `exactOptionalPropertyTypes` turned off.
