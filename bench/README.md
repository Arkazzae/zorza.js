# Benchmarks and quality suites

Run `npm run bench` to list the suites. Run `npm run bench -- <suite> [options]` to start one. Published measurements for each workload are in the [results index](results/README.md).

| Suite | What it measures | Guide |
| --- | --- | --- |
| `render` | 3D frame CPU and GPU time, frame rate, heap, GPU memory and cold load against three.js, Babylon.js and PlayCanvas | [Scenes and timing](render.md) |
| `physics` | Step time, settling, overlap and determinism across 11 scenes against Rapier, Havok, Jolt and cannon-es | [3D physics](physics/README.md) |
| `quality` | Pixel agreement with three.js and Babylon.js across 51 glTF and lighting cases | [Visual comparisons](quality/README.md) |
| `render2d` | Zorza WebGPU and WebGL 2 against Canvas2D and PixiJS, including pixel agreement, CPU paint time, frame intervals and uploads | [2D renderer](render2d/README.md) |
| `physics2d` | Matched-quality rigid-body workloads against Rapier in Node and Chrome | [2D physics](physics2d/README.md) |

The [measuring tracks](../docs/development/measurement-tracks.md) (`node bench/tracks/run.ts`) replay seeded scenes on fixed camera paths, with captures and frame cost, outside `npm run bench`.

## Quick start

Use Node.js 24+. For hardware Chrome on Linux, first follow [platform setup](#platform-setup) and use the [2D renderer flags](render2d/README.md) for Canvas2D comparisons. Fetch the pinned engines for the 3D suites, physics2d and PixiJS comparisons. The quality suite also needs the Khronos sample models. The 0.7.0 volume workloads have a standalone runner for matched-error GPU comparisons and cold pack loading. [Volume benchmark commands](volume/README.md)

```sh
sh bench/fetch-vendors.sh
sh bench/fetch-models.sh       # quality only

npm run bench -- render --quick --scenes static10k --engines zorza,three-webgpu
npm run bench -- physics --no-browser --physics-engines engine --physics-phases node --physics-scenes boxstack10
npm run bench -- quality --models UnlitTest,BoxAnimated --tolerance-from g6-khronos-full
npm run bench -- render2d --cases surface448 --reps 1
npm run bench -- physics2d --no-browser --scene pile --reps 1
```

`npm run bench -- all` runs the full 3D render and physics timing suites (roughly four hours). The direct `node tools/bench.ts` commands in the suite guides also work.

## Paired A/B runs and budgets

The suites above compare engines. To test one change of Zorza.js, or to guard a budget, use the paired runner on the same bench page.

```sh
node tools/cli.ts bench --compare main --scene static10k
node tools/cli.ts perf --budget performance.json
```

It alternates A/B and B/A over at least five pairs, measures A/A noise, keeps every raw run and returns `pass`, `fail`, `inconclusive` or `incomplete`. [Options, verdicts and the budget schema](../docs/reference/tools.md#cli-bench-and-perf)

Under vsync the GPU may lower its clock, which widens the GPU noise. Read the noise table before you trust a small difference.

## Reading outputs

Use `--name trial` to group measurements under `bench/.runs/trial/`. Each suite has its own directory. The default name is a UTC timestamp. Reusing a name for the same suite writes to the same files, which lets physics phases share a scan.

| Inside a suite directory | Contents |
| --- | --- |
| `report.json` | Machine-readable summary. The 2D runners also print this JSON to stdout. |
| `report.md` | Render, physics or quality summary |
| `raw/` | Per-launch render records, physics phase data or per-tile quality data |
| `shots/` | Render captures or quality images and differences |
| `gate-margins.json` | Render A/A calibration margins for a later gate |

Render look comparisons use a sibling `look-parity/` directory, with a report per candidate when several engines share the captures. The 2D runners accept `--out <file.json>` for an explicit destination. The 3D driver accepts `--out` as an alias for `--name`.

Local runs are git-ignored. Named inputs for merge, gate reruns, quality baselines and physics phases look in the local run first, then in the original `bench/results/` layout. Earlier screenshots remain at the paths recorded in their reports.

The next build regenerates `bench/.out/`, and suites regenerate their assets in `bench/.data/` as needed. To publish a measurement, place the selected report and supporting records in `bench/results/`, check its relative links and add it to the [index](results/README.md). Use `git add -f` for selected files covered by the archive's ignore rules.

In the 3D render summary a time ratio is competitor time divided by Zorza time. A frame-rate ratio is Zorza fps divided by competitor fps. In both columns a value above 1× favours Zorza. Check the spread and background-load flags before interpreting small differences.

## Platform setup

You need Node.js 24+ and Google Chrome (override the path with `CHROME=/path/to/chrome`).

On macOS, headless Chrome uses the hardware Metal adapter directly. On Linux, headless Chrome only offers software WebGPU, so run it through the headless gamescope wrapper described in [GPU testing](../docs/development/gpu-testing.md), or `tools/chrome-xvfb.sh` where gamescope isn't packaged:

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
```

Before running any cells, `tools/bench.ts` probes the GPU adapter and records `machine.gpu`. The render suite aborts if it gets a software adapter; the quality suite warns and keeps going.

> [!WARNING]
> A WebGL row (`three-webgl`, `babylon-webgl`, `playcanvas-webgl`, `zorza-webgl2`) launches with `CHROME_FLAGS` as given as long as they make a WebGL 2 context. Before its first WebGL launch, `tools/bench.ts` starts one browser with those flags and prints the renderer it gets; only when that browser makes no WebGL 2 context does it swap `--use-angle=vulkan` for `--use-angle=gl` for the WebGL rows (`tools/bench/webgl-angle.ts`, also used by `tools/size.ts`). Measured on h3 (Chrome 158.0.8127.107, Radeon AI PRO R9700, RADV, 2026-12-17): `--use-angle=vulkan` makes a WebGL 2 context on the Radeon both in a window under Xvfb and with `--headless=new`; `--use-angle=gl` gives Mesa's llvmpipe under Xvfb and no context at all headless. The older note that Vulkan ANGLE makes no WebGL context comes from an NVIDIA RTX 4070 SUPER under gamescope (Chrome 148 and 158); h3 has neither, so it could not be checked there, and the fallback covers that set-up. A timed row still refuses a software renderer (llvmpipe, softpipe, SwiftShader), whichever flags it took.

## Common 3D CLI flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--suite` | `all` | `all` (render then physics), `render`, `physics`, or `quality` |
| `--quick` | off | 1 rep, `1920x1080`, shorter timing windows |
| `--scenes a,b` | 6 default scenes | Filter render scenes (`particles100k` only runs when named); accepts `:param=val` |
| `--engines a,b` | all 9 rows | Filter engines; accepts `:param=val` (such as `babylon-webgpu:snapshot=fast`) |
| `--res WxH,...` | `1920x1080,2560x1664` | Backing-store resolutions at DPR 1 (`1280x960` for quality) |
| `--reps N`, `--load-reps N` | 3 frame reps, 9 cold launches | Repetitions per cell. An ordinary quick run uses 1 of each. |
| `--no-load`, `--no-heap` | off | Skip `load` or the 900-frame heap trace |
| `--census` | off outside gated capped launches | Collect WebGPU memory, pass, draw, bundle and upload counts on a separate page |
| `--capped-only`, `--uncapped-only` | off | Run only one launch mode |
| `--all-modes-every-res` | off | Run both modes at resolutions beyond the first |
| `--macos-release` | automatic for the macOS release gate | Use the macOS manifest and its per-scene variants at both resolutions. `--scenes` can select a capture subset. |
| `--strict`, `--quiet-wait S` | off, `300` | Publishable mode: waits for an idle machine, calibrates against `null`, exits 2 if dirty |
| `--launch-when COMMAND` | none | Wait before each browser launch until the shell command exits successfully. Checks every 5 s while the condition is false. |
| `--cpus LIST` | none | On Linux, launch Chrome and its Gamescope wrapper on the given CPU list via `taskset`. Example `--cpus 2,4-7`. |
| `--retries N`, `--requeue N` | `2`, `1` | Retry failed launches / re-queue dirty cells once |
| `--skip-build`, `--build-only` | off | Reuse or only build `bench/.out` |
| `--name <name>`, `--out <name>` | UTC timestamp | Run directory name |
| `--merge a,b --out c` | none | Merge raw runs into one report (last listed source wins per engine and scene) |
| `--gate calibrate`, `--gate dev`, `--gate release` | off | Calibrate A/A noise or evaluate paired results at 5 or 9 repetitions |
| `--gate-margins FILE` | run-specific path on calibration | Write calibrated margins or use them to evaluate a later run |
| `--gate-platform linux\|darwin` | current platform | Use the measured platform's release profile when reading stored runs |
| `--gate-columns a,b` | all | Limit calibration or development evaluation to selected metric IDs |
| `--gate-rerun RUN` | none | Consider one fixed release rerun with a documented dirty launch or A/A failure |
| `--probe engine,scene --eval <expr>` | none | Open one page, run 30 frames, evaluate JS, and save a screenshot |
| `--look-parity` | off | Capture corresponding Zorza.js, three.js and Babylon.js frames and compare them at a fixed tolerance |
| `--look-engine ENGINE` | `zorza` | Test another adapter or adapter variant against the same three.js and Babylon.js references |
| `--zorza-tree NAME=PATH` | none | Add a named Zorza.js checkout to interleaved runs. Repeat for multiple trees. |

Physics-specific and quality-specific flags live in [bench/physics/README.md](physics/README.md) and [bench/quality/README.md](quality/README.md).

## Checks against an older revision

These tools compare two revisions, such as a release tag and a candidate. The driver comes from this checkout and the page or engine from the checkout you name. Each one writes its raw results to `--out` and resumes a stopped run with the same command.

`tools/bench/heap-windows.ts` measures retained memory over five windows of 900 frames, three fresh browsers per case, on five render scenes by default. A case passes when the smallest growth over windows 2 to 5 is not above zero and the median growth is no larger than the largest single step of windows 3 to 5. Any other case is marked "look": run it again with `--snapshots` to name what retains the memory.

```sh
node tools/bench/heap-windows.ts run --root ../v072 --out out/heap --engines zorza,zorza-webgl2
node tools/bench/heap-windows.ts judge --out out/heap
```

0.8.0 runs `skinned200` with five windows of 300 frames:

```sh
node tools/bench/heap-windows.ts run --root ../v072 --out out/heap --scenes skinned200 --frames 300
```

`tools/bench/pixi-pairs.ts` runs the PixiJS comparison page of `--root` once per launch and backend. Nine launches give a speed verdict.

```sh
node tools/bench/pixi-pairs.ts run --root ../v072 --pixi ../pixi-8.22.0 --out out/pixi --launches 9
```

`tools/bench/confluence-record.ts` captures the combined scene of a built site and writes `record.json` beside the pictures: wall times, browser, adapter and the per-frame figures of the page.

```sh
node tools/bench/confluence-record.ts --tree ../v072 --root ../v072/dist/site --out out/confluence
```

`bench/gi/pre-tracer.ts` checks that the GI room under test bakes the same probes as the producer before the tracer (`7adbd62d`), then times the two in alternating blocks.

```sh
node bench/gi/pre-tracer.ts check --tree ../v072 --baseline ../gi-7adbd62d --out out/gi
node bench/gi/pre-tracer.ts time --tree ../v072 --baseline ../gi-7adbd62d --out out/gi --blocks 27
```

`tools/bench/cross-engine.sh` takes these variables for comparisons between versions:

| Variable | Meaning |
| --- | --- |
| `XC_STATE` | Run directories and the build marker, outside the measured clone |
| `XC_RES` | The one launch resolution of the run, default `1920x1080` |
| `XC_MODES` | `capped,uncapped` (default), `capped` or `uncapped` |
| `XC_ROWS_FILE` | JSON rows in place of the standard controls and competitors |
| `XC_TREES` | Space-separated `name=path` checkouts for `tools/bench.ts --zorza-tree` |
| `XC_DEADLINE`, `XC_BATCH_ESTIMATE` | Start no batch that would end past this Unix time; the run stops and resumes later |
| `XC_REPROBE=0` | Reuse the WebGL renderers of an earlier `probe` of the same run |

```sh
XC_TREES="v071=../v071" XC_ROWS_FILE=rows/versions-071.json XC_RES=2560x1664 XC_MODES=uncapped \
  bash tools/bench/cross-engine.sh run --name v071-2560 --commit "$(git rev-parse HEAD)" --reps 9 --scenes static10k --backends webgpu
```

## Directory layout

| Path | What's in it |
| --- | --- |
| `run.ts` | Suite selector used by `npm run bench` |
| `culling/` | CPU cost of the flat culling loops against the hierarchy, in Node (`node bench/culling/run.ts`) |
| `../tools/bench/` | Node-side report generation, statistics, gate rules, machine telemetry, bundle sizing, checkout selection and output paths |
| `shared/` | Neutral scene specs (`types.ts`, `scenes.ts`), procedural geometry and textures, spatial static merge (`merge.ts`), TRS-to-mat4 helper (`math.ts`) |
| `harness/` | Shared frame loop, CPU timing, WebGPU pass and API measurements, device and context health, machine calibration, `__bench` API |
| `adapters/` | Per-engine adapters (`zorza.ts`, `three-common.ts`, `babylon-common.ts`, `playcanvas-common.ts`, `null.ts`) and backend entries |
| `pages/` | HTML runners (`index.html`, `physics.html`, `quality.html`) |
| `gen/load-glb.ts` | Generates the ~53 MiB `load.glb` and four part GLBs into `bench/.data/` |
| `gen/compressed-pack.ts` | Writes the compressed-texture example: a masked sRGB leaf sheet and a normal map on quads that halve in size (mips 0 to 5), packed with BC7/BC5 variants beside the images (`foliage.bin`) and without them (`foliage-lean.bin`); `node bench/gen/compressed-pack.ts <dir>` |
| `geometry/three-primitives.ts` | Compares `src/asset/primitives.ts` against three.js geometry classes in Node (`--write` refreshes test fingerprints) |
| `physics/` | Physics suite scenes, adapters, Node and browser runners, overlap ruler |
| `render2d/`, `physics2d/` | Standalone 2D runners, browser fixtures and comparison code |
| `quality/` | Quality case registry, camera/light fitter, adapters, pixel metrics, verdict engine |
| `fetch-vendors.sh`, `fetch-models.sh` | Reproducible download scripts for `.vendor/` and `.models/` |

Nothing outside `bench/` imports a competing engine (the primitive tests only load `.vendor/` when it happens to be present). `tools/bench.ts` type-strips Zorza into `bench/.out/` (leaving `dist/` alone), bundles each competitor with vendored esbuild (minified ESM, `production` condition), and serves everything with COOP/COEP headers so `performance.now()` resolves to 5 µs instead of 100 µs.

### HDR lighting in the frame benchmark

Run two variants of the same scene with and without the benchmark's HDR environment.

```sh
node tools/bench.ts --suite render --scenes static10k:ibl=0,static10k:ibl=1 --no-load
```

With `ibl=1`, each rendering adapter builds its environment once during setup from the same deterministic Radiance sky as the quality cases. GPU filtering runs before the timed frames. The render scene retains its point lights. Omitting `ibl` or passing `ibl=0` uses the ordinary benchmark configuration.
