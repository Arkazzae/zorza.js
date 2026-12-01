# Contributing

Write commit subjects and pull request titles as `type(scope): subject`. The scope is optional. Start the description with a lowercase word, keep the entire subject within 72 characters and omit the final period. For example, `fix(audio): keep a looped voice aligned after a seek`.

Allowed types are `feat`, `fix`, `refactor`, `test`, `docs`, `build`, `ci`, `chore` and `perf`. Describe the change in your own words. Omit AI/tool attributions, signatures, generated-by trailers and mentions from commit messages and PR titles. Use your own Git identity. Human co-author trailers are welcome.

Enable the local check after cloning:

```sh
git config core.hooksPath .githooks
```

The contribution workflow checks pushed commits, pull request commits, and edited PR titles, then runs the tests, the architecture check, the type check and the build; a second job builds the npm package and checks it as a game installs it.

The engine has no dependencies and no install step. Node.js 24 or newer runs the TypeScript sources and tools directly:

| Command | What it does |
| --- | --- |
| `npm test` | Runs every `test/**/*.test.ts` with `node --test`. |
| `node tools/check-architecture.ts` | Reads the sources and fails, naming file, line and rule, where they break the module table of ARCHITECTURE §3 (encoded in the tool), the rules of §1 (zero dependencies, erasable TypeScript, relative imports ending in `.ts`) or the determinism of §12. `npm run check-architecture` runs it too; `--exceptions` lists the imports the table accepts beyond §3, with their reasons. |
| `node tools/typecheck.ts` | Strict type check of the browser code with a TypeScript compiler already on the machine (`TSC=/path/to/tsc` picks one). It prints a notice and skips when none is found, and otherwise uses the newest one. Browser code is also checked with `noUnusedLocals` and `noUnusedParameters`, because games that install from a git tag type-check the engine's sources with their own settings ([installing](docs/start/installing.md#typescript-for-the-sources)). CI uses TypeScript 6.0.3; 7.0.2 passes too. |
| `node tools/build.ts [--watch]` | Strips the types from `src/`, `shaders/` and `examples/` into `dist/`. |
| `TSC=/path/to/tsc node tools/build-package.ts` | Builds the npm package into the git-ignored `package/`: JavaScript and `.d.ts` declarations for every file the entries reach, and a `package.json` for publication. It needs a TypeScript compiler, given by `TSC`, and stops when none is given. |
| `node tools/check-package.ts` | Packs `package/`, installs the tarball into a temporary project with TypeScript 6.0.3 and 7.0.2 and Vite from npm (never into the repository), and checks it with strict consumer settings, plain Node and a Vite build. Needs the network. |
| `node tools/serve.ts [--mode opaque\|origin\|plain]` | Serves `dist/` at `http://localhost:4180/`, by default inside a strict sandbox: an iframe with an opaque origin. |
| `node tools/shot.ts --page examples/audio/index.html` | Runs a page from `dist/` in headless Chrome inside that sandbox and prints its results as JSON. It exits non-zero on any page error. Set `CHROME=/path/to/chrome` when Chrome is not in its usual place; on Linux see below. |
| `node tools/pack.ts <model.glb> --out <pack.bin>` | Converts glTF binaries into a pack. `--inspect <pack.bin>` verifies one. |
| `node tools/bench.ts --quick` | Runs the benchmark suite against three.js, Babylon.js and PlayCanvas, then the physics comparison, in headless Chrome. Run `sh bench/fetch-vendors.sh` first: it downloads the other engines and the bundler into the git-ignored `bench/.vendor/`. CI does not run benchmarks. See [bench/README.md](bench/README.md). |
| `node tools/bench.ts --suite quality` | Draws public glTF test models in Zorza, three.js and Babylon.js under the same conditions and compares the pictures: the measure a rendering or material feature is judged by (ARCHITECTURE §11). Run `sh bench/fetch-models.sh` first: it downloads the models into the git-ignored `bench/.models/`. `--models A,B --tolerance-from <run>` re-runs a few models against an earlier full run. |

On macOS headless Chrome renders on the real GPU as it is. On Linux it offers no WebGPU adapter, or only a software one, so `tools/shot.ts` and `tools/bench.ts` run Chrome with a window inside a headless [gamescope](https://github.com/ValveSoftware/gamescope) session, which shows nothing on the desktop (`tools/chrome.ts` records what was measured):

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
node tools/shot.ts --page examples/viewer/index.html
```

`CHROME_BIN=/path/to/chrome` picks the browser the wrapper starts. The result's `adapter` names the GPU the page got; `adapter.fallback` marks a software adapter, and `tools/bench.ts` refuses to run on one.

Before opening a pull request, run the tests, the architecture check, the type check and the build. For changes to browser code, also run the affected example pages with `tools/shot.ts`.
