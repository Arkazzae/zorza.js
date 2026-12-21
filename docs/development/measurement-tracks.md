# Measuring tracks

Five seeded scenes with fixed camera tracks, used to measure the temporal upscaler, occlusion culling and the release checks of [plan 0.9.0](plan-0.9.0.md#m2-release-checks). The control revision is **v0.8.2** (`c07ae3b5`): tune against it and record it beside every figure.

| Track | Placements | What it holds | Named events |
| --- | ---: | --- | --- |
| `city100k` | 100,000 | 32 × 32 blocks of one tower each, props on the pavements behind them | two street-corner turns, a cut across town |
| `interior` | 5,000 | 24 rooms joined by doorways, one swinging door | a doorway turn, the door opening, a second turn, a cut |
| `openfield` | 20,000 | small objects on flat ground seen from above | a sweeping turn, a cut |
| `forest1m` | 1,000,000 | 2,000 trunks, crowns of alpha-tested leaf cards, tufts 3 to 5 cm across | two turns, a cut |
| `mountains` | 20,000 | 256 terrain tiles of 64 m with rocks and pines, the camera in the valleys | a valley turn, a cut |

Every track is 120 frames at 60 Hz. [`bench/tracks/scenes.ts`](../../bench/tracks/scenes.ts) builds the scenes as the plain data of [`bench/shared/types.ts`](../../bench/shared/types.ts), so another engine's adapter can build them too. [`bench/tracks/manifests/`](../../bench/tracks/manifests) holds what a run replays: per frame the time, eye, target, jitter, raster rectangle, exposure and cut, and per track the seed, lens, named events and captured frames. After a deliberate change to a path, run `node bench/tracks/run.ts --write-manifests` and record figures again.

## Run a track

Set `CHROME` and `CHROME_FLAGS` as in [GPU testing](gpu-testing.md), with WebGPU flags for `--backend webgpu` and WebGL 2 flags for `--backend webgl2`.

```sh
node bench/tracks/run.ts --track city100k                  # two capture runs that must be identical
node bench/tracks/run.ts --track interior --mode capture   # raw arrays and PNG previews
node bench/tracks/run.ts --track all --mode timed --width 1920 --height 1080
```

`--track` takes one name, a comma-separated list or `all`. `--size 0.1` thins the small objects for a quick run and leaves towers, walls, terrain and the camera path as they are. Figures from a thinned run are not results. The command prints one JSON line per track and exits 1 when a check fails.

To run the control, overlay the harness on a checkout of the tag:

```sh
git worktree add ../zorza-control v0.8.2
cd ../zorza-control && git checkout <harness revision> -- bench/tracks bench/adapters/zorza.ts
```

## Control settings

Tier `high`, 4× MSAA, temporal antialiasing on at render scale 1, neutral tone mapper. Bloom, vignette, grain, dither, sharpening, auto exposure, depth of field, dynamic resolution and shadows are off. Manifests are 960 × 540.

## Captures

`--mode capture` writes `.shots/tracks/<track>/<backend>/`, with `capture.json` naming each file. Arrays are little-endian, rows top to bottom.

| Channel | Type | Holds | WebGL 2 |
| --- | --- | --- | --- |
| `final` | `rgba8` | the canvas | yes |
| `preResolve` | `rgba32float` | jittered scene-linear colour before the temporal resolve | yes |
| `engineDepth` | `r32float` | metres drawn by the engine, the nearest MSAA sample, 0 for none | **missing**: the depth cannot be read back |
| `depth` | `r32float` | reference metres along the view axis, 0 for none | yes |
| `id` | `r32uint` | reference placement + 1: statics, then moving instances; 0 for none | yes |

`depth` and `id` come from a separate pass that draws every placement with the frame's matrices and jitter. It shares no visibility code with the engine, so a surface the engine drops stays in it. A report's `holes` is the share of pixels where `engineDepth` is empty or more than 2% farther than `depth`. There is no per-pixel ID of what the engine itself drew.

The reference takes one sample at the pixel centre and cuts out leaves from the base texture's first level. Silhouettes and alpha-tested edges therefore differ from the engine's multisampled, mipmapped coverage. Compare visibility techniques with the same engine build with the technique off, not with the reference alone.

A timed run loads no capture or reference module and checks that it did not.

## What to record with a figure

- Revision of the engine and of the harness, track, `--size`, output size, raster scale, backend.
- Browser version, `CHROME_FLAGS`, operating system and compositor (gamescope or a desktop).
- GPU, driver version, adapter vendor and architecture; CPU; power mode; what else was running.
- Tier, MSAA, temporal mode and every setting that differs from the control.
- GPU time (median and p95, sample count), CPU time per frame, frame interval, target and buffer bytes, scene build time.

Alternate the order of paired runs and repeat them at least five times. The frame interval follows the display's refresh rate, so read GPU and CPU time for cost.

## Not covered

The tracks hold no precomputed levels of detail, streamed pages or delayed assets, so level switches and streaming gaps need their own fixtures. No track has glass, water, particles, portals or shadows.
