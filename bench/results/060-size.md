# Minimal-app download sizes (0.6.0)

How much each engine's minimal app downloads before it has drawn 30 frames, and its JS heap. Zorza.js is compared with three.js, Babylon.js and PlayCanvas on WebGPU and WebGL 2, under three bundlers.

## Results

Under Vite, the release gate, Zorza.js has the smallest start of the four engines on both backends, in brotli bytes, minified bytes and heap:

- **WebGL 2:** 104.3 KB brotli against three.js's 107.5 KB, 3.2 KB less.
- **WebGPU:** 122.5 KB against 176.8 KB, 54.3 KB less.

The other two bundlers also count, because a game's own bundler decides how the engine is split into chunks:

- **Rollup:** Zorza.js's WebGL 2 start is 106.9 KB against three.js's 107.1 KB. That is 0.2 KB under, too thin a margin to count on: a few hundred bytes of growth would reverse it.
- **esbuild:** Zorza.js's WebGL 2 start is 117.2 KB against 111.3 KB, **5.9 KB larger than three.js's**. The cause and the 0.7.0 target are below.
- On WebGPU, Zorza.js is the smallest under every bundler.

## Method

- **Commit:** dev 6504ca5.
- **Host:** Apple M5, macOS 27.0, Node 26.13.0, Chrome 158.0.8127.36, one run of `node tools/size.ts --frames 30 --bundler vite,rollup,esbuild`.
- **Bundlers**, pinned by `bench/fetch-vendors.sh`:
  - `vite`: Vite 8.4.0 with Rolldown 1.3.4, the same versions `tools/check-package.ts` pins for the package's start ceiling. A `vite build` with Vite's defaults.
  - `rollup`: Rollup 4.70.0 with @rollup/plugin-node-resolve 16.0.3, each chunk minified by esbuild 0.28.2. This is Vite 7's pipeline.
  - `esbuild`: esbuild 0.28.2 alone (ESM, code splitting, minified, tree-shaken).
- **Engines:** three.js 0.187.0, Babylon.js 9.38.0, PlayCanvas 2.24.3, and Zorza.js's own sources in the form the npm package ships them: error codes, and shader text without comments.
- **Apps:** one scene in each engine, written the way that engine's documentation recommends (`bench/size/apps`): a metallic ball over a matte floor, a shadowing sun, a sky and ground ambient light, tone mapping, a camera and resize. The backend is chosen explicitly. Screenshots are kept beside the run to check that the apps draw the same scene.
- **Start:** each app is opened in a fresh Chrome profile with the cache off, on each backend, and runs until it has drawn 30 frames. The start is every same-origin file the browser requested in that time, read from the browser's own requests: each file counted once and compressed on its own, as a server would send it (gzip -9, brotli 11). The page itself and the favicon are left out.
- **Heap:** the JS heap used after the 30 frames and a forced garbage collection (`HeapProfiler.collectGarbage`, then `Runtime.getHeapUsage`).

The release gate is the Vite row: on each backend, Zorza.js's start must be below the smallest alternative's in brotli bytes. CI holds the package's own start under `tools/start-ceiling.json`. For that check, `tools/check-package.ts` counts the start of a page that imports only `createEngine`.

## Tables

### Vite (the gate)

WebGPU:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| Zorza.js | 11 | 397.9 | 140.5 | 122.5 | 1.00 | 2.23 |
| three.js | 1 | 813.8 | 217.0 | 176.8 | 1.44 | 4.13 |
| PlayCanvas | 1 | 1050.0 | 268.6 | 206.3 | 1.68 | 4.15 |
| Babylon.js | 13 | 1865.0 | 442.2 | 353.6 | 2.89 | 7.20 |

WebGL 2:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| Zorza.js | 9 | 328.3 | 119.3 | 104.3 | 1.00 | 2.07 |
| three.js | 1 | 533.2 | 130.1 | 107.5 | 1.03 | 2.31 |
| PlayCanvas | 1 | 1036.5 | 262.1 | 200.7 | 1.92 | 3.91 |
| Babylon.js | 15 | 1588.9 | 378.7 | 303.8 | 2.91 | 6.11 |

### Rollup

WebGPU:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| Zorza.js | 10 | 401.5 | 143.2 | 125.0 | 1.00 | 2.31 |
| three.js | 1 | 808.5 | 218.2 | 177.4 | 1.42 | 4.14 |
| PlayCanvas | 1 | 1059.7 | 274.8 | 211.4 | 1.69 | 4.21 |
| Babylon.js | 13 | 1879.4 | 449.8 | 361.3 | 2.89 | 7.19 |

WebGL 2:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| Zorza.js | 9 | 332.2 | 122.3 | 106.9 | 1.00 | 2.17 |
| three.js | 1 | 523.7 | 129.3 | 107.1 | 1.00 | 2.24 |
| PlayCanvas | 1 | 1048.3 | 269.0 | 206.4 | 1.93 | 4.07 |
| Babylon.js | 15 | 1600.7 | 384.3 | 311.0 | 2.91 | 6.10 |

### esbuild

WebGPU:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| Zorza.js | 41 | 403.4 | 151.3 | 134.6 | 1.00 | 2.33 |
| three.js | 1 | 820.0 | 222.3 | 181.4 | 1.35 | 4.07 |
| PlayCanvas | 1 | 1057.9 | 274.5 | 211.1 | 1.57 | 4.19 |
| Babylon.js | 43 | 1877.6 | 457.2 | 384.8 | 2.86 | 7.22 |

WebGL 2:

| Engine | Files | Min kB | Gzip kB | Brotli kB | × smallest | Heap MB |
|---|---:|---:|---:|---:|---:|---:|
| three.js | 1 | 540.0 | 134.1 | 111.3 | 1.00 | 2.29 |
| Zorza.js | 41 | 334.8 | 131.2 | 117.2 | 1.05 | 2.19 |
| PlayCanvas | 1 | 1046.4 | 268.7 | 206.3 | 1.85 | 4.05 |
| Babylon.js | 28 | 1598.1 | 389.3 | 328.5 | 2.95 | 6.15 |

### Zorza.js against three.js

| Bundler | Backend | Zorza.js files | Brotli kB (Zorza.js − three.js) | Min kB | Heap MB |
|---|---|---:|---:|---:|---:|
| Vite | WebGPU | 11 | 122.5 − 176.8 = −54.3 | −415.9 | −1.90 |
| Vite | WebGL 2 | 9 | 104.3 − 107.5 = −3.2 | −205.0 | −0.24 |
| Rollup | WebGPU | 10 | 125.0 − 177.4 = −52.5 | −407.0 | −1.82 |
| Rollup | WebGL 2 | 9 | 106.9 − 107.1 = −0.2 | −191.5 | −0.07 |
| esbuild | WebGPU | 41 | 134.6 − 181.4 = −46.8 | −416.5 | −1.74 |
| esbuild | WebGL 2 | 41 | 117.2 − 111.3 = +5.9 | −205.1 | −0.10 |

## Rollup and esbuild

Under Rollup, Zorza.js's WebGL 2 start is 0.2 KB under three.js's (106.9 against 107.1 KB). Under esbuild it is 5.9 KB over (117.2 against 111.3 KB).

**Why.** 0.6.0 moved everything a scene does not ask for behind dynamic imports, so it downloads only what it uses: hooks, scene edits, lines, picking, camera views, particles, bloom, depth of field, morph targets and custom environments. Each such import is a split point, and splitting costs bytes, because every file is compressed on its own and repeats what brotli could otherwise share across files. The table counts that cost per bundler, and it depends on how many files the bundler makes:

| Bundler | Zorza.js WebGL 2 start | As one file | Per-file cost |
|---|---|---|---|
| Vite | 9 files, 104.3 KB | 99.3 KB | 5.0 KB |
| Rollup | 9 files, 106.9 KB | 102.4 KB | 4.5 KB |
| esbuild | 41 files, 117.2 KB | 103.7 KB | 13.5 KB |

Rollup and Rolldown account for what a page has already loaded when they place a module, so a start is a few files. esbuild makes a chunk for every distinct set of entry points that reaches a module. Each lazy module that imports start modules adds such a set, so the start breaks into 41 files. The same code as one file would be 103.7 KB under esbuild, 7.6 KB under three.js's start.

**0.7.0 target: each backend's start in at most 10 files under esbuild (41 now).**

- Route the lazy modules' imports of start modules through a few barrel modules (shared, WebGPU, WebGL 2), with their lists generated from the real start graph so they cannot drift.
- A measure-only build with such barrels at 5ccb397 cut the esbuild start from 37 files to 6 on WebGL 2 and saved 10.4 KB brotli. No module joined the start.
- At today's figures that would put the esbuild row about 4 KB under three.js's.
