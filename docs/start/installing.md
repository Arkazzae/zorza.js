# Installing

How to install `zorzajs` in a separate game repository, import its subpaths, and configure TypeScript, Vite, or Node.

If you are running example pages inside a clone of this repository, skip this page and see [Quick start](quick-start.md).

## Install from npm

```sh
npm install zorzajs
```

With pnpm:

```sh
pnpm add zorzajs
```

The npm package has zero dependencies and no install scripts. It ships compiled ES modules (`dist/`) and `.d.ts` type declarations with `"sideEffects": false`, so bundlers tree-shake unused exports. It also includes `THIRD_PARTY_NOTICES.md`, the licenses of code ported from other projects.

### Pinning and updating

| Command | `package.json` | Behavior |
| --- | --- | --- |
| `npm install zorzajs` | `"^0.4.0"` | Tracks compatible 0.4.x releases (pre-1.0 minor bumps do not auto-upgrade). |
| `npm install --save-exact zorzajs@0.4.0` | `"0.4.0"` | Pins an exact release; `npm update` leaves it untouched. |
| `npm install zorzajs@latest` | `"^<latest>"` | Moves to the latest stable release. |
| `npm install zorzajs@next` | `"^<prerelease>"` | Installs a pre-release (`0.4.0-alpha.1`, etc.). |

## Package entries

| Entry | Contents | Runs without renderer |
| --- | --- | --- |
| `zorzajs` | Renderer (`createEngine`, `Engine`, `Scene`, `Camera`, `PostSettings`, anchors, particles), WebGPU check (`checkSupport`), pack reader (`fetchPackStream`, `openPack`, `placeModel`), orbit camera (`createOrbit`, `attachOrbit`), `geometry.*` primitives & curves, `createModel`, `buildMesh`, `normalMapFromHeight`, `EngineError` | No |
| `zorzajs/anim` | Skeletons, clips, layered state graphs, `createAnimWorld`, IK, look-at, spring bones | Yes |
| `zorzajs/audio` | `createAudio`, buses, spatial sound, music, dialogue, sprites, reverb | Yes |
| `zorzajs/input` | `createInput`, action maps, contexts, `createLook`, touch controls, gestures, picking, replay | Yes |
| `zorzajs/physics` | `World`, shapes, joints, queries, `CharacterController`, builders, `debugDraw` | Yes |
| `zorzajs/asset` | Streaming and buffer `.bin` pack reader alone | Yes |
| `zorzajs/geometry` | Primitives (`box`, `sphere`, ...), curves, `createModel`, `buildMesh`, `buildMeshes` | Yes |
| `zorzajs/core` | Allocation-free math namespaces (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError` | Yes |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

> [!NOTE]
> `zorzajs/geometry` and `zorzajs/physics` both export `box`, `sphere`, `capsule`, `cylinder`, and `plane` (with different parameter conventions). When using both in one file, import `geometry` as a namespace (`import * as geometry from 'zorzajs/geometry'`, or import `{ geometry } from 'zorzajs'`).

Internal paths (`zorzajs/src/...`) are not exported.

## TypeScript

- **Version:** TypeScript **6.0 or newer** (TypeScript 6.0+ includes WebGPU types in `lib.dom`).
- **Compiler options:** The npm package requires no special flags. It passes with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`, `isolatedModules`, and `"skipLibCheck": false` under both `"moduleResolution": "bundler"` and `"nodenext"`.
- **DOM lib:** Include `"DOM"` in `compilerOptions.lib` for browser entries. `zorzajs/core` and `zorzajs/physics` type-check without `"DOM"` for Node-only servers and tests.
- **WebGPU types:** You do not need `@webgpu/types`. `lib.dom` provides the interfaces, and `zorzajs` ships the five missing flag globals (`GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `GPUMapMode`, `GPUColorWrite`). If you also install `@webgpu/types`, keep `"skipLibCheck": true` to avoid duplicate interface declarations against `lib.dom`.

## Bundlers and Node

- **Vite and other bundlers:** Work out of the box with no extra config. A minimal page importing `createEngine` bundles to ~89 kB gzipped; importing `createOrbit`, `EngineError`, and `vec3` alone bundles to ~0.8 kB gzipped.
- **Plain Node:** Every entry imports cleanly under Node without accessing browser globals at load time. Pure modules (`zorzajs/core`, `zorzajs/physics`, `zorzajs/geometry`, `zorzajs/asset`) run directly on servers and in tests.

## CLI tools (packing and audio)

Asset tools (`tools/pack.ts`, `tools/audio/*`) are not bundled in the npm package. Run them from a shallow clone of the repository matching your installed version (requires Node 24+):

```sh
git clone --depth 1 --branch v0.4.0 https://github.com/Arkazzae/zorza.js.git zorza-tools
node zorza-tools/tools/pack.ts level.glb --out public/level.bin
```

## Installing from a git tag or commit

Use a git install only if you need an unreleased commit. Git installs receive raw TypeScript sources (`src/` and `shaders/`) rather than built JS/declarations.

With **npm 12**, allow git dependencies in `.npmrc` (and commit it for CI):

```ini
allow-git=root
```

```sh
npm install github:Arkazzae/zorza.js#<tag-or-commit>
```

To update an existing git dependency under `allow-git=root`, uninstall and reinstall (`npm uninstall zorzajs && npm install github:Arkazzae/zorza.js#<new-tag>`), or pass `--allow-git=all` once.

With **pnpm 10**, no `.npmrc` change is needed:

```sh
pnpm add github:Arkazzae/zorza.js#<tag-or-commit>
```

### TypeScript settings for git-source installs

Because git installs have no `.d.ts` files, `tsc` type-checks the engine's `.ts` files with your project's `tsconfig.json`:

1. Set `"allowImportingTsExtensions": true` (or `"rewriteRelativeImportExtensions": true`).
2. Use a bundler that compiles TypeScript inside `node_modules` (such as Vite). Plain Node cannot import `.ts` files from `node_modules`.
3. Do not enable `noUncheckedIndexedAccess`, `noPropertyAccessFromIndexSignature`, or `exactOptionalPropertyTypes` against raw sources (those are supported on the built npm package).
