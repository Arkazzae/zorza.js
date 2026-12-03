# Benchmarks and quality suites

Every engine runs the same scenes, built from one engine-neutral description, timed by one shared harness. We benchmark rendering against three.js, Babylon.js, and PlayCanvas, physics against Rapier, Havok, Jolt, and cannon-es, and visual output pixel by pixel against three.js and Babylon.js.

## Suites

| Suite | Doc | What it checks |
| --- | --- | --- |
| Render (`--suite render`) | [bench/render.md](render.md) | Frame CPU split, GPU time, uncapped frame rate, heap allocations, GPU memory and cold load |
| Physics (`--suite physics`) | [bench/physics/README.md](physics/README.md) | Step time, settling accuracy, overlap, determinism, bundle size, and heap growth across 11 scenes |
| 2D physics | [Rapier comparison](physics2d/README.md) | Matched-quality rigid-body workloads in Node and Chrome |
| 2D renderer | [Canvas2D comparison](render2d/README.md) | Pixel parity, CPU paint, frame intervals, uploads and WebGPU pass time |
| Quality (`--suite quality`) | [bench/quality/README.md](quality/README.md) | Visual agreement against three.js and Babylon.js across 51 cases based on Khronos glTF assets (not timed) |

### 0.5.0 measurements on Apple M5

| Workload | Result |
| --- | --- |
| [Render comparisons](results/050-macos-render-parity.md) | Fog, 500 projected HTML labels and a live 1,000-box pile agree across all 45 candidate frames. Three.js WebGL also passes the 500-light scene. |
| [Ambient light and animation](results/050-s15-s2-look-parity.md) | 48 additional comparisons agree across WebGL and Babylon WebGPU FAST for the ambient and layered animation fixtures. |
| [glTF and lighting registry](results/g6-khronos-full-quality.json) | 47 of 51 cases agree. The reference renderers differ in three cases. Zorza omits the copper pot's clearcoat in one case. |
| [3D physics](results/050-physics-release.md) | Zorza and Jolt retained all 1,000 boxes in the container. Zorza had the shorter mean step in all nine pairs in each runtime. |
| [Native 2D and Pyre](results/050-native-2d.md) | Pixel comparisons, upload sizes, Node and Chrome replay, and Pyre host and guest state. |
| [Dense 2D pile](results/050-2d-pile-gate.md) | Both solvers met the 5 mm limit. Rapier ran faster in every validated pair at both Zorza solver caps. |

### HDR lighting in the frame benchmark

Run two variants of the same scene with and without the benchmark's HDR environment.

```sh
node tools/bench.ts --suite render --scenes static10k:ibl=0,static10k:ibl=1 --no-load
```

With `ibl=1`, each rendering adapter builds its environment once during setup from the same deterministic Radiance sky as the quality cases. GPU filtering runs before the timed frames. The render scene retains its point lights. Omitting `ibl` or passing `ibl=0` uses the ordinary benchmark configuration.


## Quick start

Download the competing engines and test models once into git-ignored folders, then run whichever suite you need:

```sh
sh bench/fetch-vendors.sh     # competing engines + esbuild into bench/.vendor/
sh bench/fetch-models.sh      # Khronos glTF sample assets (~48 MB) into bench/.models/

# Timing suites
node tools/bench.ts --quick                                      # 1 rep, 1080p, shorter windows
node tools/bench.ts --suite render                               # rendering only (~2.5 h full)
node tools/bench.ts --suite physics --no-browser                 # physics in Node only
node tools/bench.ts --scenes instances100k,load --engines zorza,three-webgpu --reps 5
node tools/bench.ts                                              # render + physics (~4 h full)

# Visual quality suite (not included in --suite all)
node tools/bench.ts --suite quality                              # all 51 cases x 3 engines (~10 min)
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

## Platform setup

You need Node.js 24+ and Google Chrome (override the path with `CHROME=/path/to/chrome`).

On macOS, headless Chrome uses the hardware Metal adapter directly. On Linux, headless Chrome only offers software WebGPU, so run it through the headless gamescope wrapper described in [GPU testing](../docs/development/gpu-testing.md):

```sh
export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
```

Before running any cells, `tools/bench.ts` probes the GPU adapter and records `machine.gpu`. The render suite aborts if it gets a software adapter; the quality suite warns and keeps going.

> [!WARNING]
> On Linux with `--use-angle=vulkan`, WebGL contexts fail to create (Chrome 148 and 158), so only WebGPU engines run under those flags. Switching to `--use-angle=gl` gets WebGL running, but it also shifts WebGPU timings — keep the two flag sets as separate runs.

## Common CLI flags (`tools/bench.ts`)

| Flag | Default | Meaning |
| --- | --- | --- |
| `--suite` | `all` | `all` (render then physics), `render`, `physics`, or `quality` |
| `--quick` | off | 1 rep, `1920x1080`, shorter timing windows |
| `--scenes a,b` | 6 default scenes | Filter render scenes (`particles100k` only runs when named); accepts `:param=val` |
| `--engines a,b` | all 9 rows | Filter engines; accepts `:param=val` (such as `babylon-webgpu:snapshot=fast`) |
| `--res WxH,...` | `1920x1080,2560x1664` | Backing-store resolutions at DPR 1 (`1280x960` for quality) |
| `--reps N`, `--load-reps N` | `3` (`1` with `--quick`) | Repetitions per cell |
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
| `--out <name>` | UTC timestamp | Output file base name |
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

## Reading outputs

Everything generated is git-ignored; publishable runs are committed deliberately with `git add -f`. Reports land in `bench/results/<name>.json` and `.md` (with `-physics` or `-quality` suffixes), raw per-run records in `bench/results/raw/<name>/`, and screenshots in `bench/.shots/<name>/`.

Summary ratios are always `competitor / zorza` for times and `zorza / competitor` for frame rates, so anything **above `1.0×`** means Zorza is faster. Frame-rate ratios below ~1.5× with overlapping ranges are ties, and you should always check the recorded background load before trusting small gaps. No results are committed yet; published reports will include the scenes where Zorza loses, along with the commit hash, browser build, vendor versions, and machine load.

## Directory layout

| Path | What's in it |
| --- | --- |
| `shared/` | Neutral scene specs (`types.ts`, `scenes.ts`), procedural geometry and textures, spatial static merge (`merge.ts`), TRS-to-mat4 helper (`math.ts`) |
| `harness/` | Shared frame loop, CPU timing, WebGPU pass and API measurements, device and context health, machine calibration, `__bench` API |
| `adapters/` | Per-engine adapters (`zorza.ts`, `three-common.ts`, `babylon-common.ts`, `playcanvas-common.ts`, `null.ts`) and backend entries |
| `pages/` | HTML runners (`index.html`, `physics.html`, `quality.html`) |
| `gen/load-glb.ts` | Generates the ~53 MiB `load.glb` and four part GLBs into `bench/.data/` |
| `geometry/three-primitives.ts` | Compares `src/asset/primitives.ts` against three.js geometry classes in Node (`--write` refreshes test fingerprints) |
| `physics/` | Physics suite scenes, adapters, Node and browser runners, overlap ruler |
| `quality/` | Quality case registry, camera/light fitter, adapters, pixel metrics, verdict engine |
| `fetch-vendors.sh`, `fetch-models.sh` | Reproducible download scripts for `.vendor/` and `.models/` |

Nothing outside `bench/` imports a competing engine (the primitive tests only load `.vendor/` when it happens to be present). `tools/bench.ts` type-strips Zorza into `bench/.out/` (leaving `dist/` alone), bundles each competitor with vendored esbuild (minified ESM, `production` condition), and serves everything with COOP/COEP headers so `performance.now()` resolves to 5 µs instead of 100 µs.
