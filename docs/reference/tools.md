# Tools

Every command-line tool in `tools/`, with its flags, defaults, output and exit codes. All of them run with Node 24 or newer, directly on their `.ts` source, and need no installed packages; `build-package.ts` needs a TypeScript compiler named by `TSC`, and `check-package.ts` downloads TypeScript and Vite into a temporary directory. The contract is in [ARCHITECTURE.md §9](../../ARCHITECTURE.md#9-tools-tools); this page follows the code. For a task-oriented walk-through see the [pack guide](../guides/assets-and-packs.md), the [quick start](../start/quick-start.md) and [GPU testing](../development/gpu-testing.md).

| Tool | Purpose |
| --- | --- |
| [`build.ts`](#buildts) | Type-strips `src/`, `shaders/` and `examples/` into `dist/` |
| [`serve.ts`](#servets) | Serves `dist/`, optionally inside a restrictive sandbox |
| [`pack.ts`](#packts) | Converts GLB files into packs; inspects packs |
| [`shot.ts`](#shotts) | Runs a page in Chrome, prints JSON, saves a screenshot |
| [`bench.ts`](#benchts) | Benchmark suites and the quality suite |
| [`bench-physics.ts`](#bench-physicsts) | Times the physics module's step, phase by phase |
| [`check-architecture.ts`](#check-architecturets) | Checks the sources against the module table and the ground rules |
| [`typecheck.ts`](#typecheckts) | Strict type check with a TypeScript compiler found on the machine |
| [`build-package.ts`](#build-packagets) | Builds the npm package: JavaScript, declarations and its `package.json` |
| [`check-package.ts`](#check-packagets) | Checks the built package as a game installs it |
| [`chrome-gamescope.sh`](#chrome-gamescopesh) | Chrome inside a headless gamescope session (Linux) |
| [`audio/`](#audio-tools) | Audio sprites, manifests, envelopes and loudness reports (need ffmpeg) |
| [`brdf-fit.ts`](#brdf-fitts) | Refits the constants of the multiple-scattering compensation |

`tools/chrome.ts` (which Chrome, with which flags) and `tools/png.ts` (a dependency-free PNG reader and writer for the benchmark driver) are modules the tools import, not commands. `chrome.ts` reads three environment variables; see [GPU testing](../development/gpu-testing.md#choosing-the-browser).

## build.ts

```sh
node tools/build.ts [--watch] [--root <dir>] [--out <dir>]
```

Removes the types from every `.ts` file under `src/`, `shaders/` and `examples/` and writes the result to `dist/`, rewriting relative `.ts` specifiers to `.js`. Every other file in those folders (HTML, JSON, images) is copied unchanged. Types are replaced by whitespace, so line and column numbers in `dist/` match the sources and no source maps are needed.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--watch` | off | Rebuilds changed files; prints `build: watching ...` and runs until interrupted. |
| `--root` | the repository | The directory holding `src/`, `shaders/` and `examples/`. |
| `--out` | `<root>/dist` | Output directory. |

On success it prints `build: N stripped, N copied, N removed -> dist (N ms)`. TypeScript that cannot be erased (`enum`, `namespace`, constructor parameter properties, decorators) fails the build, names the file, and exits with status 1.

## serve.ts

```sh
node tools/serve.ts [--port 4180] [--mode opaque|origin|plain] [--root dist]
                    [--ranges media|all] [--connects host,host] [--quiet]
```

A development server that frames pages the way restrictive hosts embed games. Run `node tools/build.ts` first; the server exits with a message when its root does not exist.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port` | `4180` | |
| `--mode` | `opaque` | `opaque`: a shell page frames the page in an iframe with an opaque origin (no storage, workers only from `blob:`, every request cross-origin) and a CSP that allows only the launch directory. `origin`: the frame runs on its own origin `http://<label>.frames.localhost:<port>` with `allow-same-origin`, and every file needs a partitioned launch cookie. `plain`: `dist/` served directly, with no shell and no CSP. |
| `--root` | `dist` | Directory to serve. |
| `--ranges` | `media` | In `opaque` and `origin` modes `Range` is honoured only for `audio/*` and `video/*`; a pack requested with a `Range` header comes back whole with status 200. `all` lifts that, to test a range-reading path. |
| `--connects` | none | Comma-separated extra hosts the framed page may load from and connect to, added to its CSP. |
| `--quiet` | off | Do not log each request. |

Addresses:

| Mode | Page URL |
| --- | --- |
| `plain` | `http://localhost:4180/examples/viewer/index.html?scene=materials` |
| `opaque`, `origin` | `http://localhost:4180/?page=examples/viewer/index.html&scene=materials`. Opening `/` lists the HTML pages under the root. |

`GET /_serve/stats` returns the request counts as JSON (`?reset=1` clears them). In `opaque` and `origin` modes files are sent with `Cache-Control: no-store`, so nothing is reused from the HTTP cache. `.bin` is served as `application/octet-stream`. The `origin` mode needs a browser that resolves `*.localhost` (Chrome does).

## pack.ts

```sh
node tools/pack.ts <a.glb> [b.glb ...] --out <file.bin> [--stats] [--order priority|input] [--no-node-animation]
node tools/pack.ts --out-dir <dir> --group <name> <a.glb ...> [--group <name> <b.glb ...> ...] [--stats] [--order priority|input] [--no-node-animation]
node tools/pack.ts --inspect <file.bin>
```

| Flag | Meaning |
| --- | --- |
| `--out <file.bin>` | Writes one pack from all the inputs. |
| `--out-dir <dir>` with `--group <name> <glb ...>` | Writes one standalone pack per group, `<dir>/<name>.bin`. A group name is file-safe (`[\w.-]+`) and may be used once. Give inputs only after a `--group`. An image used by two groups is stored in both, with a warning. |
| `--stats` | Prints, per pack, what each model and mesh became. For a mesh with expanded instancing, how many instances became how many parts and what they add; for node animation, how the skeleton was made; for texture transforms, how many materials were placed by the instance record, by baking and by the fragment shader, and the largest UV error; for a mesh with morph targets, the number and kind of targets, their size before compression and the largest position-delta error. |
| `--order priority\|input` | Section order. `priority` (default): every model's geometry and skeleton in input order, then small images and clips per model, then large images, smallest first. `input`: model by model. |
| `--no-node-animation` | Packs models whose clips move plain nodes at their rest pose as static geometry, with a warning per model. By default they become one skinned mesh that their clips animate. |
| `--inspect <file.bin>` | Prints the header, the table of contents and every model, and verifies each section's length and CRC-32. Takes nothing else. |
| `--help`, `-h` | Prints the usage. |

Input is GLB only. The pack's models are named from `asset.extras.name`, `extras.name` or the default scene's `extras.name` when one is a non-empty string, otherwise from the file name without `.glb`. Two inputs may not produce one model name. Warnings are printed to standard error as `warning: ...`, including one for every pack above 16 MiB. It prints `wrote <path>: N bytes (...), N model(s)` for each pack. Exit status: 0 on success, 2 for a usage error, 1 for an input the packer refuses (it prints `error: ...`, naming the file and the feature). What is baked and what is refused: [pack guide](../guides/assets-and-packs.md#what-the-packer-does).

## shot.ts

```sh
node tools/shot.ts --page <path inside dist> [--out <png>] [--frames 300] [--mode opaque|origin|plain]
                   [--size 1920x1080] [--dpr 1] [--url-params "a=1&b=2"] [--timeout 60]
                   [--root dist] [--ranges media|all] [--headful]
```

Starts the server (port chosen by the system), starts Chrome, loads the page, waits for `__zorza.ready`, lets the page run the given number of frames, saves a screenshot of the largest canvas and prints one JSON object.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--page` | required | Path of an HTML file inside `--root`, for example `examples/viewer/index.html`. |
| `--out` | `.shots/<page>-<mode>.png` | Screenshot path. |
| `--frames` | `300` | Frames to run after the page is ready. |
| `--mode` | `opaque` | As for `serve.ts`. |
| `--size`, `--dpr` | `1920x1080`, `1` | Viewport size and device pixel ratio. |
| `--url-params` | none | Query string for the page, for example `"scene=materials&tier=high&shot=1"`. |
| `--timeout` | `60` | Seconds to wait for `__zorza.ready`. |
| `--root` | `dist` | Directory to serve, as for `serve.ts`. |
| `--ranges` | `media` | As for `serve.ts`: `media` or `all`. |
| `--headful` | off | Starts Chrome with a window instead of `--headless=new`. |

The page must expose `globalThis.__zorza = { ready, error, frame, stats }` (see [stats](stats.md#the-test-harness-record)); `stats.gpuErrors` and a `gpuErrors` array are read when present.

The JSON has these keys: `ok`, `error`, `page`, `mode`, `url`, `size`, `dpr`, `frames`, `chrome` (version and flags), `readyMs`, `devicePixelRatio`, `adapter` (`vendor`, `architecture`, `description`, `fallback`; `null` without WebGPU), `frameIntervalMs` (`count`, `p50`, `p95`, `p99`, `max`, `mean`), `stats` (the page's `__zorza.stats`), `pageFrames`, `heap` (before and after, and `growthBytes`: JS heap plus ArrayBuffer backing stores), `screenshot` (path, size and the clip in CSS pixels), `requests` (counts until ready and during the run, with files requested more than once), `gpuErrors` (`count`, `messages`), `console` (`errors`, `warnings`) and `exceptions`.

The exit status is 0 when `ok` is true and 1 otherwise. A run fails on any uncaught exception, any console error, any GPU validation error, a page that reports `__zorza.error`, a page whose `__zorza.frame` stops advancing for 5 seconds, or a timeout. `frameIntervalMs` shows dropped frames at the display's refresh rate; per-frame cost belongs in `stats`.

On Linux, plain headless Chrome has no real WebGPU adapter; see [GPU testing](../development/gpu-testing.md).

## bench.ts

```sh
node tools/bench.ts [--suite all|render|physics|quality] [--quick] [--scenes a,b] [--engines a,b]
                    [--res 1920x1080,2560x1664] [--reps N] [--out <name>] ...
```

The benchmark driver. It builds `src/`, `shaders/` and `bench/` into `bench/.out` (never `dist/`), bundles each competitor with the vendored esbuild, serves the result with cross-origin isolation, drives Chrome, and writes `bench/results/<date>.json` and `.md`. Run `sh bench/fetch-vendors.sh` once first. The flags, scenes, engines and output are documented in [bench/README.md](../../bench/README.md#running); the [benchmarks page](../development/benchmarks-and-quality.md) says what each suite measures. Frequently used flags:

| Flag | Meaning |
| --- | --- |
| `--suite` | `all` (default: rendering, then physics), `render`, `physics` or `quality`. The quality suite is not part of `all`. |
| `--quick` | One repetition at 1920x1080 with shorter windows. |
| `--scenes`, `--engines`, `--res`, `--reps` | Select scenes, engines, resolutions and repetitions. |
| `--out <name>` | Names the results. |
| `--skip-build` | Reuses `bench/.out`. |
| `--physics-engines a,b`, `--physics-scenes a,b`, `--physics-phases tune,node,heap,browser,profile,settle,seeds`, `--no-browser` | Physics suite: engines (`engine` is Zorza's module), scenes, phases (all but `seeds` by default) and Node only. `--seeds N`, `--seed-timing N` and `--physics-jobs N` size the `seeds` phase. |
| `--models a,b`, `--tolerance-from <run>`, `--previous <run>`, `--launch-when '<command>'` | Quality suite: a subset of models, the tolerance of an earlier run, the reference pictures that differ from an earlier run's, and a shell command that must exit 0 before each browser launch. |

The driver asks the empty page for its adapter before the first cell, records it as `machine.gpu`, and stops when it is a software one.

## bench-physics.ts

```sh
node tools/bench-physics.ts [--scene name] [--steps n] [--json] [--options '<WorldOptions json>']
```

Times the physics module's own step in Node, without the other engines. Each scene is built twice: once to warm the JIT up (240 steps), then fresh for the timed run. The steps from the first contact on are split into the **active** phase (some dynamic body awake) and the **settled** phase (every dynamic body asleep), and for each it prints the wall-clock and process CPU time per step (median and 95th percentile), the mean time per phase of the step (`World.setClock`: broad phase, narrow phase, solver, positions, events, islands, sleeping) and the work per step (`World.counters`: narrow-phase pair calls, constraints prepared, constraint visits in the velocity passes, passes). The work is deterministic, so it shows a change exactly when the times are noisy; CPU time is less sensitive than wall-clock time to other load on the machine.

| Scene | Content | Steps |
| --- | --- | --- |
| `pour` | 200 thin cylinders (radius 19.5 mm, height 3.3 mm, 11.5 g) poured in random orientations from 15–25 cm onto a 1 m slab with a 4 cm rim, ten every sixth step; restitution 0.2 | 1 200 |
| `bin` | 1 000 boxes (0.5 m) dropped as ten layers into an 8 m bin, about five layers deep once settled | 1 200 |
| `columns` | 200 of those cylinders dropped in ten columns onto the same slab | 600 |
| `pen` | 1 000 boxes (0.5 m, 10 kg) dropped as a 10×10×10 block into a walled pen (the layout of the benchmark's `pile1000`; floor and walls keep the default friction) | 600 |
| `resting` | 2 000 boxes, spheres, capsules and cylinders resting on the ground with sleeping off, so they stay active | 300 |
| `rays` | 100 ray casts per step among 1 000 falling bodies (the time includes the step) | 300 |

`--scene` runs one scene (default: all), `--steps` overrides the step count, `--options` passes `WorldOptions` as JSON (for example `'{"substeps":2}'`), `--json` prints one JSON object instead of the text report. Exit status 0. The pile tests and a multi-seed gate for the same scenes are described in [benchmarks and quality](../development/benchmarks-and-quality.md#the-physics-gate).

## check-architecture.ts

```sh
node tools/check-architecture.ts [--root <dir>] [--exceptions]
```

Reads the sources and fails, naming file, line and rule, where they break the module table ([ARCHITECTURE.md §3](../../ARCHITECTURE.md#3-module-map-and-ownership)), the ground rules of [§1](../../ARCHITECTURE.md#1-ground-rules) or the determinism rules of [§12](../../ARCHITECTURE.md#12-physics-srcphysics).

| Rule | Reports |
| --- | --- |
| `direction` | An import between modules that the table does not allow. |
| `type-only` | A runtime import where the table allows `import type` only. |
| `cycle` | A cycle of runtime imports between files, or in the table itself. |
| `node` | A `node:` import in `src/`, `shaders/` or `examples/`. |
| `package` | A bare specifier that is not a `node:` built-in, outside `bench/`. |
| `browser` | A browser-only global in `tools/`, or in a module `tools/` reaches. |
| `erasable` | TypeScript that type stripping cannot erase, or a decorator. |
| `extension` | A relative import that does not end in `.ts`, or names no file. |
| `determinism` | In the files listed as deterministic (`src/physics/`, `src/asset/pack-format.ts`): `Math` functions other than `sqrt` and those ECMA-262 specifies exactly, `**`, `Date`, `performance`, `crypto`. |

`--root` checks another tree. `--exceptions` also lists the imports the table accepts beyond or against §3, each with its reason. The last line reads `check-architecture: N files, N imports (N type-only), N recorded exceptions (--exceptions lists them), N violations`. Exit status 0 when there are no violations, 1 otherwise, 2 when `--root` is not a directory.

## typecheck.ts

```sh
node tools/typecheck.ts            # TSC=/path/to/tsc or tsc.js picks the compiler
```

Strict `--noEmit` check of the browser code (`src/`, `shaders/`, `examples/`) against `lib.dom`, which includes the WebGPU interfaces; the flag globals it lacks (`GPUBufferUsage` and the rest) are declared in `src/gpu/webgpu-constants.d.ts`. Browser code is also checked with `noUnusedLocals` and `noUnusedParameters`: a game that installs from a git tag type-checks the engine's sources with its own settings, and Vite's TypeScript template turns both on ([installing](../start/installing.md#typescript-for-the-sources)). `build-package.ts` emits the npm package's declarations with the same options. `tools/` and `test/` are checked as well when `@types/node` is found. The engine installs nothing: the tool uses a TypeScript compiler already on the machine (the newest it finds), prints a notice and exits 0 when it finds none, and `TSC` overrides the search. CI uses TypeScript 6.0.3; 7.0.2 passes too.

## build-package.ts

```sh
TSC=/path/to/tsc node tools/build-package.ts [--out <dir>]      # TSC may also name a tsc.js
```

Builds the package that npm receives, into `package/` (git-ignored; `--out` picks another directory, which must be new, empty or an earlier build). The entries are the repository's `exports`; every file they reach through relative imports (type-only ones too) and `/// <reference path>` is built, under `dist/` beside its source path (`src/index.ts` becomes `dist/src/index.js` and `dist/src/index.d.ts`):

- **JavaScript:** the types removed as by `build.ts`, and relative `.ts` specifiers rewritten to `.js`, which keeps every line and column of the source;
- **declarations:** `tsc --declaration --emitDeclarationOnly` with the browser options of `typecheck.ts`, the same specifier rewrite (the compiler keeps `.ts` in them), and the sources' `/// <reference path>` directives, which the compiler drops; `src/gpu/webgpu-constants.d.ts` is copied;
- **`package.json`:** `name`, `version`, `description`, `keywords`, `homepage`, `bugs`, `license`, `repository` and `type` from the repository's, `exports` with `{ "types", "default" }` per entry, `types`, `files: ["dist", "THIRD_PARTY_NOTICES.md"]` (npm adds `README.md` and `LICENSE` by itself, not the notices), `sideEffects: false`; no scripts, dependencies or `engines`;
- `README.md`, `LICENSE` and `THIRD_PARTY_NOTICES.md`.

It then checks that the files written are exactly those, that every relative specifier in them names a file of the package, and that no declaration has a multi-line string as its type (an exported WGSL text left untyped; ARCHITECTURE §6). It prints `build-package: zorzajs@<version>: N sources -> N files (N kB JavaScript, N kB declarations; TypeScript <version>) -> package (N ms)`. Exit status 1, with the reason, when `TSC` is not set or not TypeScript 6.0 or newer, a source does not strip, the compiler reports an error, or a check fails.

## check-package.ts

```sh
node tools/check-package.ts [--package <dir>] [--out <dir>] [--typescript 6.0.3,7.0.2] [--vite 8.4.0] [--keep]
```

Checks the package `build-package.ts` wrote (`--package`, default `package/`) the way a game meets it. It packs it with `npm pack` and installs the tarball into projects in a temporary directory, with TypeScript and Vite from npm, and prints one line per check:

| Check | Passes when |
| --- | --- |
| contents | The tarball holds `package.json`, `README.md`, `LICENSE`, `THIRD_PARTY_NOTICES.md` and `dist/` only, and all four of those files, every `exports` target is in it, and every `.js` has its `.d.ts`. Prints the file count and the packed and unpacked sizes. |
| Node | Plain Node imports all eight entries, `vec3.cross` gives the expected vector, a ball dropped on a box rests on it after 120 physics steps, and a model of a box and a sphere from `zorzajs/geometry` builds into the expected mesh. |
| TypeScript, per version | `tsc` reports no error for a file that imports every entry, with `"moduleResolution"` `"bundler"` and with `"nodenext"`, and for one that imports `core` and `physics` without `lib.dom`. The settings are `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noPropertyAccessFromIndexSignature`, `noUnusedLocals`, `noUnusedParameters`, `noImplicitOverride`, `noImplicitReturns`, `verbatimModuleSyntax`, `isolatedModules` and `"skipLibCheck": false`, without `allowImportingTsExtensions` or `erasableSyntaxOnly`. |
| Vite | `vite build` of a page that imports only `createEngine`, and of one that imports only `createOrbit`, `EngineError` and `vec3`, succeeds. Prints the size of each, minified and with gzip. |

`--out` packs into that directory and keeps the tarball there (the publish workflow uploads and publishes exactly that file). `--keep` leaves the temporary directory and prints its path. The last line is `check-package: passed (N checks)`, or `check-package: FAILED (N of N checks)` with exit status 1. Needs the network.

## chrome-gamescope.sh

```sh
CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0 \
CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist" \
node tools/shot.ts --page examples/viewer/index.html
```

Starts Chrome as a window inside a headless [gamescope](https://github.com/ValveSoftware/gamescope) session, so WebGPU runs on the real GPU and the canvas is composited, with nothing shown on the desktop. It passes `--ozone-platform=x11` and the arguments it receives to the browser. Needs `gamescope` installed.

| Variable | Default | Meaning |
| --- | --- | --- |
| `CHROME_BIN` | `google-chrome-stable` | The browser the wrapper starts. |
| `GAMESCOPE_SIZE` | `2560x1664` | Size of the session, `WxH`, at 60 Hz. |

## audio tools

`tools/audio/` prepares audio files for the [audio module](../guides/audio.md). They need `ffmpeg` and `ffprobe` on the path (or `FFMPEG` and `FFPROBE` set), read their inputs and write only where told to.

| Command | Flags | Output |
| --- | --- | --- |
| `node tools/audio/sprite.ts <dir \| files...> --out <path/base>` | `--formats webm,mp3`, `--rate 48000`, `--channels 2`, `--gap 0.25`, `--loop a,b`, `--bitrate <e.g. 128k>`, `--align 128`, `--verify` | `<base>.<format>` for each format and `<base>.json`, a sprite definition in Howler's format that `audio.defineSprite()` reads. Clips start on a sample-frame boundary and are separated by `--gap` seconds of silence. `--verify` decodes each output again and reports the offset error of every clip. |
| `node tools/audio/manifest.ts <dir> --out <manifest.json>` | `--prefix <string>`, `--languages <a,b>` (default `pl`) | `{ files, entries }`: the path list and `scanLibrary` output that `audio.defineLibrary()` expects. Folders and files starting with `_` or `.` are skipped. |
| `node tools/audio/envelope.ts <dir \| files...> --out <envelopes.json>` | `--rate 100`, `--root <dir>`, `--encoding u8\|f32` | Loudness envelopes of dialogue lines for mouth animation, computed with the function the runtime uses. |
| `node tools/audio/loudness.ts <dir \| files...>` | `--target=-16` (write it with `=`: a bare negative number reads as an option), `--json <report.json>`, `--root <dir>`, `--concurrency 6` | One line per file: integrated loudness (LUFS), range, true peak and the gain in dB that reaches the target, plus a median per folder. |

## brdf-fit.ts

```sh
node tools/brdf-fit.ts
```

Refits the constants of the analytic fit of the single-scattering directional albedo in `src/render/brdf.ts` against numerical integrals over the hemisphere, and prints them with their measured bounds. It takes about a minute. It is a maintenance tool for [ARCHITECTURE.md §7](../../ARCHITECTURE.md#7-rendering-srcrender); games do not run it.
