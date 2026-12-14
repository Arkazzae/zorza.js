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
| `examples/` | Interactive viewer and test pages (`viewer`, `2d`, `physics2d`, `anim`, `audio`, `input`, `lifecycle`, `shared`) |
| `bench/` | Cross-engine render, physics, and quality suites ([bench/README.md](../../bench/README.md)) |
| `dist/`, `.shots/`, `package/` | Git-ignored build, screenshot, and npm package outputs |

## Coding rules

`node tools/check-architecture.ts` enforces these automatically:

- The engine and published CLI have zero runtime dependencies. Development tools and tests can import declared dev dependencies. Benchmark engines live in git-ignored `bench/.vendor/`.
- Erasable TypeScript only (no `enum`, `namespace`, constructor parameter properties, or decorators). Relative imports end in `.ts`, and filenames use `lower-kebab-case.ts`.
- `src/` never imports `node:` modules, and `tools/` never touches browser-only globals.
- Zero steady-state frame-loop allocations, zero post-load shader compiles, and strict load-time validation.
- Deterministic arithmetic in `src/physics/`, `src/physics2d/`, and `src/asset/pack-format.ts`.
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

The workflow runs four jobs on Ubuntu with Node 26 for pushes and pull requests targeting `main`, `dev` and `release/**`.

| Job | Checks |
| --- | --- |
| `commits` | Validates the PR title and each commit with `.githooks/commit-msg`. Runs the Node tests, architecture checker, both type checks and the example build. |
| `package` | Builds the npm package and checks installed consumers and the startup limits for both backends in 2D and 3D. |
| `shaders` | Validates WGSL and links GLSL ES programs with CPU tools. |
| `browser-smoke` | Runs the [software GPU fixtures](gpu-testing.md) in Chrome and Firefox. Firefox runs the WebGPU suite even when Chrome's independent canvas preflight reports a blank readback. |

A startup measurement counts the page entry, the selected backend's dynamic entry and their static imports. The package check measures minified bytes and per-file Brotli bytes under Vite. Run `node tools/check-package.ts --write-ceiling` to lower the limits in `tools/start-ceiling.json` after a size reduction. Vite merges chunks, so its counts can differ from the esbuild results in `tools/size.ts`.

### `.github/workflows/publish.yml`

Triggered by `v*` tags or manual dispatch on `main`. The build job checks that the tag matches `package.json` (rejecting `-dev`), runs tests, architecture and type checks, `build-package.ts`, and `check-package.ts --out`, then uploads the verified tarball. A start over its ceiling stops the release there. A separate publish job (`id-token: write`) verifies the tarball digest and manifest before running `npm publish --provenance`, targeting the `next` dist-tag for pre-releases containing `-` and `latest` otherwise.

After publishing a release candidate to `next`, run `node tools/check-package.ts --from-npm next`. The output names the downloaded version and reports the consumer checks against that tarball.

### `.github/workflows/examples.yml`

Publishing a stable GitHub Release builds the browser examples from that tag and deploys them to GitHub Pages. Select **GitHub Actions** as the Pages source in repository settings. The site opens the viewer by default. Each example is also available under its own `examples/<name>/` path.

> [!NOTE]
> Before merging renderer or physics changes, run the full hardware checks, benchmarks and image quality suite on the release host. CI covers a smaller set of browser fixtures on software renderers.
