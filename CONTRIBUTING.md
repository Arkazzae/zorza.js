# Contributing

There is no install step and no `node_modules`. Node.js 24 or newer runs all TypeScript sources and CLI tools directly.

## Setup

```sh
git config core.hooksPath .githooks
```

This enables the local commit-message hook enforced by CI.

## Commit messages and PR titles

Use `type(scope): subject`:

- **Types:** `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore`, `perf`
- **Scope:** optional, lowercase (`a-z`, `0-9`, `-`)
- **Subject:** starts with a lowercase letter or digit, max 72 characters total, no trailing period

Example: `fix(audio): keep a looped voice aligned after a seek`

Write commit messages and PR titles in your own words. Omit AI tool attributions, signatures, and generated-by trailers. Use your own Git identity; human `Co-authored-by` trailers are welcome.

## Commands

| Command | Purpose |
| --- | --- |
| `npm test` | Run all unit tests (`test/**/*.test.ts`) with `node --test`. |
| `npm run check-architecture` | Enforce module import boundaries, zero dependencies, erasable TS, `.ts` extensions, and physics determinism (`--exceptions` prints allowed exceptions). |
| `npm run typecheck` | Run strict browser type checking using a local `tsc` (`TSC=/path/to/tsc`). Skips if none is found. |
| `node tools/build.ts [--watch]` | Type-strip `src/`, `shaders/`, and `examples/` into `dist/`. |
| `TSC=/path/to/tsc node tools/build-package.ts` | Build the publishable npm package into `package/` (git-ignored). |
| `node tools/check-package.ts` | Pack `package/` and verify it against TypeScript 6/7, Node, and Vite in a temp directory (requires network). |
| `node tools/serve.ts [--mode opaque\|origin\|plain]` | Serve `dist/` at `http://localhost:4180/` (default `opaque` iframe sandbox). |
| `node tools/shot.ts --page examples/<name>/index.html` | Run a page in Chrome via CDP, capture a screenshot, and print stats JSON. Exits non-zero on any error. |
| `node tools/pack.ts <model.glb> --out <pack.bin>` | Pack GLB files into a `.bin` asset pack (`--inspect <pack.bin>` verifies). |
| `node tools/bench.ts --quick` | Run render and physics benchmarks against competing engines (`sh bench/fetch-vendors.sh` first). |
| `node tools/bench.ts --suite quality` | Run the 45-case glTF visual comparison suite (`sh bench/fetch-models.sh` first). |

## Linux GPU testing

On macOS, headless Chrome uses the hardware Metal adapter directly. On Linux, plain headless Chrome has no hardware WebGPU adapter, so run Chrome inside a headless [gamescope](https://github.com/ValveSoftware/gamescope) session:

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/shot.ts --page examples/viewer/index.html
```

Set `CHROME_BIN=/path/to/chrome` to pick a specific binary. Check `adapter.fallback` in the JSON output; `tools/bench.ts` refuses software adapters. See [GPU testing](docs/development/gpu-testing.md) for details.

## Before opening a pull request

1. Run `npm test`, `npm run check-architecture`, `npm run typecheck`, and `node tools/build.ts`.
2. For browser or rendering changes, run the affected pages with `tools/shot.ts` and confirm zero console/GPU errors and flat heap growth.
3. For rendering or material changes, verify the relevant models pass in `node tools/bench.ts --suite quality`.
4. If you changed package exports or public declarations, run `build-package.ts` and `check-package.ts`.

For repository layout, CI workflow details, and coding rules, see [Setup and testing](docs/development/setup-and-testing.md) and [ARCHITECTURE.md](ARCHITECTURE.md).
