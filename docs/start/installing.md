# Installing

How a game in its own repository uses the engine as a package: the install line, the settings TypeScript and Vite need, the WebGPU types, and how to pin a release and move to a newer one. Pages inside this repository, such as the examples, install nothing and import by relative path; see the [quick start](quick-start.md).

## What the package offers

The package is named `zorzajs`. It is published on npm from version 0.3.0. From 0.4.0 the npm package is JavaScript with type declarations, built from the sources when a release is published, while a git tag of this repository installs the TypeScript sources themselves, as the npm releases before 0.4.0 do ([what each install gives](#what-each-install-gives)). Both have the same `exports` entries:

| Import | Source | Contents |
| --- | --- | --- |
| `zorzajs` | `src/index.ts` | Everything `src/engine.ts` exports (`createEngine`, `Engine`, `Scene`, `SceneContent`, `LightDesc`, the post and anchor helpers, …), the pack reader (`fetchPackStream`, `openPack`, `openPackStream`, `placeModel`, `Pack`, `PackError`, `PackContent`), `EngineError`, `MaterialSpecular`, the WebGPU support check (`checkSupport`, `isWebGPUAvailable`) and the orbit camera (`createOrbit`, `attachOrbit`, `updateOrbit`, `applyOrbit`, `focusOrbit`, `stopOrbit`), and meshes built in code: `buildMesh`, `buildMeshes`, `createModel` and the primitives and curves as the namespace `geometry` (`geometry.box(1, 1, 1)`). |
| `zorzajs/anim` | `src/anim/index.ts` | Animation: `createSkeleton`, `createClip`, `compileGraph`, `createAnimWorld`, IK, look-at, springs. |
| `zorzajs/audio` | `src/audio/index.ts` | Audio: `createAudio` and the rest of the [audio guide](../guides/audio.md). |
| `zorzajs/input` | `src/input/index.ts` | Input: `createInput`, `createActionMap`, `createLook`, `Key`, touch controls, gestures, picking. |
| `zorzajs/physics` | `src/physics/index.ts` | Physics: `World`, shapes, joints, queries, `CharacterController`, the builders and `debugDraw` ([physics guide](../guides/physics.md)). |
| `zorzajs/asset` | `src/asset/pack-reader.ts` | The pack reader alone. |
| `zorzajs/geometry` | `src/asset/geometry.ts` | Meshes built in code, without the renderer: the primitives with three.js's parameters (`box`, `sphere`, `cylinder`, …), the curves, `createModel`, `buildMesh` and `buildMeshes` ([geometry guide](../guides/geometry-in-code.md)). Its `box`, `sphere`, `capsule`, `cylinder` and `plane` share their names with collision shapes of `zorzajs/physics`: in a file that needs both, import one as a namespace (`import * as geometry from 'zorzajs/geometry'`). |
| `zorzajs/core` | `src/core/index.ts` | Math as namespaces (`vec2`, `vec3`, `vec4`, `quat`, `mat4`, `mat34`, `aabb`, `ray`, `color`, `scalar`) and `EngineError`. |

```ts
import { createEngine, fetchPackStream, placeModel, type Scene } from 'zorzajs';
import { createAnimWorld, createClip, createSkeleton } from 'zorzajs/anim';
import { createInput, createActionMap } from 'zorzajs/input';
import { vec3, quat } from 'zorzajs/core';
```

Every page of these docs imports by relative path, as the example pages do. In a game that installs the package, `../../src/engine.ts` and `../../src/asset/pack-reader.ts` become `zorzajs`, `../../src/anim/index.ts` becomes `zorzajs/anim` (likewise `audio`, `input` and `physics`), `../../src/asset/geometry.ts` becomes `zorzajs/geometry`, and `../../src/core/math/vec3.ts` becomes the `vec3` namespace of `zorzajs/core`. Other paths inside the package (`zorzajs/src/…`) are not exported.

`zorzajs/anim`, `audio`, `input`, `physics`, `asset`, `geometry` and `core` never load the renderer, and the package is marked free of side effects, so a bundle contains only what the game imports.

### What each install gives

| Install | Files | Needs |
| --- | --- | --- |
| npm, 0.4.0 and later | `dist/`: JavaScript modules, which are the sources with the types removed (same lines and columns, comments kept), and `.d.ts` declarations; each entry is the file beside its source path, so `src/index.ts` is `dist/src/index.js` with `dist/src/index.d.ts`. Also `package.json`, `README.md`, `LICENSE` and `THIRD_PARTY_NOTICES.md`. | No TypeScript settings ([TypeScript](#typescript)), any bundler ([Vite](#vite)), and plain Node for code that uses no browser API ([Node](#node)). |
| npm before 0.4.0, and every git tag | `src/` and `shaders/`: the TypeScript sources, which `exports` point at. From 0.4.0 also `THIRD_PARTY_NOTICES.md`. | TypeScript 6.0 or newer with `allowImportingTsExtensions`, and a bundler that compiles TypeScript in `node_modules`, such as Vite ([TypeScript for the sources](#typescript-for-the-sources)). |

Nothing is built when the package is installed, and nothing runs: npm gets the JavaScript built for the release, and git gets the sources. Why is at the [end of this page](#why-npm-gets-javascript-and-git-the-sources).

## Install from npm

```sh
npm install zorzajs
```

`package.json` gets `"zorzajs": "^0.3.0"` (the newest release when you install), and `package-lock.json` records the exact version, so `npm ci` installs the same code. With pnpm, `pnpm add zorzajs`. The package has no install scripts and no dependencies, so npm's script approval (`allowScripts`, `npm approve-scripts`) is not involved and nothing else is downloaded.

From 0.4.0 the npm package has no `"engines"` field. In earlier releases, and in a git install, `"engines"` says Node.js 24 or newer. That is for the repository's tools and for working on the engine. The package itself is browser code that the game's bundler compiles, so the game's build needs only the Node version its bundler needs. Under an older Node, npm 12.2.0 warns (`EBADENGINE`) and installs the package anyway; with `engine-strict` set, it refuses.

### Pinning a release and moving to a newer one

| Command | `package.json` gets | Installs |
| --- | --- | --- |
| `npm install zorzajs` | `"^0.3.0"` | The newest release. In 0.x, `^0.3.0` accepts later 0.3 releases and nothing from 0.4. |
| `npm install zorzajs@0.3.0` | `"^0.3.0"` | That release; the range is the same as above, so `npm update` can move it within 0.3. |
| `npm install --save-exact zorzajs@0.3.0` | `"0.3.0"` | That release only. `npm update` leaves it. |

The API changes between releases before 1.0. Read the release notes before moving. Moving from 0.3 to 0.4 also moves from the sources to the built package: the TypeScript settings that only the sources need can then go. To move to the newest release:

```sh
npm install zorzajs@latest
```

It writes `^` and the new version, also over a pinned one; add `--save-exact` to keep the pin. (Checked with npm 12.2.0.)

Pre-releases (a version such as `0.4.0-alpha.1`) are published under the dist-tag `next`, never `latest`, so `npm install zorzajs` and `zorzajs@latest` never install one; `npm install zorzajs@next` or the exact version does. A development version (`0.4.0-dev`) is never published.

A game that installed from a git tag moves to npm with `npm uninstall zorzajs`, then `npm install zorzajs`. The `allow-git=root` line below can then go, unless another dependency is a git one.

## Install from a git tag

Git tags are the alternative to npm, and the only way to install a commit that has no release. Releases are git tags (`v0.1.0`, `v0.2.0`, `v0.3.0`, …). The package entry is in `v0.3.0` and later, and the commands below install `v0.3.0`. For `v0.2.0`, see [before the package entry](#before-the-package-entry-v020).

A git install gets the TypeScript sources at every tag, also from 0.4.0 on: the JavaScript and declarations are built only for npm. It needs the [TypeScript settings for the sources](#typescript-for-the-sources) and a bundler that compiles TypeScript in `node_modules`.

**npm 12** refuses git dependencies by default. Allow the ones your own `package.json` names, in a `.npmrc` next to it, and commit that file, because `npm ci` on another machine needs it too:

```ini
allow-git=root
```

Then:

```sh
npm install github:Arkazzae/zorza.js#v0.3.0
```

`package.json` gets `"zorzajs": "github:Arkazzae/zorza.js#v0.3.0"`, and `package-lock.json` records the commit the tag named. The package has no install scripts, so npm's script approval is not involved here either.

**pnpm 10** needs no settings:

```sh
pnpm add github:Arkazzae/zorza.js#v0.3.0
```

### Pinning a git install and moving to a newer one

| Reference | Pins | Note |
| --- | --- | --- |
| `#v0.3.0` | A release. | The lock file keeps the commit, so `npm ci` installs the same code even if the tag were moved. |
| `#<commit>` | One commit. | A full or short hash. For a fix that has no release yet. |
| `#semver:^0.3.0` | The newest tag in the range when installed. | npm picks the tag by its name, then requires the `version` in that commit's `package.json` to be in the range too, and stops with `EALLOWGIT` when it is not; a release tag carries its own version. In 0.x, `^0.3.0` stays within 0.3. |
| `#dev` | Nothing. | The development branch; the API changes there without notice. |

To move to a newer release with npm, remove the dependency and add it at the new tag (`v0.4.0` here stands for that later release):

```sh
npm uninstall zorzajs
npm install github:Arkazzae/zorza.js#v0.4.0
```

With `allow-git=root`, npm 12 cannot change the reference of a git dependency in place: running `npm install github:Arkazzae/zorza.js#v0.4.0` over an installed one, or editing the reference in `package.json` and running `npm install`, stops with `EALLOWGIT` ("Fetching non-root packages of type "git" have been disabled"; npm 12.2.0). Editing the reference and running `npm install --allow-git=all` once also works. With pnpm, `pnpm add github:Arkazzae/zorza.js#v0.4.0` moves it in place.

## TypeScript

### The npm package (0.4.0 and later)

Nothing to set. The package carries its declarations, and `exports` gives each entry a `types` condition, so the compiler reads the `.d.ts` files and never the engine's sources: `allowImportingTsExtensions` and `erasableSyntaxOnly` are not needed, and the strict checks a game turns on report nothing inside the package, with `skipLibCheck` on or off. `tools/check-package.ts` checks this on every pull request and before every release, with TypeScript 6.0.3 and 7.0.2, `"moduleResolution"` `"bundler"` and `"nodenext"`, and `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noImplicitReturns`, `verbatimModuleSyntax`, `isolatedModules` and `"skipLibCheck": false`.

The declarations use types of `lib.dom` (the WebGPU interfaces, `ImageBitmap`, `ReadableStream` and more), so a game needs TypeScript 6.0 or newer (`lib.dom` has the WebGPU interfaces from 6.0 on) and `"DOM"` in `"lib"`. Only `zorzajs/core` and `zorzajs/physics` type-check without `lib.dom`, for code that runs under Node; `zorzajs/anim` does not, because it shares the pack reader's types, and neither does `zorzajs/geometry`, which returns the renderer's `MeshDesc` (its code runs under Node all the same).

### TypeScript for the sources

The npm releases before 0.4.0 and every git tag have no declaration files, so a game's compiler checks the engine's sources with the game's own `tsconfig.json`. `skipLibCheck` applies only to `.d.ts` files, so it does not skip them.

| Need | Why |
| --- | --- |
| TypeScript 6.0 or newer | `lib.dom` has the WebGPU interfaces from 6.0 on. Tested with 6.0.3 and 7.0.2. TypeScript 5.9 is not supported: even with `@webgpu/types` it reports 5 errors inside the engine. |
| `"allowImportingTsExtensions": true` | The engine's own imports end in `.ts` (ARCHITECTURE §1). Without it, the compiler reports 338 errors inside the engine. `"rewriteRelativeImportExtensions": true` serves too. Vite's TypeScript template already sets the first. |
| `"lib"` with `"DOM"` | The engine uses DOM types, the modules without a renderer too: audio and input are browser APIs, the pack reader uses `DecompressionStream`, animation uses `performance`. |
| `"moduleResolution": "bundler"` or `"nodenext"` | Both read the `exports` map; both were tested. |

Supported checks: the engine's own type check (`tools/typecheck.ts`) uses `strict`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noFallthroughCasesInSwitch`, `verbatimModuleSyntax`, `isolatedModules` and `erasableSyntaxOnly`, so a game may turn on any of them. Not supported with the sources, because they report errors inside the engine that a game cannot fix: `noUncheckedIndexedAccess` (about 6 500), `noPropertyAccessFromIndexSignature` (150) and `exactOptionalPropertyTypes` (19). The npm package of 0.4.0 and later allows all three.

A configuration that passes with TypeScript 6.0.3 and 7.0.2 (Vite's `vanilla-ts` template), for the sources and for the npm package alike:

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

Nothing to add. `lib.dom` types the WebGPU interfaces (`GPUDevice` and the rest), and the five flag objects it lacks (`GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `GPUMapMode`, `GPUColorWrite`) are declared by the package in `src/gpu/webgpu-constants.d.ts` (`dist/src/gpu/webgpu-constants.d.ts` in the npm package of 0.4.0 and later), which reaches the compiler with the renderer. `@webgpu/types` is optional. If you add it to `"types"`, its declarations merge with the package's, but keep `"skipLibCheck": true`: it and `lib.dom` declare the same interfaces, and without that setting the compiler reports about 180 conflicts between the two `.d.ts` files.

## Vite

No settings. From npm (0.4.0 and later) Vite bundles the package's JavaScript; from the sources (npm releases before 0.4.0, git tags) it compiles their TypeScript in `node_modules`, in the dev server (which pre-bundles each entry) and in `vite build`. Tested with Vite 8.4.0. A page that imports only `createEngine` builds to 253 kB minified, 89 kB with gzip (the npm package of 0.4.0-dev, installed from its tarball by `tools/check-package.ts`), byte for byte the bundle Vite makes when the page imports `src/engine.ts` by path, so neither the entry nor the built JavaScript costs anything; one that imports only `createOrbit`, `EngineError` and `vec3` builds to 1.7 kB, 0.8 kB with gzip. Vitest 5.1 runs tests that import the engine without settings.

Any other bundler works with the npm package of 0.4.0 and later, which is plain JavaScript modules. With the sources, it must compile TypeScript inside `node_modules`.

## Node

From npm (0.4.0 and later) the package is JavaScript, so a game's own Node script imports it directly, for game logic on a server or in tests. Every entry loads under Node, `zorzajs` itself included, because no module reads a browser global when it loads; the code that uses no browser API, such as the math and the physics, runs there. `tools/check-package.ts` imports all eight entries under Node 26, calls the math, steps a physics world and builds a model.

With the sources (npm releases before 0.4.0, git tags) it does not: Node strips types from `.ts` files except under `node_modules`, so `import('zorzajs/core')` from a game's own Node script fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` ("Stripping types is currently unsupported for files under node_modules"; Node 26.11). Code that needs the engine outside the browser then goes through the bundler: Vitest as it is, or a Vite library build whose output runs under Node. Such a build of code that imports `zorzajs/core`, `anim`, `audio`, `input` and `asset` was tested under Node 26.

The tools (`tools/pack.ts`, the audio tools) are not in the package. Run them from a clone of this repository at the tag of the version installed:

```sh
git clone --depth 1 --branch v0.3.0 https://github.com/Arkazzae/zorza.js.git zorza
node zorza/tools/pack.ts level.glb --out public/level.bin
```

## Before the package entry (v0.2.0)

At `v0.2.0` `package.json` has no `exports`, so `import … from 'zorzajs'` does not resolve. Installed from its git tag (`#v0.2.0`; it is not on npm), the engine can still be used by path, with three additions in the game:

- import by path inside the package: `zorzajs/src/engine.ts`, `zorzajs/src/asset/pack-reader.ts`, `zorzajs/src/anim/index.ts`, `zorzajs/src/core/math/vec3.ts`, and so on;
- declare the five WebGPU flag objects: copy [`src/gpu/webgpu-constants.d.ts`](../../src/gpu/webgpu-constants.d.ts) into the game, or add `@webgpu/types` to `"types"` with `"skipLibCheck": true`;
- set `"noUnusedParameters": false`, because one parameter in `src/anim/graph.ts` is unused there.

That release also has no `files` list, so the installed copy holds the whole repository (about 5 MB, with the tests, benchmarks and docs). Checked with TypeScript 7.0.2 and Vite 8.4.0.

## Why npm gets JavaScript and git the sources

- A git dependency is the repository as it is. Shipping JavaScript from it takes a `prepare` script that builds it at install. pnpm 10 refuses to install a git dependency that has one unless the game allowlists it (`ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED`). npm 12.2.0 ran the script while packing the clone, then warned that it had blocked it because the game had not approved it (`allowScripts`); by npm's source, an install with `--ignore-scripts` skips it. So the repository's `exports` point at the sources, and a git install has every requirement under [TypeScript for the sources](#typescript-for-the-sources).
- An npm release is built once, when it is published, and never at install. The publish workflow runs `tools/build-package.ts`, which removes the types as `tools/build.ts` does (so line and column numbers match the sources and no source maps are needed) and has the TypeScript compiler write the declarations. The workflow installs the compiler for that run only, so the repository still takes no dependency (ARCHITECTURE §1). `tools/check-package.ts` then installs the tarball into a throwaway project and checks it with strict TypeScript settings, plain Node and Vite before `npm publish`.
- The sources are not in the npm package: they would make the download about 0.5 MB larger (0.72 MB to 1.22 MB) and the installed package about 2 MB larger (2.6 MB to 4.7 MB), and the JavaScript already has their lines, columns and comments, and the declarations their documentation comments.
- What Vite builds from the JavaScript is byte for byte what it builds from the sources, so there is nothing to gain or lose at run time.
