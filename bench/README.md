# Benchmarks and quality suites

Engine-neutral benchmarks comparing Zorza.js against three.js, Babylon.js, and PlayCanvas (rendering), against Rapier, Havok, Jolt, and cannon-es (physics), plus a pixel-by-pixel glTF visual comparison suite against three.js and Babylon.js.

## Suites

| Suite | Doc | What it measures |
| --- | --- | --- |
| **Render** (`--suite render`) | [bench/render.md](render.md) | Frame CPU split, GPU busy/span, uncapped FPS, heap allocations, and cold load time across 7 scenes |
| **Physics** (`--suite physics`) | [bench/physics/README.md](physics/README.md) | Step time, settling accuracy, residual overlap, determinism, bundle size, and heap growth across 11 scenes |
| **Quality** (`--suite quality`) | [bench/quality/README.md](quality/README.md) | Pixel-by-pixel visual agreement against three.js and Babylon.js across 45 Khronos glTF test cases (not timed) |

## Quick start

```sh
# One-time downloads into git-ignored folders:
sh bench/fetch-vendors.sh     # competing engines + esbuild -> bench/.vendor/
sh bench/fetch-models.sh      # Khronos glTF sample assets (~48 MB) -> bench/.models/

# Timing suites:
node tools/bench.ts --quick                                      # 1 rep, 1080p, shorter windows
node tools/bench.ts --suite render                               # rendering only (~2.5 h full)
node tools/bench.ts --suite physics --no-browser                 # physics in Node only
node tools/bench.ts --scenes instances100k,load --engines zorza,three-webgpu --reps 5
node tools/bench.ts                                              # render + physics (~4 h full)

# Visual quality suite (not part of --suite all):
node tools/bench.ts --suite quality                              # all 45 cases x 3 engines (~10 min)
node tools/bench.ts --suite quality --models UnlitTest,BoxAnimated --tolerance-from <run>
```

## Platform requirements

- **Node.js 24+** and **Google Chrome** (`CHROME=/path/to/chrome` to override).
- **macOS:** headless Chrome uses the Metal GPU directly.
- **Linux:** headless Chrome exposes only SwiftShader (software). Use the headless gamescope wrapper documented in [GPU testing](../docs/development/gpu-testing.md):
  ```sh
  export CHROME=tools/chrome-gamescope.sh CHROME_HEADLESS=0
  export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
  ```
- Before the first cell, `tools/bench.ts` probes the GPU adapter and records `machine.gpu`. The render suite aborts on a software adapter; the quality suite warns and continues.
- On Linux with `--use-angle=vulkan`, WebGL contexts fail to initialize (Chrome 148/158, NVIDIA), so only WebGPU engines run under that flag set. Switching to `--use-angle=gl` enables WebGL but alters WebGPU timings, so treat them as separate runs.

## Common CLI flags (`tools/bench.ts`)

| Flag | Default | Purpose |
| --- | --- | --- |
| `--suite` | `all` | `all` (render + physics), `render`, `physics`, or `quality` |
| `--quick` | off | 1 rep, `1920x1080`, shorter timing windows |
| `--scenes a,b` | 6 default scenes | Render scene filter (`particles100k` runs only when named); supports `:param=val` |
| `--engines a,b` | all 9 rows | Engine filter; supports `:param=val` (e.g. `babylon-webgpu:snapshot=fast`) |
| `--res WxH,...` | `1920x1080,2560x1664` | Backing-store resolutions at DPR 1 (`1280x960` for quality) |
| `--reps N`, `--load-reps N` | `3` (`1` if `--quick`) | Repetitions per cell |
| `--no-load`, `--no-heap` | off | Skip `load` scene or 900-frame heap trace |
| `--capped-only`, `--uncapped-only` | off | Run only one launch mode |
| `--all-modes-every-res` | off | Run both modes at resolutions beyond the first |
| `--strict`, `--quiet-wait S` | off, `300` | Publishable mode: waits for a quiet machine, calibrates against `null`, aborts (exit 2) if dirty |
| `--retries N`, `--requeue N` | `2`, `1` | Retry failed launches / re-queue dirty cells |
| `--skip-build`, `--build-only` | off | Reuse or only build `bench/.out` |
| `--out <name>` | UTC timestamp | Output filename base |
| `--merge a,b --out c` | none | Merge raw runs into one report (last listed source wins per engine + scene) |
| `--probe engine,scene --eval <expr>` | none | Dev helper: open one page, run 30 frames, evaluate JS, save screenshot |

Physics-specific (`--physics-engines`, `--physics-scenes`, `--physics-phases`, `--no-browser`, `--seeds`, `--seed-timing`, `--physics-jobs`) and quality-specific (`--models`, `--tolerance-from`, `--previous`, `--launch-when`, `--references`) flags are documented in their suite pages.

## Reading reports and outputs

All generated outputs are git-ignored (published runs are added explicitly with `git add -f`):

- Reports: `bench/results/<name>.json` and `.md` (suffixed `-physics` or `-quality`)
- Raw per-run records: `bench/results/raw/<name>/`
- Screenshots: `bench/.shots/<name>/`

**Ratio convention:** `competitor / zorza` for times and `zorza / competitor` for frame rates. Values **above `1.0×`** mean Zorza is faster. Frame-rate ratios below ~1.5× with overlapping spreads are ties. Check the recorded background load before trusting small deltas.

No official results are committed yet; published reports will include scenes where Zorza loses, along with engine commit hash, browser version, vendor versions, and machine load.

## Directory layout

| Path | Role |
| --- | --- |
| `shared/` | Neutral scene specs (`types.ts`, `scenes.ts`), procedural meshes/textures, spatial static merge (`merge.ts`), TRS→mat4 helper (`math.ts`) |
| `harness/` | Frame loop, 3-part CPU timer, WebGPU `gpu-timer.ts`, device/context `health.ts`, machine `calibrate.ts`, `__bench` API |
| `adapters/` | Engine adapters (`zorza.ts`, `three-common.ts`, `babylon-common.ts`, `playcanvas-common.ts`, `null.ts`) and backend entries |
| `pages/` | HTML runners (`index.html`, `physics.html`, `quality.html`) |
| `gen/load-glb.ts` | Generates the ~53 MiB `load.glb` and 4 part GLBs into `bench/.data/` |
| `geometry/three-primitives.ts` | Compares `src/asset/primitives.ts` against three.js geometry classes in Node (`--write` updates test fingerprints) |
| `physics/` | Physics suite scenes, adapters, Node/browser runners, and overlap ruler |
| `quality/` | Quality suite 45-case registry, camera/light fitter, adapters, pixel metrics, and verdict engine |
| `fetch-vendors.sh`, `fetch-models.sh` | Reproducible download scripts for `.vendor/` and `.models/` |

Nothing outside `bench/` imports any competing engine (`test/asset/primitives.test.ts` optionally calls `bench/geometry/three-primitives.ts` when `.vendor/` is present). `tools/bench.ts` type-strips Zorza into `bench/.out/` (leaving `dist/` untouched), bundles each competitor with vendored esbuild (minified ESM, `production` condition), and serves with COOP/COEP headers for 5 µs `performance.now()` resolution.
