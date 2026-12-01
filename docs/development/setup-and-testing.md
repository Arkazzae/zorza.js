# Setup and testing

How to work on the engine itself: the repository layout, the commands that must pass before a change is done, the commit message rule and what the continuous-integration workflow runs. For someone who wants to fix or extend Zorza. The short version is [CONTRIBUTING.md](../../CONTRIBUTING.md); this page explains the parts.

## Setup

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
git config core.hooksPath .githooks      # enables the commit message check locally
node --version                            # 24 or newer
```

There is no install step. The engine has no runtime or build-time packages and no `node_modules`; Node 24 or newer runs the TypeScript sources and the tools directly.

## Repository layout

| Path | Holds |
| --- | --- |
| `src/` | The engine. `core/` (math, pools, clock, handles, asserts), `gpu/`, `render/`, `scene/`, `anim/`, `asset/`, `audio/`, `input/`, `physics/`, `ui/`, and the public entry `engine.ts`. The module table, with what may import what, is [ARCHITECTURE.md §3](../../ARCHITECTURE.md#3-module-map-and-ownership). |
| `shaders/` | WGSL as TypeScript modules, each exporting a string. Struct and binding declarations are generated from the same tables the TypeScript uses ([§6](../../ARCHITECTURE.md#6-shaders-shaders)). |
| `tools/` | The command-line tools ([reference](../reference/tools.md)); `tools/pack/` is the packer and `tools/audio/` the audio tools. |
| `test/<area>/<name>.test.ts` | Tests, run with `node --test`. One folder per area: `anim`, `asset`, `audio`, `bench`, `core`, `input`, `pack`, `physics`, `render`, `scene`, `tools`, `ui`. `test/physics/` also holds files that `node --test` does not pick up: helpers (`helpers.ts`, `overlap-ruler.ts`), the scenes `alloc.test.ts` runs in a child process under `--expose-gc` (`alloc-scenes.ts`), and the physics gate over many seeds (`pile-gate.ts`). |
| `examples/` | The viewer and the test pages for animation, audio, input and lifecycle; `shared/` holds the procedural content generators. They are also the worked examples of the guides. |
| `bench/` | The same scenes built in this engine and in three.js, Babylon.js and PlayCanvas; the physics suite; the quality suite ([benchmarks and quality](benchmarks-and-quality.md)). |
| `dist/` | Build output (git-ignored). |
| `.shots/` | Screenshots and run outputs (git-ignored). |

## Ground rules for code

From [ARCHITECTURE.md §1](../../ARCHITECTURE.md#1-ground-rules); `node tools/check-architecture.ts` enforces the ones that can be checked.

- **Zero dependencies.** No npm packages, runtime or dev. Competing engines appear only inside `bench/`, which downloads them and never commits them.
- **Erasable TypeScript only:** no `enum`, `namespace`, constructor parameter properties or decorators. Relative imports end in `.ts`. Files are `lower-kebab-case.ts`.
- **`src/` never imports `node:` modules, and `tools/` never imports browser-only ones.**
- **No allocation in the frame loop, no shader compilation after load, fail at load and not in the frame.**
- **Code and comments in English.** Comments explain constraints and reasons, not what the next line does.
- If code needs to deviate from ARCHITECTURE.md, change that file in the same change and say so.

## Commands

| Command | What it does |
| --- | --- |
| `npm test` | Runs every `test/**/*.test.ts` with `node --test`. Needs no GPU and no browser. |
| `node tools/check-architecture.ts` | Fails, naming file, line and rule, where the sources break the module table, the ground rules or the determinism rules. `--exceptions` lists the imports the table accepts beyond §3, with reasons. `npm run check-architecture` runs it too. |
| `node tools/typecheck.ts` | Strict type check of the browser code with a TypeScript compiler already on the machine; `TSC=/path/to/tsc` picks one. It prints a notice and skips when it finds none. Browser code is also checked with `noUnusedLocals` and `noUnusedParameters`, because games that install from a git tag type-check the engine's sources with their own settings ([installing](../start/installing.md#typescript-for-the-sources)). CI uses TypeScript 6.0.3; 7.0.2 passes too. |
| `node tools/build.ts [--watch]` | Type-strips `src/`, `shaders/` and `examples/` into `dist/`. |
| `TSC=/path/to/tsc node tools/build-package.ts` | Builds the npm package into the git-ignored `package/`: JavaScript and `.d.ts` declarations for every file the entries reach, and a `package.json` for publication. Needs `TSC`. |
| `node tools/check-package.ts` | Checks the built package as a game installs it: the tarball's contents, strict type checks with TypeScript 6.0.3 and 7.0.2, plain Node, a Vite build. Installs those from npm into a temporary directory, so it needs the network. |
| `node tools/serve.ts [--mode opaque\|origin\|plain]` | Serves `dist/` at `http://localhost:4180/`. |
| `node tools/shot.ts --page examples/...` | Runs a page in headless Chrome and prints JSON ([GPU testing](gpu-testing.md)). |
| `node tools/pack.ts` | The packer. |
| `node tools/bench.ts` | The benchmark and quality suites. |

The scripts in `package.json` are shortcuts: `npm run build`, `check-architecture`, `serve`, `shot`, `test`, `typecheck`.

**A TypeScript compiler without installing anything into the repository.** Install one into a scratch folder and point `TSC` at it:

```sh
npm install --prefix /tmp/ts --ignore-scripts typescript@6.0.3
TSC=/tmp/ts/node_modules/.bin/tsc node tools/typecheck.ts
```

The tool reports `typecheck: browser code (src, shaders, examples): 0 errors`. `tools/` and `test/` are checked as well when `@types/node` is found. The same `TSC` builds the npm package:

```sh
TSC=/tmp/ts/node_modules/.bin/tsc node tools/build-package.ts
node tools/check-package.ts
```

The first prints `build-package: zorzajs@<version>: N sources -> N files (…) -> package`, the second one line per check and `check-package: passed (10 checks)`. Run both after changing an entry, `package.json` or anything a declaration shows.

## Before a pull request

Run, in this order, and fix what they report:

```sh
npm test
node tools/check-architecture.ts
node tools/typecheck.ts
node tools/build.ts
```

For changes to browser code, also run the affected example pages with `tools/shot.ts`. A change is done when its tests pass, the shot run is clean (no console or GPU validation errors), the JS heap does not grow across a 300-frame run, and, for a rendering or material feature, the reference models for it agree in the quality suite ([ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules)).

Pure logic (math, pack round trips, animation sampling, sorting, audio allocation, input actions, the physics module) has `node --test` tests. GPU code is verified in a real browser. Much of the renderer is also tested under Node against a fake WebGPU device (`test/render/fakes.ts`), which keeps a census of every buffer, texture and query set and throws on any use of a destroyed object; the teardown and lifecycle tests use it. It is a test helper, not part of the API.

## Commit messages and pull request titles

Write the subject as `type(scope): subject`:

- the type is one of `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `perf`;
- the scope is optional, lowercase, and may contain digits and hyphens;
- the description starts with a lowercase letter or a digit, the whole subject is at most 72 characters, and there is no final period.

For example `fix(audio): keep a looped voice aligned after a seek`. Merge commits are exempt. The subject describes the change in your own words. The check also rejects any message that names an AI tool or assistant, so omit attributions, signatures and generated-by trailers; use your own Git identity. Human co-author trailers are welcome.

`.githooks/commit-msg` is the check, and CI runs the same script on every commit of a push or pull request and on the pull request's title.

## Continuous integration

`.github/workflows/contributions.yml` runs on pushes to `main` and on pull requests against it (opened, edited, synchronised, reopened). Two jobs, on Ubuntu with Node 26. The first:

1. **Commits and title.** `.githooks/commit-msg` on the pull request title and on every commit in the range.
2. **`npm test`.**
3. **`node tools/check-architecture.ts`.**
4. **Type check.** Installs TypeScript 6.0.3 into a temporary prefix, runs `tools/typecheck.ts` with `TSC` set, and requires its output to say it used TypeScript 6.0.3, so a skipped check fails the job.
5. **`node tools/build.ts`.**

The second, `package`, installs TypeScript 6.0.3 into a temporary prefix, builds the npm package with `tools/build-package.ts` and checks it with `tools/check-package.ts`, so a change that would break the published package fails before a release. `.github/workflows/publish.yml` (a `v*` tag, or a manual run on `main`) has two jobs. The first, without the publishing token, checks that a tag names the version in `package.json` and refuses a version with `-dev`, runs the tests, the architecture check and the same two steps, and uploads the tarball `tools/check-package.ts --out` checked. The second, the only job with `id-token: write`, downloads that tarball, checks its name, digest and inner `package.json` against `package.json` and the ref, and publishes it with provenance, under the dist-tag `next` for a pre-release (a version with `-`) and `latest` otherwise; it installs nothing.

CI does not run benchmarks, the quality suite or any browser: those need a GPU and take hours ([benchmarks and quality](benchmarks-and-quality.md)).
