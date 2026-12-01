# Setup and testing

Repository layout, coding rules, local verification workflow, and CI pipelines for contributors working on Zorza.js itself. For the quick command summary and commit rules, see [CONTRIBUTING.md](../../CONTRIBUTING.md).

## Quick setup

```sh
git clone https://github.com/Arkazzae/zorza.js.git
cd zorza.js
git config core.hooksPath .githooks
node --version   # Node 24+
```

There is no `npm install` step and no `node_modules`.

## Repository layout

| Directory | Contents |
| --- | --- |
| `src/` | Engine modules: `core/`, `gpu/`, `render/`, `scene/`, `anim/`, `asset/`, `audio/`, `input/`, `physics/`, `fx/`, `ui/`, `engine.ts`, `index.ts` ([module map](../../ARCHITECTURE.md#3-module-map-and-ownership)) |
| `shaders/` | WGSL modules (`*.wgsl.ts`) exporting explicitly typed `string` constants |
| `tools/` | Zero-dependency Node CLI tools (`tools/pack/`, `tools/audio/`, etc.; see [Tools reference](../reference/tools.md)) |
| `test/` | Unit tests (`test/<area>/<name>.test.ts`) run with `node --test`, plus `test/render/fakes.ts` (fake WebGPU census device) and `test/physics/pile-gate.ts` |
| `examples/` | Interactive viewer and test pages (`viewer`, `anim`, `audio`, `input`, `lifecycle`, `shared`) |
| `bench/` | Cross-engine render, physics, and quality suites ([bench/README.md](../../bench/README.md)) |
| `dist/`, `.shots/`, `package/` | Git-ignored build, screenshot, and npm package outputs |

## Coding rules

Enforced by `node tools/check-architecture.ts`:

- Zero npm dependencies (runtime or dev); competing engines live only in git-ignored `bench/.vendor/`.
- Erasable TypeScript only (no `enum`, `namespace`, constructor parameter properties, or decorators). Relative imports end in `.ts`; filenames use `lower-kebab-case.ts`.
- `src/` never imports `node:` modules; `tools/` never imports browser-only globals.
- Zero steady-state frame-loop allocations; zero post-load shader compiles; validate at load.
- Strict deterministic arithmetic in `src/physics/` and `src/asset/pack-format.ts`.
- English code and comments explaining constraints and invariants.

## Running local checks

```sh
npm test
npm run check-architecture
npm run typecheck
node tools/build.ts
```

### Type-checking and package verification without touching `node_modules`

Install TypeScript into a scratch directory outside the repo and point `TSC` at it:

```sh
npm install --prefix /tmp/ts --ignore-scripts typescript@6.0.3
TSC=/tmp/ts/node_modules/.bin/tsc node tools/typecheck.ts
TSC=/tmp/ts/node_modules/.bin/tsc node tools/build-package.ts
node tools/check-package.ts
```

Run `build-package.ts` and `check-package.ts` whenever you modify `package.json` exports or public `.d.ts` surfaces. For browser/rendering changes, also run affected example pages with `tools/shot.ts` ([GPU testing](gpu-testing.md)) and relevant models in `--suite quality` ([Benchmarks and quality](benchmarks-and-quality.md)).

## Continuous integration

### `.github/workflows/contributions.yml` (pushes & PRs to `main`, Ubuntu + Node 26)
1. **Job 1:** `.githooks/commit-msg` on PR title and every commit → `npm test` → `node tools/check-architecture.ts` → strict `tools/typecheck.ts` using TypeScript 6.0.3 (fails if skipped) → `node tools/build.ts`.
2. **Job 2 (`package`):** Builds the npm package with `tools/build-package.ts` and runs all 10 consumer checks via `tools/check-package.ts`.

### `.github/workflows/publish.yml` (`v*` tags or manual dispatch on `main`)
1. Validates tag matches `package.json` version (rejects `-dev`), runs tests, architecture check, `build-package.ts`, and `check-package.ts --out`, uploading the verified tarball.
2. Separate publish job (`id-token: write`) verifies tarball digest/manifest and runs `npm publish --provenance` (`next` dist-tag for pre-releases containing `-`, `latest` otherwise).

CI does not run GPU browser tests, benchmarks, or the quality suite.
