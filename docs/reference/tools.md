# CLI tools reference

> [!NOTE]
> Scripts in `tools/` run directly on Node.js 24+. Run `npm ci` at the repository root before checking types, architecture or the npm package. `check-package.ts` fetches TypeScript and Vite into a temporary directory. The audio sprite, envelope, and loudness tools require `ffmpeg`.

| Tool | Purpose |
| --- | --- |
| [`cli.ts`](#clits-npx-zorzajs) | Published npm CLI (`npx zorzajs init`, `pack`, `inspect`, `analyze`, `fbx`, `audio`) |
| [`fbx.ts`](#fbxts) | Convert a static FBX model to GLB (experimental) |
| [`cli.ts bench`, `cli.ts perf`](#cli-bench-and-perf) | Paired A/B runs and performance budgets, in a checkout of the repository |
| [`build.ts`](#buildts) | Type-strip `src/`, `shaders/`, and `examples/` into `dist/` |
| [`serve.ts`](#servets) | Dev server simulating restrictive iframe sandboxes |
| [`pack.ts`](#packts) | Pack GLB files into `.bin` packs; inspect/verify packs. The packer itself is `src/pack/`, also the `zorzajs/pack` entry |
| [`shot.ts`](#shotts) | Run a page in Chrome via CDP, capture screenshot & JSON stats |
| [`gpu-pass.ts`](#gpu-passts) | Run the GPU page manifest locally or on a Chrome target |
| [`qualify-072.ts`](#qualify-072ts) | Collect resumable release qualification evidence |
| [`bench.ts`](#benchts) | Render, physics, and visual quality benchmark driver |
| [`size.ts`](#sizets) | What a minimal app downloads through frame 30 under esbuild, Rollup and Vite, against three.js, Babylon.js and PlayCanvas |
| [`bench-physics.ts`](#bench-physicsts) | Standalone Zorza physics phase micro-benchmark |
| [`replay-browsers.ts`](#replay-browsersts) | Compare physics replays across Node and browsers |
| [`check-architecture.ts`](#check-architecturets) | Enforce import map, erasable TS, zero runtime dependencies, and determinism |
| [`npm run typecheck`](#type-checking) | Strict type-checking of browser and Node code |
| [`build-package.ts`](#build-packagets) | Build the publishable npm package into `package/` |
| [`check-package.ts`](#check-packagets) | Pack and verify the npm tarball across supported TypeScript versions, Node, and Vite |
| [`start-live.ts`](#start-livets) | Write or check the list of modules live in each reference start, which the start barrels read |
| [`chrome-gamescope.sh`](#chrome-gamescopesh) | Headless gamescope Chrome wrapper for Linux WebGPU |
| [`audio/`](#audio-tools) | Audio sprites, library manifests, dialogue envelopes, loudness |
| [`brdf-fit.ts`](#brdf-fitts) | Refit GGX multiple-scattering polynomial constants (`src/render/material-layout.ts`) |

Screenshots and benchmarks share the DevTools client in `tools/cdp.ts` and the browser settings in `tools/chrome.ts`. Benchmark screenshots and load textures use the PNG codec in `tools/bench/png.ts`.

## `cli.ts` (`npx zorzajs`)

```sh
npx zorzajs init <name> [--template <template>] [--lang js|ts] [--yes]
npx zorzajs pack <a.glb...> --out <file.bin> [--stats]
npx zorzajs inspect <file.bin>
npx zorzajs analyze <file.glb|file.gltf|file.bin> [--json] [--max-bytes <n>]
npx zorzajs fbx <in.fbx> [--out <out.glb>] [--strict] [--textures <dir>] [--json]
npx zorzajs audio <sprite|manifest|envelope|loudness> ...
node tools/cli.ts bench --compare <rev> --scene <id> [options]
node tools/cli.ts perf --budget <file> [options]
node tools/cli.ts profile --scene <id> [--out <file>] [options]
node tools/cli.ts dashboard <file|folder...> [--out <file>]
```

Entry point for the `zorzajs` binary shipped in the npm package. See the [project generator](../guides/init.md) for templates and defaults. The other commands delegate to `pack.ts`, [`analyze.ts`](#analyzets), [`fbx.ts`](#fbxts) and `tools/audio/`.

## `fbx.ts`

> [!WARNING]
> Experimental. The options, the JSON report and what is converted may change in a later minor release.

`zorzajs fbx` converts a static FBX model to one binary glTF file. It prints what it converted and every loss.

```sh
npx zorzajs fbx crate.fbx                      # writes crate.glb beside crate.fbx
npx zorzajs fbx crate.fbx --out public/crate.glb --textures art/textures
node tools/fbx.ts crate.fbx --strict --json    # in a checkout
```

| Option | Effect |
| --- | --- |
| `--out <out.glb>` | The file to write. Without it, the input's path with the `.glb` extension. |
| `--force` | Overwrite an existing output file. The input is never overwritten. |
| `--strict` | Write nothing when the file holds skeletons, skins, animation, blend shapes, cameras or lights. |
| `--textures <dir>` | Read external textures from this folder and below. Without it, the folder of the FBX file. |
| `--json` | Print the report as JSON, schema `zorza-fbx-report`, version 1. |
| `--max-bytes <n>` | The largest input, unpacked arrays and textures, each in bytes. Default 268,435,456. |

The exit code is 0 after a conversion, 1 for a file that cannot be converted, and 2 for wrong usage.

### What is converted

| Converted | Not converted |
| --- | --- |
| Polygon meshes: positions, normals, the first UV set, the first colour set, a material per polygon | Skeletons, skins, blend shapes and animation |
| Hierarchy, pivots, geometric transforms, `Show` and `Visibility`, and, under `RotationActive`, rotation orders and pre- and post-rotations | Cameras and lights (their nodes stay) |
| Units and axis settings, as one root node `fbx-root` | Further UV and colour sets, tangents, smoothing groups, curves and NURBS |
| Lambert and Phong diffuse, emissive and opacity; shininess as roughness | Specular colour, ambient colour, reflection, layered textures |
| Diffuse, emissive and normal map textures in PNG or JPEG, embedded or external | Texture UV transforms, clamping, other image types |

Binary and ASCII FBX 7.4 to 7.7 are read. An older file is refused with the exporter setting to change.

When the file holds something of the first two rows on the right, the first line of the output starts with `STATIC MODEL ONLY`. Each authored property that differs from its default and is not read is listed by name.

A texture path inside the file is tried inside the texture folder, then its bare file name is tried there. A path or a link that leads outside the folder is not followed.

The scene may hold 2,000,000 vertices and 2,000,000 triangles. A mesh is held in the engine's 16-bit vertex layout, so a position is exact to the mesh's size divided by 65,535.

## CLI `profile`

`profile` records one run of a bench scene with the engine's own [trace](api/devtools.md#trace-file). It records and does not judge: use `bench` or `perf` for a verdict. Like them it needs a checkout of the repository.

```sh
node tools/cli.ts profile --scene static10k --out trace.json
node tools/cli.ts profile --scene static10k --compare main
```

It takes `--scene`, `--compare`, `--candidate`, `--backend`, `--res`, `--quality`, `--warmup`, `--frames`, `--uncapped` and `--allow-software`, which mean what they mean for `bench`. `--out` names the file, `trace.json` by default. With `--compare`, the baseline goes to `trace.base.json`.

The file is a trace of version 1. `meta.build` is the commit hash, with `+working-tree` for uncommitted code. A `profile` field adds `status`, `reasons`, `settings`, `revision`, `machine`, `load`, `startup` and `counts`, named as in the `bench` report.

The status is `complete` or `incomplete`. It is `incomplete` after a software adapter in a hardware run, dynamic resolution, GPU errors, missing frames, or GPU time on fewer than half of the frames. The exit status is 0, 4 for incomplete and 2 for a usage or set-up error.

A revision older than this command cannot be profiled. Compare it with `bench`.

## CLI `dashboard`

`dashboard` reads run artifacts and writes one HTML file that compares revisions. It needs a checkout of the repository. The page holds no script and fetches nothing.

```sh
node tools/cli.ts profile --scene static10k --compare main --out bench/.runs/trace.json
node tools/cli.ts dashboard bench/.runs --out dashboard.html
```

It reads `report.json` of `bench` and `perf` with the raw runs beside it, [trace files](api/devtools.md#trace-file) and [captures](api/devtools.md#frame-capture-and-replay). A folder is searched for `.json` files. `--out` is `dashboard.html` by default.

Revisions are compared only within one profile. A profile is the command, scene, backend, size, quality, frame counts, vsync, browser and adapter. The two values of a `--knob` report are separate profiles. Revisions are in commit time order. Each profile shows p50, p95 and p99 of the frame interval, CPU and GPU time, the startup times and the peak tracked GPU memory, and a table of every row.

A report gives the median of its runs. A trace gives nearest-rank percentiles of at least 30 frames. A value that was not measured is shown as missing and never as 0.

A row keeps the status of its artifact or a worse one. A failed, incomplete or unreadable run stays on the page. A row is marked noisy when p95 spreads by more than 20 % across its runs or across rows of its revision. A verdict judges the candidate, so a baseline row and a trace are `recorded`, not `pass`.

A row links its worst raw run or trace, with the outlier frames, and the captures of its scene and commit. Links are relative to the page, so keep the artifacts beside it.

A raw run that is missing or holds the wrong types is named in its row's reasons, and the row is then `incomplete`.

The exit status is 0, 1 when a file could not be read, and 2 for a usage error, a file named on its own that is not an artifact, or no run at all.

## CLI `bench` and `perf`

`bench` compares one change on a bench scene. `perf` checks a budget file. Both need a checkout of the repository, because the npm package does not carry the benchmark.

```sh
node tools/cli.ts bench --compare main --scene static10k
node tools/cli.ts bench --knob merge=1,0 --scene static10k --max-increase 0.03
node tools/cli.ts perf --budget performance.json --compare main
```

Set `CHROME` and `CHROME_FLAGS` as for the [benchmarks](../../bench/README.md#platform-setup). Scene ids are those of the [render suite](../../bench/render.md) that need no generated files, such as `static10k` or `static10k:merge=0`.

### Options

| Flag | Default | Meaning |
| --- | --- | --- |
| `--compare <rev>` | none | Baseline revision, saved as a commit hash |
| `--candidate <rev\|dir>` | working tree | The other side |
| `--knob <name>=<a>,<b>` | none | `bench` only: change one page parameter in place of a revision. `--help` lists the names. |
| `--backend`, `--res`, `--quality` | `webgpu`, `1920x1080`, `high` | `bench` only. A budget profile sets its own. |
| `--max-increase <ratio>` | none | `bench` only: judge the change against this allowance |
| `--budget <file>` | none | `perf` only |
| `--scene <id>` | none | Required by `bench`. `perf` checks only the profiles of this scene. |
| `--pairs <n>` | `5` | Paired runs. Fewer than 5 give `incomplete`. |
| `--warmup`, `--frames`, `--gpu-frames` | `180`, `300`, `150` | Frames before timing, in the CPU window and in the GPU window |
| `--uncapped` | off | No vsync and no frame rate limit |
| `--aa` | off | Measure only the A/A noise of the baseline |
| `--noise <report.json>` | none | Reuse the A/A noise of a report with the same inputs |
| `--allow-software` | off | Accept a software adapter. Its timings say nothing about hardware. |
| `--out <dir>` | `bench/.runs/<time>/<command>` | Reports and raw runs |

### How a comparison runs

Each run is a fresh browser. It warms up to the same frame, records a CPU and frame interval window, then a GPU timer window. The scene, camera and simulation clock follow the frame index, and dynamic resolution is off. Startup times are reported apart from the steady state.

A comparison first runs A/A pairs of the baseline to measure noise, then the A/B pairs. The order alternates between A, B and B, A. Revisions are exported to a temporary folder, which is removed after success, cancellation or an error.

Percentiles are nearest rank over the frames of one run. A side's figure is the median of its runs. CPU time is the engine's share of a frame, without the scene's own update.

### Verdicts

| Verdict | Exit | Meaning |
| --- | --- | --- |
| `pass` | 0 | Every required check held. Only this satisfies a CI check. |
| `fail` | 1 | A confirmed breach, or a confirmed slowdown |
| `inconclusive` | 3 | The change is within noise. Run again. |
| `incomplete` | 4 | A required timer is missing, a run failed, inputs do not match, a hardware run got a software adapter, or there are too few samples |

Exit status 2 is a usage or set-up error.

The noise of a metric is the largest paired difference of its A/A runs. A change is slower or faster when its median paired change exceeds that noise and the pairs agree. One pair in 5 to 9 may disagree.

With an allowance, the check fails when the median change exceeds both the allowance and the noise. It passes when the change stays within the allowance and the noise is small enough to show a breach. An absolute timing limit is inconclusive when the runs fall on both sides of it. A counter over its limit in any run fails.

Without an allowance, `bench` passes when one metric is faster and none is slower. An unchanged build is `inconclusive`.

### Budget file

A file holds one profile or an array of them. The [JSON schema](performance-budget.schema.json) lists every key.

```json
{
  "scene": "static10k",
  "backend": "webgpu",
  "resolution": [1920, 1080],
  "quality": "high",
  "limits": {
    "frameIntervalP95Ms": 16.67,
    "cpuP95Ms": 5,
    "gpuSpanP95Ms": 12,
    "peakTrackedGpuMiB": 512,
    "drawCallsMax": 1000,
    "lateCompiles": 0,
    "gpuErrors": 0
  },
  "relative": { "metric": "gpuSpanP95Ms", "maxIncrease": 0.03, "baseline": "v0.8.2" }
}
```

`limits` are checked on the candidate. `relative` is checked against `baseline`, which `--compare` overrides. Without either the check is `incomplete`.

`peakTrackedGpuMiB` and `drawCallsMax` are the engine's counters, read once after the windows of each run. They are not a per frame peak or device memory. WebGL 2 has no GPU timer here, so a `gpuSpanP95Ms` limit on it is `incomplete`.

### Reports

`report.json` (`"schema": "zorzajs-perf/1"`) and `report.md` hold the verdict, the reasons, the commit hashes, the machine, its load average, the noise, and per metric the threshold, baseline, candidate and paired deltas. Each run's raw samples are in `raw/`, and both reports name those files. Several profiles get one folder each and a summary.

## `build.ts`

```sh
node tools/build.ts [--watch] [--root <dir>] [--out <dir>]
```

Type-strips `.ts` files under `src/`, `shaders/`, and `examples/` into `dist/`, rewriting relative `.ts` specifiers to `.js` while preserving line and column numbers so you don't need source maps. Copies HTML, JSON, and images unchanged, and exits `1` on non-erasable syntax (`enum`, `namespace`, parameter properties, decorators).

- `--watch`: rebuild on file changes
- `--root <dir>`: repository root (default: repo)
- `--out <dir>`: output directory (default: `<root>/dist`)

## `serve.ts`

```sh
node tools/serve.ts [--port 4180] [--mode opaque|origin|plain] [--root dist]
                    [--ranges media|all] [--connects host,host] [--quiet]
```

| Flag | Default | Meaning |
| --- | --- | --- |
| `--port` | `4180` | HTTP port |
| `--mode` | `opaque` | `opaque`: sandboxed opaque-origin iframe + strict CSP + `no-store`; `origin`: dedicated `*.frames.localhost` origin + launch cookie; `plain`: raw `dist/` |
| `--root` | `dist` | Directory to serve |
| `--ranges` | `media` | Honor `Range` only for `audio/*` and `video/*` (`all` lifts the restriction) |
| `--connects` | none | Extra CSP-allowed hosts (CSV) |
| `--quiet` | off | Suppress per-request logs |

URLs: `http://localhost:4180/examples/viewer/index.html` (`plain`) or `http://localhost:4180/?page=examples/viewer/index.html` (`opaque`/`origin`). `GET /_serve/stats` returns request counts as JSON (`?reset=1` clears).

## `pack.ts`

Both `node tools/pack.ts` and the installed `npx zorzajs pack` command print full messages. The installed command runs from `dist/dev/tools/cli.js`. For a script that imports [`zorzajs/pack`](api/packer.md#errors), use `node --conditions=development pack-level.mjs` to print the same text. With the default condition the script gets codes, values and links to the [error table](errors.md).

```sh
node tools/pack.ts <a.glb> [--node <name>|#<index> ...] [--attribute <name> ...] [--impostor <grid>x<tile>[:hemisphere]] [--texture-variant <image>=<file.ktx2> ...] [b.glb...] --out <file.bin>
    [--stats] [--order priority|input] [--no-node-animation] [--compress bc] [--no-image-fallback] [--budget-bytes <n>] [--budget-steps <n>]
node tools/pack.ts --out-dir <dir> --group <name> <a.glb...> [--group <name> <b.glb...>] [--stats] ...
node tools/pack.ts --inspect <file.bin>
```

- `--out <file.bin>`: single output pack.
- `--out-dir <dir> --group <name> <glb...>`: one standalone pack `<dir>/<name>.bin` per group.
- `--stats`: print model and mesh sizes, instancing expansion, node animation skeletons, UV errors, and morph stats.
- `--order priority|input`: section ordering (`priority` is the default: geometry and skeletons first, then small images and clips, then large images).
- `--no-node-animation`: bake node-animated models at rest pose as static geometry.
- `--node <name>` or `--node '#<index>'`: select a node in the `.glb` before it, by unique name or glTF node index. The node becomes a joint that the game can pose and query per placement (`TocModel.nodes`). Repeat the flag to select more nodes. The order of the flags sets the model-local ids.
- `--no-toc-compression`: keep the table of contents as plain JSON, for readers before 0.9.0.
- `--attribute <name>`: keep the application vertex attribute `_<name>` of the `.glb` before it as the mesh attribute `<name>` (`TocMesh.attributes`), which shader hooks and materials read by name. Its values are stored beside their vertices, as `float32`, or from 0.9.0 in the format given as `<name>:unorm8x4`, `:float16x2` or `:float16x4` (two or more normalized unsigned bytes a vertex in the file are `unorm8x4` without it), through welding and seam splits. Parts with and without it become separate meshes, named with `@<name>`. Repeat the flag to keep more attributes; the order of the flags sets each mesh's order. A name no primitive has fails, and unselected application attributes are skipped with a warning.
- `--impostor <grid>x<tile>[:hemisphere]`: bake the `.glb` before it as an impostor for its distant level (`TocModel.impostor`, [pack format](pack-format.md#impostors)). For example, `--impostor 8x64` draws it from 8 × 8 directions over the sphere into tiles of 64 texels, and `:hemisphere` uses directions above its horizon only, as for trees and buildings. Static and rigidly animated geometry is baked at rest, skinned geometry is left out with a warning, and only PNG base color textures are read.
- `--compress bc|astc|etc2`: store [texture variants](pack-format.md#texture-variants) of that family beside each PNG texture, with their mip chains. `bc`: BC7 sRGB for color, BC7 for linear data, BC5 for normal maps. `astc`: ASTC sRGB for color, linear for data and normal maps (X and Y alone), in the footprint of `--astc-block`. `etc2`: ETC2 RGB8 sRGB or linear for an image whose every texel is opaque, RGBA8 otherwise, EAC RG11 for normal maps. Repeat the flag for more families in one pack, which every device downloads whole: deliver [one family per pack](pack-format.md#one-family-per-pack). An image that cannot get one (a JPEG, sides that are not multiples of 4) keeps its image and is named in a warning.
- `--astc-block <w>x<h>`: the footprint of `--compress astc`, one of ASTC's 14 from `4x4` (the default, 8 bits per texel) to `12x12` (0.89). An image whose sides are not whole blocks of it takes `4x4` when they are multiples of 4, with a warning that says so: of the footprints, only `4x4` and `8x8` divide power-of-two sides, so `6x6`, `10x10` and the others apply to images whose sides are multiples of them.
- `--threads <n>`: encode the variants on `n` threads (default: the machine's, `os.availableParallelism()`), in worker threads that cut each mip level into bands of block rows. The pack's bytes are the same for any `n`. A worker that stops ends the command within a quarter of a second, one that does not start within 10 s or holds a band for 60 s without an answer ends it then, with an error naming the image, the level and the block rows.
- `--texture-variant <image>=<file.ktx2>`: after a `.glb`, supply a pre-encoded KTX2 variant for one image (by glTF image name, `image<index>`, or `#<index>`). Stored as given in place of `--compress`.
  - **Supported formats** (whole or Zstandard/zlib supercompressed; level 0 in whole blocks): BC7 (`VK_FORMAT_BC7_*_BLOCK`), BC5 (`BC5_UNORM_BLOCK`), ETC2 RGB8/RGBA8, EAC RG11, and all 14 ASTC LDR footprints (`4x4` to `12x12`). Each image accepts one variant per use (`sRGB` color, linear data, or normal map) per family.
  - **ASTC validation:** Every ASTC block is checked; HDR or illegal encodings fail naming the level and block. For normal maps (where shaders read X from R and Y from G), an ASTC variant is accepted only when its source is a same-size PNG whose decoded level 0 stays within 26/255 average error and 128/255 worst error in R and G; otherwise it is refused (use BC5, EAC RG11, or the source image).
  - **Multiple families:** Repeat the flag for more images or formats. `--stats` and `--inspect` warn when a pack mixes multiple families; prefer [one family per pack](pack-format.md#one-family-per-pack).
- `--volume <name>:<width>x<height>x<depth>[:raw|deflate-raw]=<file>` attaches a named density grid to the preceding `.glb`. Density volumes are not qualified in 0.7.0 ([Volumetric media](api/volumes-and-atmosphere.md#volumetric-media)). Use raw R8 bytes or a `.png` of opaque grayscale tiles, ordered left to right and then down. Raw bytes use x-fastest order, then y, then z. The codec defaults to the packer's size-based choice.
- `--no-image-fallback`: leave out the image of a texture that has a variant for every way its materials sample it, in every family the pack holds. The pack is smaller, but a device without those families cannot load it. Needs `--compress` or `--texture-variant`.
- `--budget-bytes <n>`, `--budget-steps <n>`: what packing each input may cost, in bytes of arrays and steps of loops, in place of the defaults, which grow with the input's size (1,024 a byte, from 256 MiB to 2 GiB and from 2^23 to 2^30 steps). A file past either is refused and named, with what asked for how much ([budget](api/packer.md#budget)).
- `--inspect <file.bin>`: print header, TOC, and models, verifying every section length and CRC-32.

Textures stored as KTX2 files of Basis Universal data (`KHR_texture_basisu`: BasisLZ/ETC1S, or UASTC whole or supercompressed with Zstandard or zlib) are decoded by the packer's own decoders. Level 0 is stored as a PNG the packer writes, which then gets mip levels and `--compress` variants like any PNG texture. When the texture also names a PNG, JPEG, WebP or AVIF source, the packer stores that image as it is and does not read the KTX2 file: the fallback carries the pixels without a second lossy step. One-channel textures decode to red and two-channel textures to red and green, as a normal map's X and Y, which the engine's shaders read. A cube map, texture array, 3D texture, animation, or file larger than 8192 × 8192 texels (16384 on a side) is refused, naming the GLB and the image, and so is an image that would take one GLB's decoded KTX2 images past 1 GiB of RGBA8 pixels together.

Exit codes: `0` success, `1` refused input (prints the file and feature), `2` usage error. Warns on packs over 16 MiB.

`pack.ts` runs the packer of `src/pack/` with Node's zlib (`tools/pack/node-codecs.ts`): its sections are compressed at zlib level 9 and memory level 9, impostor atlases at 6 and 8, and the same inputs give the same bytes. The same packer is the experimental [`zorzajs/pack`](api/packer.md) entry, which runs in a browser, a worker or Node with its own inflate and deflate: a pack it makes has the same content as the CLI's, and other bytes where compression differs ([Packing in the browser](../guides/packing-in-the-browser.md)). Zstandard-supercompressed KTX2 levels are read with Node's Zstandard where the release has it, and with the packer's own decompressor otherwise.

## `analyze.ts`

`npx zorzajs analyze <file>` says what an asset holds, where its bytes go and what looks wasteful. In a checkout it is `node tools/analyze.ts <file>`. The file can be a GLB, a glTF JSON document with its side files, or a `.bin` pack, and its content decides which. `inspect` is the other command: it verifies a pack and lists its sections.

```sh
npx zorzajs analyze scene.glb
npx zorzajs analyze scene.glb --json > scene.analysis.json
```

The report lists meshes, materials, material variants, textures and animations, largest first. Byte counts come from the file. GPU and decoded texture sizes are estimates, one per compression family, and the command says nothing about frame time.

Each finding names what it affects, the evidence and a way to check it.

| `id` | What it found |
| --- | --- |
| `duplicate-image`, `duplicate-mesh` | The same bytes or geometry twice, by content hash |
| `duplicate-material` | Materials that differ only in name |
| `instancing-candidate` | One geometry under 3 or more nodes |
| `instancing-expanded` | `EXT_mesh_gpu_instancing`, with the bytes before and after the packer expands it |
| `oversized-texture` | A texture with over 8192 texels per metre on its least dense surface |
| `missing-mips`, `npot-compressed` | A KTX2 image or pack variant with a short mip chain or a size that is not a power of two |
| `unused-data` | Meshes, materials, images, accessors, buffer views or pack sections nothing refers to |
| `unsupported-extension`, `unsupported-image` | What the packer ignores or refuses |

The texel density check assumes glTF units are metres. It leaves out skinned meshes and Draco primitives. Analyse the GLB for instancing: a pack has its placements baked, unless it was packed with `--shared-geometry` or `statics`. Then the copies are counted, and the largest one sets the texel density.

`--json` prints schema `zorza-asset-analysis`, version 1: the `AssetAnalysis` record of [`analyzeAsset`](api/analyzer.md). `--max-bytes` sets the largest input, side files included; the default is 512 MiB. A glTF document can name files in its own folder and below only.

Exit codes: `0` the file was analysed, `1` it cannot be read, `2` usage error. A file with findings still exits with `0`.

## `shot.ts`

```sh
node tools/shot.ts --page <path-in-dist> [--out <png>] [--frames 300] [--mode opaque|origin|plain]
                   [--size 1920x1080] [--dpr 1] [--url-params "a=1&b=2"] [--timeout 60]
                   [--root dist] [--ranges media|all] [--headful]
                   [--device android[:<serial>] | --cdp <endpoint>]
```

Serves `--root`, launches Chrome via CDP, waits for `globalThis.__zorza.ready`, runs `--frames`, saves a screenshot of the largest canvas (default `.shots/<page>-<mode>.png`), and prints one JSON object (`ok`, `error`, `adapter`, `frameIntervalMs`, `stats`, `heap.growthBytes`, `requests`, `gpuErrors`, `console`, `exceptions`, `screenshot`).

Exits `0` if `ok === true`, else `1` (failing on exceptions, console errors, GPU errors, `__zorza.error`, stalled frames for 5 s, or timeout). Set `SHOT_DEBUG=1` for stderr diagnostics.

With `--device android`, the page runs in Chrome on a phone over USB. Use `android:<serial>` to choose among several phones. The runner finds `adb` on `PATH` or under `ANDROID_HOME`, keeps the phone awake while plugged in, starts Chrome when needed, and sets up the DevTools forward and page-server reverse.

With `--cdp <endpoint>` (`9222`, `host:9222`, or the browser's `ws://` or `wss://` address), the runner attaches to a Chrome already listening for DevTools. It opens and closes its own tabs, keeps the browser viewport unless you give `--size` or `--dpr`, and refuses `--headful`, `--opaque-fallback` and `--timing-health`.

A remote report adds `target`, `chrome.endpoint`, `viewport` and `device` when available. Device facts include the GPU vendor and renderer, supported compression families, WebGL 2 float readback, engine limits and display. An Android report adds the model, system version, battery and thermal readings. The runner restores its forwards, reverses and screen settings on exit. Rollback failures appear in `cleanupFailed`.

### Android and DevTools targets

Connect an Android phone over USB, turn on USB debugging, and approve this computer on the phone. Check that `adb devices -l` lists the serial as `device`. Unlock the phone and leave Chrome available. The runner refuses an existing reverse mapping instead of replacing it. Failed cases retain the JSON error and any device facts collected before it.

For a Chrome already running on this computer, launch it with a separate user data directory and a loopback debugging port, then pass that port to `--cdp`. The browser must be able to reach the page server at its own `localhost`. Android gets that route through adb automatically. This runner covers Chrome and Android. A physical phone and Safari on iOS require separate hardware verification.

## `gpu-pass.ts`

```sh
node tools/build.ts
node tools/gpu-pass.ts --only compressed-check --device android --case-timeout 120
node tools/gpu-pass.ts --only compressed-check --cdp 9222 --dry-run
```

`--only compressed-check` selects the BC, ASTC, ETC2 and fallback cases on both backends. `--case-timeout` replaces each selected case's default timeout in seconds. Remote targets use the regular Chrome pass. Each case keeps the screenshot and device report emitted by `shot.ts`. A dry run prints the plan without opening a browser or contacting adb.

## `qualify-072.ts`

```sh
node tools/qualify-072.ts --dry-run
sh bench/qualify-072.sh --out .shots/qualify-072
sh bench/qualify-072.sh --out .shots/qualify-072 --resume
```

The runner records GPU results, reference model quality, and the Node suite. Resume checks the commit, Chrome version, and group plan in `steps.json` before using completed groups. See the [0.7.2 qualification guide](../../bench/qualification-072.md) for the shared lock, the separate cross-engine timing report and the treatment of archived logs.

## `bench.ts`

```sh
npm run bench -- <render|physics|quality|render2d|physics2d|all> [options]
node tools/bench.ts [--suite all|render|physics|quality] [--quick] [--scenes a,b] [--engines a,b]
                    [--res 1920x1080,2560x1664] [--reps N] [--out <name>] ...
```

Full flag tables and methodology: [bench/README.md](../../bench/README.md), [bench/render.md](../../bench/render.md), [bench/physics/README.md](../../bench/physics/README.md), [bench/quality/README.md](../../bench/quality/README.md), [bench/render2d/README.md](../../bench/render2d/README.md), and [bench/physics2d/README.md](../../bench/physics2d/README.md).

## `size.ts`

```sh
node tools/size.ts [--frames 30] [--only zorza,zorza-2d,three-webgpu,...] [--bundler esbuild,rollup,vite] [--package <dir>] [--build-only]
```

Builds the minimal apps of `bench/size/apps/` (the 3D scene for every engine, and for Zorza.js a 2D app and the scene with volume fog and one material edit) with each bundler and counts the files and bytes Chrome fetches until frame 30. `--package <dir>` builds Zorza.js's apps against a package from `build-package.ts`, the files users install, in place of the sources. Needs `bench/.vendor` (`sh bench/fetch-vendors.sh`).

## `bench-physics.ts`

```sh
node tools/bench-physics.ts [--scene name] [--steps n] [--json] [--options '<WorldOptions JSON>']
```

Runs Zorza's physics module standalone in Node (240-step JIT warmup copy, then timed run) across 6 scenes (`pour`, `bin`, `columns`, `pen`, `resting`, `rays`), reporting active vs. settled wall/CPU medians, per-phase timings (`World.setClock`), and deterministic `World.counters`.

## `replay-browsers.ts`

```sh
node tools/replay-browsers.ts --browsers chrome,firefox --json replay.json
node tools/replay-browsers.ts --browsers safari --scenes joint-,snapshot
```

The runner checks Node against [the recorded hashes](../../test/physics/replay-hashes.json), then checks the selected browsers against Node. It compares all 17 scenes by default. A scene name or prefix selects a subset. Each comma-separated prefix must match a scene, including on a partial write. Use `--browsers ''` for the Node check alone. The first mismatch triggers a second run at every step to locate the first difference. A mismatch, a missing browser or a timeout fails the command. Set `--timeout` in seconds per browser (default 110).

Chrome runs headless with GPU acceleration disabled. Set `CHROME` to override the executable. Firefox needs GeckoDriver on the path or in `GECKODRIVER`. Set `FIREFOX` to select the binary. Safari needs Remote Automation enabled and a configured `safaridriver`.

After an intentional change to solver results, use `node tools/replay-browsers.ts --write --scenes joint-ragdoll` to update the selected record. Check the diff and run the comparison again. A write runs only Node.

## `check-architecture.ts`

```sh
node tools/check-architecture.ts [--root <dir>] [--exceptions]
```

Checks 9 rules: `direction`, `type-only`, `cycle`, `node` (no `node:` in browser code), `package` (zero runtime dependencies in browser code, declared dev dependencies in tools and tests), `browser` (no browser globals reachable from `tools/`), `erasable`, `extension` (relative imports end in `.ts`), and `determinism` (strict arithmetic in `src/physics/`, `src/physics2d/` and the pack format modules in `src/asset/`). Exit codes: `0` pass, `1` violation, `2` bad `--root`.

## Type-checking

```sh
npm run typecheck
```

The pinned compiler checks `src/`, `shaders/` and `examples/` with the browser configuration. The Node configuration checks tools, tests, and the 2D benchmark runners with `@types/node`. Either failure makes the command exit nonzero.

## `build-package.ts`

```sh
node tools/build-package.ts [--out <dir>] [--no-barrels]
```

Builds the publishable npm package into `package/` (or `--out`): type-stripped `.js` in production form (error codes, shader text without comments), `tsc` `.d.ts` declarations with `.ts` to `.js` rewrites, `webgpu-constants.d.ts`, `package.json`, `README.md`, and `LICENSE`. A development copy of the library modules and the CLI goes to `dist/dev/` as `build.ts` writes them, with messages as written, and every entry names it under the `development` export condition, between `types` and `default`. Verifies every export target, fails if any declaration embeds a multiline WGSL string, and fails if an import crosses between the development copy and the other files. Requires TypeScript 6.0+.

In the production files, a lazy module's imports of modules already loaded when it loads go through a generated barrel in `dist/barrels/`, so esbuild puts a start in fewer files. `tools/start-live.json` decides which modules a barrel may list. `--no-barrels` builds without them.

## `check-package.ts`

```sh
node tools/check-package.ts [--package <dir> | --from-npm <tag-or-version>] [--out <dir>] [--typescript 6.0.3,7.0.2] [--vite 8.4.0] [--keep]
```

Packs `--package` (`package/`) with `npm pack` and installs the tarball into a temporary directory. It verifies the tarball contents, imports all package entries in Node, packs a GLB with the installed `zorzajs/pack` and no codecs (its sections compressed by the packer's own deflate, read back by `zorzajs/asset`, and a refusal with its code and values by default and its full text in development), and runs the installed pack and audio commands. A Vite build of a page that imports only `zorzajs/pack` must import no Node module: Vite's warnings and the bundle are scanned, and the same scan must find `node:zlib` in a control page that imports it. It also checks Vite production bundling and strict `tsc --noEmit` under `bundler` and `nodenext`, including `core`, `physics` and `physics2d` without `lib.dom`. For the development copy it checks that every entry has the `development` condition, that no import crosses between the two copies, and that one known error reports its code under plain Node and a default Vite build, and its full text under `node --conditions=development` and a Vite build with that condition. `--out` keeps the verified tarball and `--keep` preserves the temp directory.

It imports each public entry alone in a fresh Node process. It bundles the reference starts of `start-live.ts` with esbuild against the installed package, holds their file counts under `tools/esbuild-start-ceiling.json`, and runs each start's files in Node in the order the page loads them.

## `start-live.ts`

```sh
node tools/start-live.ts [--check] [--esbuild <esbuild's lib/main.js>]
```

Builds the package without barrels, bundles the four reference starts with esbuild 0.28.2 and writes `tools/start-live.json`: the modules each start loads and those with code in it. `--check` writes nothing, names each module that differs from the committed list and exits 1. A stage need not commit a new list; whoever merges into `dev` writes it. Needs esbuild from `bench/.vendor` or `--esbuild`.

## `chrome-gamescope.sh`

Headless Linux gamescope wrapper for `tools/shot.ts` and `tools/bench.ts`. Passes `--ozone-platform=x11` to Chrome.

- `CHROME_BIN`: Chrome binary (default `google-chrome-stable`)
- `GAMESCOPE_SIZE`: session dimensions at 60 Hz (default `2560x1664`)

## Audio tools

Run `npx zorzajs audio --help` from a project with `zorzajs` installed. Sprite, envelope, and loudness require `ffmpeg` on `PATH`. Set `FFMPEG` to use a specific executable. The manifest reads filenames and runs without FFmpeg.

In a source checkout, the same commands run as `node tools/audio/<command>.ts`.

| Command | Flags | Output |
| --- | --- | --- |
| `npx zorzajs audio sprite <inputs...> --out <base>` | `--formats webm,mp3`, `--rate 48000`, `--channels 2`, `--gap 0.25`, `--loop a,b`, `--bitrate 128k`, `--align 128`, `--verify` | `<base>.<fmt>` + Howler-compatible `<base>.json` for `audio.defineSprite()` |
| `npx zorzajs audio manifest <dir> --out <manifest.json>` | `--prefix audio/`, `--languages pl` | `{ files, entries }` for `audio.defineLibrary()` (skips `_` and `.` prefixes) |
| `npx zorzajs audio envelope <inputs...> --out <envelopes.json>` | `--rate 100`, `--root <dir>`, `--encoding u8\|f32` | Precomputed dialogue loudness envelopes for `audio.dialogue.mouth()` |
| `npx zorzajs audio loudness <inputs...>` | `--target=-16` *(use `=`)*, `--json <report.json>`, `--root <dir>`, `--concurrency 6` | EBU R128 integrated loudness (LUFS), range, true peak, and gain offset per file/folder |

## `brdf-fit.ts`

```sh
node tools/brdf-fit.ts
```

Maintenance tool (~1 min): refits the analytic GGX directional-albedo polynomial constants for `src/render/material-layout.ts` against numerical hemisphere integrals.
