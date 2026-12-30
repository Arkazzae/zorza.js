# Setup and testing

Repository layout, coding rules, local checks, and CI workflows for working on Zorza.js itself. For the short command list and commit rules, see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Quick setup

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
git config core.hooksPath .githooks
node --version   # Node 24+
npm ci
```

## Repository layout

| Directory | Contents |
| --- | --- |
| `src/` | Engine modules: `core/`, `gpu/`, `2d/`, `render/`, `scene/`, `anim/`, `asset/`, `audio/`, `input/`, `physics/`, `physics2d/`, `fx/`, `ui/`, `engine.ts`, `index.ts` ([module map](../../ARCHITECTURE.md#3-module-map-and-ownership)) |
| `shaders/` | WGSL modules (`*.wgsl.ts`) exporting explicitly typed `string` constants |
| `tools/` | Node CLI tools (`tools/pack.ts`, `tools/audio/`, etc.; see [Tools reference](../reference/tools.md)); the packer they run is `src/pack/` |
| `test/` | Unit tests (`test/<area>/<name>.test.ts`) run with `node --test`, plus `test/render/fakes.ts` (fake WebGPU census device) and `test/physics/pile-gate.ts` |
| `docs/` | Documentation ([index](../README.md)). `docs/site.json` lists the package's modules and places every page under `start/`, `guides/` and `reference/` in a module's Guides or API for the website, which reads it at a release tag; `test/docs/site-manifest.test.ts` fails when a page or a package entry is missing from it |
| `examples/` | Interactive viewer and test pages (`viewer`, `2d`, `physics2d`, `anim`, `audio`, `input`, `lifecycle`, `shared`) |
| `bench/` | Cross-engine render, physics, and quality suites ([bench/README.md](../../bench/README.md)) |
| `dist/`, `.shots/`, `package/` | Git-ignored build, screenshot, and npm package outputs |

## Coding rules

`node tools/check-architecture.ts` enforces these automatically:

- The engine and published CLI have zero runtime dependencies. Development tools and tests can import declared dev dependencies. Benchmark engines live in git-ignored `bench/.vendor/`.
- Erasable TypeScript only (no `enum`, `namespace`, constructor parameter properties, or decorators). Relative imports end in `.ts`, and filenames use `lower-kebab-case.ts`.
- `src/` never imports `node:` modules, and `tools/` never touches browser-only globals.
- Zero steady-state frame-loop allocations, zero post-load shader compiles, and strict load-time validation.
- Deterministic arithmetic in `src/physics/`, `src/physics2d/`, and the four codec and table modules exported by `src/asset/pack-format.ts`.
- English code and comments focused on constraints and invariants.

## Running local checks

```sh
npm test
npm run check-architecture
npm run typecheck
node tools/build.ts
```

### Package verification

```sh
node tools/build-package.ts
node tools/check-package.ts
```

Run `build-package.ts` and `check-package.ts` whenever you touch `package.json` exports or public `.d.ts` surfaces. For browser or rendering changes, also run the affected example pages through `tools/shot.ts` ([GPU testing](gpu-testing.md)) and the relevant models in `--suite quality` ([Benchmarks and quality](benchmarks-and-quality.md)).

## Continuous integration

### `.github/workflows/contributions.yml`

The workflow runs six jobs on Ubuntu with Node 26 for pushes and pull requests targeting `main`, `dev` and `release/**`.

| Job | Checks |
| --- | --- |
| `checks` | Validates the PR title and each commit with `.githooks/commit-msg`. Runs the architecture checker, both type checks and the example build. |
| `test` | Runs `npm test`'s files split over four runners (`node --expose-gc --test --test-shard=N/4`). Together the shards run every file once, including the scene retention tests. |
| `commits` | Passes only when `checks` and all four `test` shards succeeded (a cancelled or skipped one fails it). This is the check that branch protection requires. |
| `package` | Builds the npm package and checks installed consumers, the startup limits for both backends in 2D and 3D, and what each kind of content downloads before its first frame. |
| `shaders` | Validates WGSL and links GLSL ES programs with CPU tools. |
| `browser-smoke` | Runs the [software GPU fixtures](gpu-testing.md) in Chrome and Firefox. Firefox runs the WebGPU suite even when Chrome's independent canvas preflight reports a blank readback. |

A startup measurement counts the page entry, the selected backend's dynamic entry and their static imports. The package check measures minified bytes and per-file Brotli bytes under Vite. Both figures it holds are taken with the content hash in every chunk name zeroed and the version in the errors link replaced by one fixed text, Brotli at quality 9, so a release that only changes the version moves no figure; quality 11 of the files as served is printed beside it and not compared. A ceiling file in an older Brotli unit is refused, and `--write-ceiling` only lowers figures of its own unit. Run `node tools/check-package.ts --write-ceiling` to lower the limits in `tools/start-ceiling.json` after a size reduction. Vite merges chunks, so its counts can differ from the esbuild results in `tools/size.ts`.

A first-frame measurement counts what one kind of content downloads before its first frame. Code that leaves the start for a later chunk still counts there. A kind is a small Vite page in `FIRST_FRAME_KINDS` in `tools/check-package.ts`, built against the same package. The page entry and the chunks of every dynamic import the content triggers are counted, each with its static imports. Those imports include the backend, the scene runtime, the texture upload and the block-format code. The kinds are:

- a scene without textures, and one with PNG textures;
- a scene with block-compressed levels that the application gives;
- a pack without texture variants and a pack with block-compressed variants;
- a scene with TAA, with a screen hook that reads depth, and with an irradiance grid fetched as data or baked by `zorzajs/gi`;
- a 2D sprite drawn from an image.

Each page is as small as its user's own page. The 3D scenes make their quad with `buildMesh`, as an application makes geometry in code, so their figures include `buildMesh`. The pack pages include the pack reader and `placeModel`, and the baked grid includes `zorzajs/gi`. Each page runs in an `async function main()` that it calls last. A page that awaits at its top level splits the start into many more chunks under Rolldown, so the kinds don't. Kinds whose pages import the same names share one Vite build, with each page as an entry. The builds run at the same time (`tools/first-frame-build.ts`).

Each kind is measured on each backend in minified bytes, Brotli bytes in the unit of the start (quality 9, chunk hashes and the version in the errors link zeroed), and loading rounds. A round is the requests that can only start after the previous ones arrived, and the entry is the first. `tools/first-frame-ceiling.json` records each figure, and a kind fails when a figure grows by one byte or one round. A kind also fails when a chunk it fetches holds a name of a feature in `FIRST_FRAME_FEATURES` that its content doesn't use. For now that means the block-compressed texture code, which only content with such textures may fetch. The reader of a pack without variants can name the formats. The check also inspects Vite’s module list for each downloaded chunk, including shared static imports. Only pages with compressed textures may fetch the format table or block upload modules. A compressed page must load the table to prove the check can see it. Run `node tools/check-package.ts --write-first-frame-ceiling` to lower the file to what was measured. It never raises a figure, so a raise is a hand edit that review sees. Until the file exists, the check reports the figures and passes.

To add a kind, add its page to `FIRST_FRAME_KINDS` and name the user it stands for and the features it uses. For each backend, list the engine modules its page imports dynamically, round by round. `test/tools/first-frame-loading.test.ts` runs the page in Node on fake WebGPU and WebGL 2 devices and fails when the list leaves out an import, names one the page doesn't make or puts one in another round. The failure prints what the page imported. Then write its ceiling with `--write-first-frame-ceiling`. A new package entry that applications use before their first frame gets its own kind the same way: one more entry in `FIRST_FRAME_KINDS`, whose page imports the new entry. A page that imports names no other kind imports gets a Vite build of its own, so it moves no other kind's figures. To keep a new feature's code away from content that doesn't use it, add the feature to `FIRST_FRAME_FEATURES` with names that only its code holds. Every kind that uses the feature names it in `uses`.

### `.github/workflows/publish.yml`

Triggered by `v*` tags or manual dispatch on `main`. The build job checks that the tag matches `package.json` (rejecting `-dev`), runs tests, architecture and type checks, `build-package.ts`, and `check-package.ts --out`, then uploads the verified tarball. A start over its ceiling stops the release there. A separate publish job (`id-token: write`) verifies the tarball digest and manifest before running `npm publish --provenance`, targeting the `next` dist-tag for pre-releases containing `-` and `latest` otherwise.

After publishing a release candidate to `next`, run `node tools/check-package.ts --from-npm next`. The output names the downloaded version and reports the consumer checks against that tarball.

> [!NOTE]
> Before merging renderer or physics changes, run the full hardware checks, benchmarks and image quality suite on the release host. CI covers a smaller set of browser fixtures on software renderers.

## Packing from a clone

In a clone of the repository, run the packer and the audio tools with Node 24 or later:

```sh
node tools/pack.ts level.glb --out public/level.bin
```

Check out the tag that matches the engine version your game installed, so the packer and the reader match.

## Tools on the developer machine

| Tool | Requirement |
| --- | --- |
| Node.js | 24 or later (`"node": ">=24"`) for repository tools and tests |
| Development dependencies | Run `npm ci` for tests, type-checking, architecture checks and package builds |
| `ffmpeg` and `ffprobe` (optional) | Only for the audio prep scripts in `tools/audio/` |
| Chrome and `gamescope` (Linux only) | For automated browser tests (`tools/shot.ts`) and benchmarks (`tools/bench.ts`). macOS uses headless Chrome directly |

## Write the release record

Each row of the [0.9.0 ledger](status-0.9.0.md) names a feature and links to the tests, browser pages or measurements that establish its result. From a clean checkout, build the pages and package at the revision under review.

```sh
node tools/build.ts
node tools/build-package.ts
node tools/gpu-pass.ts --frames 300 --out .shots/gpu-pass
node tools/check-package.ts > .shots/check-package.txt
node tools/release-record.ts --strict --gpu .shots/gpu-pass --package-log .shots/check-package.txt --tests
```

Use `--strict` to qualify a candidate. It reads the reports without overwriting the record. It requires a completed package check for this version, measurements under the byte and request limits, all priority A rows complete and the linked tests passing. Review the [rendering comparisons](benchmarks-and-quality.md#merge-gate-for-rendering-changes), heap growth and performance measurements separately.

Every [planned browser case](../../tools/gpu-pass-cases.ts) needs its summary and raw JSON from at least 300 measured frames. The check compares the browser inputs at each recorded commit with the checkout. Fetch those commits before checking reports from another machine. A software adapter, a failed check, a reported late compile or a GPU error fails qualification.

When a GPU lacks a texture format, repeat those cases on hardware that supports it. Keep the raw files with each summary. List the extra directory last so its results replace the earlier attempts for those case IDs and backends.

```sh
node tools/gpu-pass.ts --only compressed-astc,compressed-etc2 --frames 300 --out .shots/native
node tools/release-record.ts --strict --gpu .shots/gpu-pass --gpu .shots/native --package-log .shots/check-package.txt --tests
```

For a historical report, omit `--strict` and `--check`. The tool writes [the release record](release-record-0.9.0.md) or the path given by `--out`. A successful write can include failures. The lighter `--check` checks the supplied results and leaves the record untouched.

The report lists each feature by backend, the machines and revisions, deferrals, failures, open items and API examples. A completed study with a linked development document reads “evaluated”. The startup table compares the package with `v0.8.2` and uses committed limits when no package log is supplied. Update quiet-machine measurements by hand between the two `quiet-machine` comments. Later runs preserve that section.

## Build the standalone archive

End users download `zorza-standalone.zip` from [GitHub Releases](https://github.com/Arkazzae/zorza.js/releases). To build and check it yourself, you need a clone with Node 24 or later, `zip` and `unzip`. These commands use the same compiled package and pinned esbuild version as the release workflow:

```sh
npm ci --ignore-scripts
node tools/build-package.ts
version=$(node -p "require('./bench/vendor-package.json').dependencies.esbuild")
npm install --prefix .shots/bundler --ignore-scripts --no-audit --no-fund "esbuild@$version"
node tools/build-standalone.ts --esbuild .shots/bundler/node_modules/.bin/esbuild
node tools/check-standalone.ts
```

The builder writes `.shots/zorza-standalone.zip` and refuses to replace an existing file. For a second build, pass a new filename with `--out` and the same filename to the checker with `--zip`. A manual run of the [standalone workflow](../../.github/workflows/standalone.yml) produces an artifact for review. Only a published release event attaches the verified ZIP to the release.
