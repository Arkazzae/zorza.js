# Contributing

Use Node.js 24+ and run `npm ci` after cloning. This installs the repository's pinned TypeScript compiler and Node types. The published engine has zero runtime dependencies.

> [!TIP]
> After cloning, enable the repo's commit-message hook so CI doesn't reject your commit subjects later:
> ```sh
> git config core.hooksPath .githooks
> ```

## Commit messages and PR titles

Format subjects as `type(scope): subject`, where `scope` is optional and lowercase (`a-z`, `0-9`, `-`). Keep the whole line under 72 characters, start the description with a lowercase letter or digit, and leave off the trailing period:

```
fix(audio): keep a looped voice aligned after a seek
```

Allowed types are `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, and `perf`. Describe the change in your own words under your own Git identity. Don't add AI tool attributions, signatures, or generated-by trailers; human `Co-authored-by` trailers are fine.

## Everyday commands

| Command | What it does |
| --- | --- |
| `npm test` | Runs all unit tests (`test/**/*.test.ts`) with `node --expose-gc --test` so the scene retention checks run. |
| `npm run check-architecture` | Checks module import direction, zero runtime dependencies, erasable TS, `.ts` extensions, and physics determinism. Pass `--exceptions` to see recorded exceptions. |
| `npm run typecheck` | Checks browser and Node code with the repository compiler. |
| `node tools/build.ts [--watch]` | Strips types from `src/`, `shaders/`, and `examples/` into `dist/`. |
| `node tools/build-package.ts` | Builds the publishable npm package into `package/` (git-ignored). |
| `node tools/check-package.ts` | Packs `package/` and tests the tarball against supported TypeScript versions, Node, and Vite in a temp folder (needs network). Fails when a backend's start grows past `tools/start-ceiling.json`, in the Vite build of a page that imports only `createEngine` or only `createEngine2D`; `--write-ceiling` lowers that ceiling and never raises it. |
| `node tools/serve.ts [--mode opaque\|origin\|plain]` | Serves `dist/` on `http://localhost:4180/` (defaults to an `opaque` sandbox iframe). |
| `node tools/shot.ts --page examples/<name>/index.html` | Runs a page in Chrome via CDP, saves a screenshot, and prints JSON stats. Exits non-zero on any error. |
| `node tools/pack.ts <model.glb> --out <pack.bin>` | Packs GLB files into a `.bin` asset pack (`--inspect <pack.bin>` verifies one). |
| `npm run bench` | Lists the available suites. [Setup and commands](bench/README.md) |
| `npm run bench -- quality` | Runs the 51-case visual suite after fetching vendors and models. |

## Running GPU tests on Linux

On macOS, headless Chrome uses the hardware Metal adapter out of the box. On Linux, headless Chrome only exposes software WebGPU, so run Chrome inside a headless [gamescope](https://github.com/ValveSoftware/gamescope) session:

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/shot.ts --page examples/viewer/index.html
```

Set `CHROME_BIN=/path/to/chrome` to pick a specific Chrome binary. Check `adapter.fallback` in the JSON output (`tools/bench.ts` refuses software adapters). More details live in [GPU testing](docs/development/gpu-testing.md).

## Before opening a PR

1. Run `npm test`, `npm run check-architecture`, `npm run typecheck`, and `node tools/build.ts`.
2. If you touched browser or renderer code, run the affected example pages through `tools/shot.ts` and check for zero errors and flat heap growth.
3. If you changed rendering or materials, verify the matching models pass in `node tools/bench.ts --suite quality`.
4. If you changed package exports or public types, run `build-package.ts` and `check-package.ts`.
5. If you made what a backend loads at start smaller, run `build-package.ts` and `check-package.ts --write-ceiling` and commit the lower `tools/start-ceiling.json`.
6. If you wrote documentation or a TSDoc comment, check it against [Writing documentation](docs/development/writing-docs.md).

For the full repository layout and CI details, read [Setup and testing](docs/development/setup-and-testing.md) and [ARCHITECTURE.md](ARCHITECTURE.md).
