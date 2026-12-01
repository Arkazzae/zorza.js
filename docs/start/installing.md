# Installing

How a game in its own repository uses the engine as a package: the install line, the settings TypeScript and Vite need, the WebGPU types, and how to pin a release and move to a newer one. Pages inside this repository, such as the examples, install nothing and import by relative path; see the [quick start](quick-start.md).

## What the package offers

The package is named `zorzajs`. It is published on npm from version 0.3.0, and this repository's git tags install the same files. Its `exports` map has these entries:

| Import | Source | Contents |
| --- | --- | --- |
| `zorzajs` | `src/index.ts` | Everything `src/engine.ts` exports (`createEngine`, `Engine`, `Scene`, `SceneContent`, `LightDesc`, the post and anchor helpers, …), the pack reader (`fetchPackStream`, `openPack`, `openPackStream`, `placeModel`, `Pack`, `PackError`, `PackContent`), `EngineError`, `MaterialSpecular` and the orbit camera (`createOrbit`, `applyOrbit`, `attachOrbit`). |
| `zorzajs/anim` | `src/anim/index.ts` | Animation: `createSkeleton`, `createClip`, `compileGraph`, `createAnimWorld`, IK, look-at, springs. |
| `zorzajs/audio` | `src/audio/index.ts` | Audio: `createAudio` and the rest of the [audio guide](../guides/audio.md). |
| `zorzajs/input` | `src/input/index.ts` | Input: `createInput`, `createActionMap`, `createLook`, `Key`, touch controls, gestures, picking. |
| `zorzajs/physics` | `src/physics/index.ts` | Physics: `World`, shapes, joints, queries, `CharacterController`, the builders and `debugDraw` ([physics guide](../guides/physics.md)). |
| `zorzajs/asset` | `src/asset/pack-reader.ts` | The pack reader alone. |
| `zorzajs/core` | `src/core/index.ts` | Math as namespaces (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError`. |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

Every page of these docs imports by relative path, as the example pages do. In a game that installs the package, `../../src/engine.ts` and `../../src/asset/pack-reader.ts` become `zorzajs`, `../../src/anim/index.ts` becomes `zorzajs/anim` (likewise `audio`, `input` and `physics`), and `../../src/core/math/vec3.ts` becomes the `vec3` namespace of `zorzajs/core`. Other paths inside the package (`zorzajs/src/…`) are not exported.

`zorzajs/anim`, `audio`, `input`, `physics`, `asset` and `core` never load the renderer, and the package is marked free of side effects, so a bundle contains only what the game imports.

The package is the TypeScript source itself: `exports` point at `.ts` files, nothing is built when it is installed, and nothing runs. Why is at the [end of this page](#why-typescript-sources-and-no-build-step).

## Install from npm

```sh
npm install zorzajs
```

`package.json` gets `"zorzajs": "^0.3.1"` (the newest release when you install), and `package-lock.json` records the exact version, so `npm ci` installs the same code. With pnpm, `pnpm add zorzajs`. The package has no install scripts and no dependencies, so npm's script approval (`allowScripts`, `npm approve-scripts`) is not involved and nothing else is downloaded.

`"engines"` says Node.js 24 or newer. That is for the repository's tools and for working on the engine. The package itself is browser code that the game's bundler compiles, so the game's build needs only the Node version its bundler needs. Under an older Node, npm 12.2.0 warns (`EBADENGINE`) and installs the package anyway; with `engine-strict` set, it refuses.

### Pinning a release and moving to a newer one

| Command | `package.json` gets | Installs |
| --- | --- | --- |
| `npm install zorzajs` | `"^0.3.1"` | The newest release. In 0.x, `^0.3.1` accepts later 0.3 releases and nothing from 0.4. |
| `npm install zorzajs@0.3.1` | `"^0.3.1"` | That release; the range is the same as above, so `npm update` can move it within 0.3. |
| `npm install --save-exact zorzajs@0.3.1` | `"0.3.1"` | That release only. `npm update` leaves it. |

The API changes between releases before 1.0. Read the release notes before moving. To move to the newest release:

```sh
npm install zorzajs@latest
```

It writes `^` and the new version, also over a pinned one; add `--save-exact` to keep the pin. (Checked with npm 12.2.0.)

A game that installed from a git tag moves to npm with `npm uninstall zorzajs`, then `npm install zorzajs`. The `allow-git=root` line below can then go, unless another dependency is a git one.

## Install from a git tag

Git tags are the alternative to npm, and the only way to install a commit that has no release. Releases are git tags (`v0.1.0`, `v0.2.0`, `v0.3.0`, `v0.3.1`, …). The package entry is in `v0.3.0` and later, and the commands below install `v0.3.1`. For `v0.2.0`, see [before the package entry](#before-the-package-entry-v020).

**npm 12** refuses git dependencies by default. Allow the ones your own `package.json` names, in a `.npmrc` next to it, and commit that file, because `npm ci` on another machine needs it too:

```ini
allow-git=root
```

Then:

```sh
npm install github:Arkazzae/zorza.js#v0.3.1
```

`package.json` gets `"zorzajs": "github:Arkazzae/zorza.js#v0.3.1"`, and `package-lock.json` records the commit the tag named. The package has no install scripts, so npm's script approval is not involved here either.

**pnpm 10** needs no settings:

```sh
pnpm add github:Arkazzae/zorza.js#v0.3.1
```

### Pinning a git install and moving to a newer one

| Reference | Pins | Note |
| --- | --- | --- |
| `#v0.3.1` | A release. | The lock file keeps the commit, so `npm ci` installs the same code even if the tag were moved. |
| `#<commit>` | One commit. | A full or short hash. For a fix that has no release yet. |
| `#semver:^0.3.1` | The newest tag in the range when installed. | npm picks the tag by its name, then requires the `version` in that commit's `package.json` to be in the range too, and stops with `EALLOWGIT` when it is not; a release tag carries its own version. In 0.x, `^0.3.1` stays within 0.3. |
| `#dev` | Nothing. | The development branch; the API changes there without notice. |

To move to a newer release with npm, remove the dependency and add it at the new tag (`v0.4.0` here stands for that later release):

```sh
npm uninstall zorzajs
npm install github:Arkazzae/zorza.js#v0.4.0
```

With `allow-git=root`, npm 12 cannot change the reference of a git dependency in place: running `npm install github:Arkazzae/zorza.js#v0.4.0` over an installed one, or editing the reference in `package.json` and running `npm install`, stops with `EALLOWGIT` ("Fetching non-root packages of type "git" have been disabled"; npm 12.2.0). Editing the reference and running `npm install --allow-git=all` once also works. With pnpm, `pnpm add github:Arkazzae/zorza.js#v0.4.0` moves it in place.

## TypeScript

The package has no declaration files, so a game's compiler checks the engine's sources with the game's own `tsconfig.json`. `skipLibCheck` applies only to `.d.ts` files, so it does not skip them.

| Need | Why |
| --- | --- |
| TypeScript 6.0 or newer | `lib.dom` has the WebGPU interfaces from 6.0 on. Tested with 6.0.3 and 7.0.2. TypeScript 5.9 is not supported: even with `@webgpu/types` it reports 5 errors inside the engine. |
| `"allowImportingTsExtensions": true` | The engine's own imports end in `.ts` (ARCHITECTURE §1). Without it, the compiler reports 338 errors inside the engine. `"rewriteRelativeImportExtensions": true` serves too. Vite's TypeScript template already sets the first. |
| `"lib"` with `"DOM"` | The engine uses DOM types, the modules without a renderer too: audio and input are browser APIs, the pack reader uses `DecompressionStream`, animation uses `performance`. |
| `"moduleResolution": "bundler"` or `"nodenext"` | Both read the `exports` map; both were tested. |

Supported checks: the engine's own type check (`tools/typecheck.ts`) uses `strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `isolatedModules` and `erasableSyntaxOnly`, so a game may turn on any of them. Not supported, because they report errors inside the engine that a game cannot fix: `noUncheckedIndexedAccess` (about 6 500), `noPropertyAccessFromIndexSignature` (150) and `exactOptionalPropertyTypes` (19).

A configuration that passes with TypeScript 6.0.3 and 7.0.2 (Vite's `vanilla-ts` template):

```json
{
  "compilerOptions": {
    "target": "ES2023",
    "useDefineForClassFields": true,
    "module": "ESNext",
    "lib": ["ES2023", "DOM", "DOM.Iterable"],
    "types": ["vite/client"],
    "skipLibCheck": true,
    "moduleResolution": "bundler",
    "allowImportingTsExtensions": true,
    "verbatimModuleSyntax": true,
    "moduleDetection": "force",
    "noEmit": true,
    "strict": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "erasableSyntaxOnly": true,
    "noFallthroughCasesInSwitch": true,
    "noUncheckedSideEffectImports": true
  },
  "include": ["src"]
}
```

### WebGPU types

Nothing to add. `lib.dom` types the WebGPU interfaces (`GPUDevice` and the rest), and the five flag objects it lacks (`GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `GPUMapMode`, `GPUColorWrite`) are declared by the package in `src/gpu/webgpu-constants.d.ts`, which reaches the compiler with the renderer. `@webgpu/types` is optional. If you add it to `"types"`, its declarations merge with the package's, but keep `"skipLibCheck": true`: it and `lib.dom` declare the same interfaces, and without that setting the compiler reports about 180 conflicts between the two `.d.ts` files.

## Vite

No settings. Vite compiles the package's TypeScript in `node_modules`, in the dev server (which pre-bundles each entry) and in `vite build`. Tested with Vite 8.4.0. A page that imports only `createEngine` builds to 249 kB minified, 87 kB with gzip (version 0.3.1, installed from its npm tarball), the same bytes as when the page imports `src/engine.ts` by path, so the entry costs nothing; one that imports only `createOrbit`, `EngineError` and `vec3` builds to under 1 kB. Vitest 5.1 runs tests that import the engine without settings.

Another bundler must compile TypeScript inside `node_modules` for this package.

## Node

Node strips types from `.ts` files except under `node_modules`: `import('zorzajs/core')` from a game's own Node script fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` ("Stripping types is currently unsupported for files under node_modules"; Node 26.11), whether the package came from npm or from a git tag. Code that needs the engine outside the browser, such as game logic on a server or in tests, goes through the bundler: Vitest as it is, or a Vite library build whose output runs under Node. Such a build of code that imports `zorzajs/core`, `anim`, `audio`, `input` and `asset` was tested under Node 26.

The tools (`tools/pack.ts`, the audio tools) are not in the package. Run them from a clone of this repository at the tag of the version installed:

```sh
git clone --depth 1 --branch v0.3.1 https://github.com/Arkazzae/zorza.js.git zorza
node zorza/tools/pack.ts level.glb --out public/level.bin
```

## Before the package entry (v0.2.0)

At `v0.2.0` `package.json` has no `exports`, so `import … from 'zorzajs'` does not resolve. Installed from its git tag (`#v0.2.0`; it is not on npm), the engine can still be used by path, with three additions in the game:

- import by path inside the package: `zorzajs/src/engine.ts`, `zorzajs/src/asset/pack-reader.ts`, `zorzajs/src/anim/index.ts`, `zorzajs/src/core/math/vec3.ts`, and so on;
- declare the five WebGPU flag objects: copy [`src/gpu/webgpu-constants.d.ts`](../../src/gpu/webgpu-constants.d.ts) into the game, or add `@webgpu/types` to `"types"` with `"skipLibCheck": true`;
- set `"noUnusedParameters": false`, because one parameter in `src/anim/graph.ts` is unused there.

That release also has no `files` list, so the installed copy holds the whole repository (about 5 MB, with the tests, benchmarks and docs). Checked with TypeScript 7.0.2 and Vite 8.4.0.

## Why TypeScript sources and no build step

- Shipping JavaScript from a git dependency takes a `prepare` script that builds it at install. pnpm 10 refuses to install a git dependency that has one unless the game allowlists it (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`). npm 12.2.0 ran the script while packing the clone, then warned that it had blocked it because the game had not approved it (`allowScripts`); by npm's source, an install with `--ignore-scripts` skips it.
- Declaration files need the TypeScript compiler, a dependency the engine does not take (ARCHITECTURE §1). A JavaScript build would still point the types at the sources, with every requirement under [TypeScript](#typescript) above.
- What Vite builds from the sources is byte for byte what it builds from the JavaScript `tools/build.ts` writes, so there is nothing to gain at run time.
