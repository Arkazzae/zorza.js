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
cd ../zorza-control && git checkout <harness revision> -- bench/tracks bench/adapters/zorza.ts tools/chrome.ts
```

## The card's clock

A frame takes 0.4 to 3 ms of 16.7, so at 60 frames a second the card idles, its driver lowers the clock and the same frame reads several times longer. A timed run therefore draws without a frame limit and says `uncapped: true`. Its `window` is the wall clock of the recorded frames: sample `nvidia-smi` beside the run and leave out a result with less than 90 % of the window at P0.

## Control settings

Tier `high`, 4× MSAA, temporal antialiasing on at render scale 1, neutral tone mapper. Bloom, vignette, grain, dither, sharpening, auto exposure, depth of field, dynamic resolution and shadows are off. Manifests are 960 × 540.

## Reconstruction runs

A timed run takes `--msaa 1|4`, `--scale` (a number or a fraction such as `2/3`) and `--upscaler 1`, with or without `--occlusion 1`. The upscaler needs `--msaa 1` and WebGPU; other combinations are refused.

`--paced 1` paces the frames, so that nearly every WebGPU frame has a timing. The report then gives `afterCutMs`, the frames that follow a cut.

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

## 0.9.0 against 0.8.2, 2026-12-29

Medians of three rounds in alternating order, at 1920 × 1080 on an otherwise idle machine with the [clock held](#the-cards-clock). RTX 4070 SUPER with driver 620.85.02, i7-12700K, Chrome 158 in gamescope, Linux 6.18. 0.9.0 is `8547e694`, and the control is `c07ae3b5` with the same harness. No optional entry is loaded, so the table shows what the engine's own changes cost.

| Track | GPU, 0.8.2 and 0.9.0 | Change | GPU p95 | CPU | Scene build |
| --- | --- | --- | --- | --- | --- |
| WebGPU `city100k` | 0.416, 0.432 ms | +16 µs, +3.8% | 0.444, 0.457 ms | 0.9, 0.9 ms | 209, 189 ms |
| WebGPU `interior` | 0.458, 0.474 ms | +16 µs, +3.5% | 0.498, 0.509 ms | 0.6, 0.6 ms | 102, 63 ms |
| WebGPU `openfield` | 0.395, 0.405 ms | +10 µs, +2.5% | 0.437, 0.444 ms | 0.7, 0.7 ms | 118, 83 ms |
| WebGPU `forest1m` | 0.843, 0.854 ms | +11 µs, +1.3% | 0.931, 0.945 ms | 0.7, 0.7 ms | 945, 965 ms |
| WebGPU `mountains` | not held | – | – | 1.5, 1.5 ms | 321, 293 ms |
| WebGL 2 `city100k` | 0.714, 0.723 ms | +9 µs, +1.3% | 0.911, 0.923 ms | 1.3, 1.4 ms | 213, 212 ms |
| WebGL 2 `interior` | 0.626, 0.643 ms | +17 µs, +2.7% | 0.786, 0.795 ms | 0.1, 0.1 ms | 210, 200 ms |
| WebGL 2 `openfield` | 0.591, 0.601 ms | +10 µs, +1.7% | 0.670, 0.683 ms | 0.3, 0.3 ms | 214, 213 ms |
| WebGL 2 `forest1m` | not held | – | – | 13.2, 13.2 ms | 535, 1,099 ms |
| WebGL 2 `mountains` | 0.487, 0.503 ms | +16 µs, +3.3% | 0.626, 0.548 ms | 0.3, 0.3 ms | 267, 280 ms |

`mountains` on WebGPU and `forest1m` on WebGL 2 wait for the CPU. The card lowers its clock there, so their GPU times do not count.

A frame of 0.9.0 takes 0.01 to 0.02 ms more GPU time on every track, whatever the track holds. `forest1m` takes twice as long to build on WebGL 2, because 0.9.0 sorts its million instances into a tree for culling.

## Occlusion culling, 2026-12-28

Every frame of a track is drawn without and with [occlusion culling](../reference/api/occlusion.md) and every depth sample compared:

```
node bench/tracks/run.ts --mode occlusion --track city100k [--variant hooks|edits|mirror] [--burst 8] [--control 1] [--fault stale|limit]
```

`--variant edits` adds and removes statics through scene edits while the camera moves, with a resize and a cut; `--control 1` draws both frames without the culling.

| Run | Depth samples that differ |
| --- | --- |
| Five tracks | 0 |
| `hooks` on city100k, and on interior with `--burst 8` | 0 |
| `edits` on city100k and interior, and on interior with `--burst 8` | 0 |
| `mirror` on interior | 0 |
| `--fault stale` and `--fault limit` on city100k | caught: 2.1 and 33 million |

With `--control 1` no pixel differs in colour either. With the culling on, some do, at bit-identical depth, so surfaces at exactly equal depth are the likely cause. The `mirror` run's comparison with the reference image does not count: it reports the same holes with and without the culling.

### What the culling costs

Medians of five pairs of runs on an otherwise idle machine, in alternating order, at 1920 × 1080 with the [clock held](#the-cards-clock). WebGPU on an RTX 4070 SUPER, GPU and CPU time of a whole frame. The change is the median of the pairs, with their range.

| Track | GPU without, with | Change | GPU p95 | CPU | Buffers |
| --- | --- | --- | --- | --- | --- |
| `city100k` | 0.434, 0.389 ms | −10.6% (−11.4 to −9.7) | 0.458, 0.407 ms | 0.9, 0.6 ms | 15.0, 22.1 MB |
| `interior` | 0.474, 0.527 ms | +11.4% (+10.1 to +11.9) | 0.510, 0.565 ms | 0.6, 0.7 ms | 0.9, 3.9 MB |
| `openfield` | 0.405, 0.405 ms | +0.5% (−1.0 to +1.0) | 0.441, 0.446 ms | 0.7, 0.7 ms | 3.1, 6.8 MB |

The [plan](plan-0.9.0.md#proposed-acceptance-criteria) asks for 30% less GPU time on the two occluded tracks and at most 3% more on the open one. Only the open track meets it, where the culling rests. **Decided:** the culling stays a choice that a game makes for its own scene.

### Edits under the culling

CPU time of one engine frame, on a shared machine with a 0.1 ms clock, so preliminary. Taken from `--variant edits`, as the first frame after a commit with the culling minus without:

| Commit, with 64 edited chunks standing | city100k | interior |
| --- | --- | --- |
| One chunk, 12 samples: median, maximum | 0.5, 1.2 ms | 0.3, 1.2 ms |
| The 64 chunks added at once | 11 to 20 ms | 7 ms |

Those figures took everything in at the commit's first frame. Since then `update()` spends about 1 ms a frame. On city100k the 64 chunks are taken in over 9 or 10 frames. In two runs the worst frame of the 64-chunk commit added 1.2 and 2.5 ms; earlier runs without the last change added up to 4.8 ms. The 2.5 ms is the commit's own frame, where finding the 64 changes is not spread. A full layout, forced, took about 30 ms once.

Open, for a quiet machine: the mean of frames without a commit, with the culling minus without, on interior rose from 0.065 ms to 0.17 and 0.21 ms when each source got bundles of its own (city100k: 0.13 before, 0.07 and 0.13 after). About 130 bundles instead of 2 is the likely cause and is not isolated; two runs without the culling on either side differ by up to 0.27 ms on some tracks. Repeat with `node bench/tracks/run.ts --mode occlusion --track interior --variant edits` and read `meanMs`, here and at `b2364408`'s `src/render/occlusion.ts`.

## Cutoffs and their fade, 2026-12-29

`--variant cutoff` plays a track with a size cutoff of 4 and 8 pixels, and `--variant fade` with the same cutoff fading. Medians of two rounds of city100k on an otherwise idle machine, with the [clock held](#the-cards-clock) where the table does not say otherwise:

```
node bench/tracks/run.ts --mode timed --track city100k --width 1920 --height 1080 [--backend webgl2] [--variant cutoff|fade]
```

| Backend, variant | GPU ms, median | CPU ms, median | Triangles |
| --- | --- | --- | --- |
| WebGPU, none | 0.43 | 0.9 | 396,360 |
| WebGPU, cutoff | 0.44 | 0.9 | 396,360 |
| WebGPU, fade | 0.44 | 0.9 | 396,360 |
| WebGL 2, none | 0.73 | 1.4 | 352,648 |
| WebGL 2, cutoff | under 0.65, clock not held | 2.7 | 94,372 |
| WebGL 2, fade | under 0.67, clock not held | 2.7 and 3.4 | 261,804 |

WebGPU draws this city's statics by chunk, and no chunk is ever that small, so those rows show only the price of the variant. On WebGL 2 every instance is judged alone. The fade keeps drawing what is inside the band, hence more triangles.

Judging 100,000 instances takes the CPU 1.3 ms a frame, more than the GPU saves in this city. The frame then waits for the CPU and the card lowers its clock, so the last two GPU times are upper bounds.

## Reactive mark of the upscaler, 2026-12-29

One round on the distance of the detector's samples and its thresholds (`shaders/upscale.wgsl.ts`), so it need not be repeated. `examples/upscale-check` page, RTX 4070 SUPER, share of the old picture left 1, 2, 4 and 8 frames after a portal cut; the frame's TAA leaves 0.562, 0.458, 0.343 and 0.216. "Still" is the error of a portal at rest against the reference, over the unmarked one at the same scale.

| Setting (distance 2 is the wide set) | 50 % | 59 % | 67 % | 75 % | 100 % |
| --- | --- | --- | --- | --- | --- |
| Committed: distance 2 below ratio 1.25. Left after 8 frames / still | 0.157 / +3 % | 0.248 / +3 % | 0.282 / +0 % | 0.312 / +6 % | 0.150 / +5 % |
| Distance 2 below ratio 1.6 | as committed | as committed | 0.082 / +23 % | 0.057 / +16 % | as committed |
| Distance 2 below ratio 1.75, continuous thresholds | as committed | 0.220 / +12 % | 0.139 / +9 % | 0.088 / +9 % | as committed |
| Distance 2 always, continuous thresholds | 0.202 / +16 % | 0.220 / +12 % | 0.139 / +9 % | 0.088 / +9 % | as committed |

The committed setting stays: a leftover that lasts a few frames after a cut costs less than a still portal that is always worse, and at every frame it is below what a TAA canvas view leaves (0.644, 0.582, 0.457, 0.312). After the later repairs of that day (still edges, rounded history) it leaves 0.201 at 50 %, 0.308 at 67 % and 0.175 at 100 % after 8 frames.

## Transparencies under the upscaler, 2026-12-29

One object crosses a textured scene on the `examples/upscale-check` page, and the figure is the difference from the picture without it where it stood 2, 4 and 8 frames ago, as a share of its contrast (in brackets: pixels off by more than 8 of 255). Each mode draws the same frames with and without the object, on an RTX 4070 SUPER with WebGPU.

| Object | 50 % | 67 % | 100 % | TAA |
| --- | --- | --- | --- | --- |
| Additive particle | .008 / .001 / 0 (1/0/0) | .006 / .002 / .006 (1/0/1) | .013 / .008 / .004 (1/1/1) | .112 / .012 / .006 (8/2/1) |
| Alpha particle | .053 / 0 / 0 (1/0/0) | .020 / .004 / .002 (1/0/0) | .016 / .005 / .001 (1/0/0) | .186 / .018 / .005 (3/1/0) |
| Glass | .095 / .089 / .056 (9/12/12) | .167 / .114 / .076 (12/16/16) | .129 / .047 / .041 (18/8/7) | .118 / .084 / .051 (16/16/13) |
| Water | .317 / .053 / .055 (11/3/5) | .408 / .107 / .067 (18/7/6) | .123 / .029 / .024 (9/3/1) | .148 / .056 / .017 (10/5/2) |
| Blended surface | .188 / .019 / .031 (12/2/3) | .169 / .052 / .067 (13/4/6) | .072 / .029 / .045 (7/3/4) | .104 / .193 / .017 (11/9/2) |

The upscaler leaves about what TAA leaves or less. It leaves more for water and blended surfaces at 50 % and 67 %, two frames back, on 11 to 18 pixels, and most of that has gone by frame 4. This is one scene at one speed, one run.

**Decided:** no reactive mark for transparencies.

### Things that deform, cast or step

The same figure for four moving things on a textured floor before a wall, at 384 × 216 on an RTX 4070 SUPER with WebGPU: difference where the thing (or its shadow) stood 2, 4 and 8 frames ago, as a share of its contrast. "Still" is the thing held for 32 frames: pixels of the whole picture that change by more than 20 of 255 levels from one frame to the next, of 82,944. The scene without the foliage card has about 10 to 240 of them.

| Thing | 50 % | 67 % | TAA | Still, 50 % / 67 % / TAA |
| --- | --- | --- | --- | --- |
| Foliage card, masked, swayed by a vertex hook | 0 / 0 / .051 | 0 / 0 / .038 | 0 / 0 / .011 | 1,840 / 1,323 / 959 |
| Skinned walker | .419 / .331 / .247 | .331 / .204 / .180 | .185 / .121 / .066 | 237 / 9 / 12 |
| Morph target | .034 / .056 / .045 | .033 / .023 / .011 | .019 / .025 / .011 | 238 / 15 / 11 |
| Shadow of a moving lamp on a still floor | .107 / .186 / .236 | .106 / .182 / .230 | .120 / .136 / .112 | 216 / 7 / 2 |

A cluster mesh whose cut changes six times under a pan leaves nothing: its mean difference from the full mesh is .131 on the frame of a change and .134 eight or more frames later at 50 % (.109 and .115 at 67 %, .097 and .096 under TAA).

Two things are worse than TAA and are not repaired:

- The skinned walker leaves .25 of its contrast on 64 pixels eight frames later at 50 %. It is not a shadow (nothing casts one in this scene) and its motion vectors are right (.07 of a raster pixel mean from the difference of its drawn positions). The floor behind the lower legs is within the depth tolerance of the leg, so its history is kept. Without the slope term of that tolerance the figure is .093, but a still picture then changes 3,355 pixels a frame instead of 240.
- A still alpha-masked card changes about as many pixels a frame as it covers (1,633) at 50 %.

The wider box for still pixels moves none of these figures by more than the run shows between neighbouring rows, except that the card changes fewer pixels (1,994 before, 1,840 after) and the whole still picture does too (about 400 before, 230 after, at 50 %). The table of transparencies above was taken with the narrower box.

## Target bytes of the engine, 2026-12-29

`engine.stats.targetBytes` in MB (10⁶ bytes), after 20 frames on WebGPU at tier `high`. The source is the fake device of the tests, which counts each texture from its description; a driver can take more. The canvas has the output size. "Two views" are two canvas views side by side; "View and texture" is one view of the whole canvas beside one into a 1024 × 1024 texture with `temporalScale: 0.5`. TAA rows give canvas views `temporalScale: 1`; upscaler rows draw at `renderScale` 0.5.

| Output and samples | History | `Engine.frame` | Two views | View and texture |
| --- | --- | --- | --- | --- |
| 1920 × 1080, 1× | none | 20.8 | 20.8 | 54.3 |
| 1920 × 1080, 1× | TAA | 62.3 | 70.5 | 104.1 |
| 1920 × 1080, 1× | upscaler | 120.3 | 120.3 | 153.9 |
| 1920 × 1080, 4× | none | 78.8 | 78.8 | 146.0 |
| 1920 × 1080, 4× | TAA | 128.6 | 136.9 | 204.0 |
| 3840 × 2160, 1× | none | 70.5 | 70.5 | 104.1 |
| 3840 × 2160, 1× | TAA | 236.4 | 269.6 | 303.2 |
| 3840 × 2160, 1× | upscaler | 468.7 | 468.7 | 502.2 |
| 3840 × 2160, 4× | none | 302.8 | 302.8 | 369.9 |
| 3840 × 2160, 4× | TAA | 501.9 | 535.0 | 602.1 |

The upscaler does not work on a multisampled engine (its reason is `multisampled`), so those take what "none" takes. [The test](../../test/render/target-budget.test.ts) holds that 20 rounds of resizes, settings and new view lists end at the bytes they began with.

## Later gain: merged tiles that meet

Static merging quantises positions again over the bounds of each chunk, so tiles that share their `ranges` meet only with `merge: false`, at a draw each ([recipe](../guides/custom-meshes.md#tiles-that-meet)). Merging on one lattice for the whole scene would let merged tiles meet. It is not built: it changes the encoding of every merged mesh.

## WebGL 2 against WebGPU in the main pass, 2026-12-29

A floor and 2,000 crates at 3840 × 2160, tier `high`, RTX 4070 SUPER. GPU time p50 in milliseconds, the range of two runs or more. The page is a scene of its own, not a game's.

```sh
node tools/build.ts && node tools/shot.ts --page examples/light-cost/index.html --url-params "backend=webgl2&lamps=64"
```

Set `backend` to `webgpu` for the other side, and add one of `lamps=64`, `lamps=64&flat=1`, `sun=1`, `tex=1` or `hook=1`.

| Case | WebGL 2 | WebGPU |
| --- | --- | --- |
| Base | 0.86–0.91 | 0.49 |
| 64 lamps | 2.08–2.14 | 0.92, with one run of 3.28 |
| 64 lamps, no light clusters | as above | 1.72 |
| Sun with shadows | 0.87–0.93 | 0.62 |
| Three material textures | 1.13–1.21 | 0.53 |
| Surface hook with 8 samples | 1.69–1.77 | 1.34–1.53 |

The light list was the dearest part on WebGL 2, which then walked every light in each fragment. It has light clusters since, not yet timed. Without clusters WebGPU pays the same, so ANGLE is not the cause.

## Screen effects at 1080p

The [hall](../../examples/screen-effects-check/main.ts) has a mirror floor across the lower half of the view. Reflections trace rays there. Ambient occlusion uses a radius of 0.6 world units. The last row uses full-resolution occlusion.

| WebGPU, 1920 × 1080 | Low, GPU ms | Low, targets MiB | High, GPU ms | High, targets MiB |
| --- | ---: | ---: | ---: | ---: |
| Neither effect | 0.086 | 11.43 | 0.113 | 71.19 |
| Ambient occlusion | 0.648 | 33.34 | 1.316 | 156.88 |
| Ambient occlusion at half width and height | 0.288 | 31.19 | 0.750 | 153.92 |
| Reflections | 0.202 | 39.05 | 0.697 | 188.52 |
| Both effects | 0.756 | 47.62 | 1.885 | 224.12 |

Each time covers the whole frame. The [cost run](../../examples/screen-effects-check/cost.ts) takes the median of 78 to 80 GPU samples per row after 30 warm-up frames. Target memory comes from `stats.targetBytes`. Low uses one sample per pixel and high uses 4× MSAA. WebGL 2 has neither effect.

Measured on 29 December 2026 at `6e271b498` with Chrome 158 in gamescope on Linux, an i7-12700K and an RTX 4070 SUPER (driver 620.85.02). All clock samples during the measured frames were at P0, 2640 to 2790 MHz. To repeat with the [WebGPU browser flags](gpu-testing.md), run

```sh
node tools/build.ts
node tools/shot.ts --page examples/screen-effects-check/index.html --url-params "backend=webgpu&cost=1" --timed --frames 3
```

## Lighting 50,000 particles

The [particle check](../../examples/particle-lights-check/cost.ts) emits 50,000 particles of 2 cm in one burst above a box. With the sun casting shadows, lighting the particles took the whole frame from 0.165 to 0.167 ms on WebGPU and from 0.201 to 0.213 ms on WebGL 2. Larger particles cover more pixels and can cost more.

| High tier, 1920 × 1080 | WebGPU frame, ms | WebGPU main pass, ms | WebGL 2 frame, ms | Samples, WebGPU / WebGL 2 |
| --- | ---: | ---: | ---: | ---: |
| Unlit particles, sun casting shadows | 0.165 | 0.138 | 0.201 | 371 / 60 |
| Lit, sun without shadows | 0.155 | 0.128 | 0.205 | 370 / 25 |
| Lit, sun without shadows and four point lights | 0.180 | 0.154 | 0.240 | 371 / 24 |
| Lit, sun casting shadows | 0.167 | 0.140 | 0.213 | 367 / 32 |
| Lit, sun casting shadows, two pushes and two swirls | 0.177 | 0.150 | 0.222 | 370 / 34 |

These are median GPU times from five rounds in alternating order at `f1c8aacc3`, on the [same machine](#screen-effects-at-1080p). Each round leaves out 60 warm-up frames per variant. All clock samples in the measured windows were at P0. WebGL 2 reports only the whole frame. Its paced run dropped out of P0, so we used uncapped frames without pacing there. Fewer timer results arrived that way.

Build once with `node tools/build.ts`. Use the [browser flags](gpu-testing.md) of each backend for its command.

```sh
node tools/shot.ts --page examples/particle-lights-check/index.html --url-params "cost=1&backend=webgpu&rounds=5" --frames 3 --timeout 220 --timed
CHROME_FLAGS="$CHROME_FLAGS --disable-gpu-vsync --disable-frame-rate-limit" node tools/shot.ts --page examples/particle-lights-check/index.html --url-params "cost=1&backend=webgl2&rounds=5" --frames 3 --timeout 220
```

## When reconstruction saves time

The [sliding camera](../../examples/upscale-check/main.ts) ran at 1920 × 1080 on WebGPU, medium tier and one sample per pixel. Each pair compares native TAA with temporal upscaling from 1280 × 720. Adding 48 point lights made shading expensive enough to recover the cost of the upscaler.

| Point lights | Native TAA, ms | Native repeat, ms | Upscaled, ms | GPU time saved, median of pairs | Range of savings |
| ---: | ---: | ---: | ---: | ---: | ---: |
| 0 | 0.228 | 0.228 | 0.292 | −28.07% | −28.63 to −27.19% |
| 48 | 1.145 | 1.148 | 0.713 | 37.71% | 37.26 to 37.89% |

These are whole-frame GPU times at `7735f40ec` on the [same machine](#screen-effects-at-1080p). Five pairs per scene alternated order. A third run repeated native TAA to measure noise. Its largest difference was 0.70%. All 30 runs held the clock at P0 and returned at least 78 GPU samples each.

Render targets took 55.37 MiB with native TAA and 110.74 MiB with upscaling. The last pair with 48 lights took 139.6 and 339.4 ms respectively from the start of scene setup through the first frame. Those two wall times are single observations. The following runs add two shading-bound tracks and measurements after a camera cut.

```sh
node tools/build.ts
for lights in 0 48; do
  node tools/shot.ts --page examples/upscale-check/index.html --url-params "backend=webgpu&bench=cost&lights=$lights" --timed --frames 3
done
```

### Gallery and rotunda

An earlier exploratory run at 3840 × 2160 with a ⅔ input changed GPU time by −5.2% on `interior` and +24% on `openfield`. Each figure came from one pair. Neither met the 15% savings target. The following two additional tracks isolate the cost of lighting with a separate run without point lights.

At `a10cb017a` (same renderer and fixture as `e481df6ee`) the [gallery and rotunda](../../examples/upscale-check/track-run.ts) each cleared the 15% target at 1080p. Chrome 158.0.8127.88 ran WebGPU on Linux with an RTX 4070 SUPER and driver 620.85.02. The gallery camera slides past rails and a checkerboard. The rotunda camera circles columns. Each track includes a moving object with a reactive mask.

| Track | Native TAA, ms | Repeat, ms | Upscaled, ms | GPU time saved | Range across pairs | Largest repeat difference | Lighting share |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Gallery | 1.206 | 1.204 | 0.749 | 37.84% | 37.52–43.23% | 8.95% | 77.92% |
| Rotunda | 1.687 | 1.687 | 0.888 | 47.25% | 43.98–49.96% | 10.02% | 58.56% |

Each row summarizes five pairs in alternating order at one sample per pixel. The native and reconstructed outputs use the same settings as the sliding camera above. Times are medians of whole GPU frames including motion, masks, resolve, post and copies. Savings are the median of the five relative changes. The repeat uses native TAA again.

A fourth run removes only the 48 point lights. The difference in main pass time divided by total native time estimates the share spent shading those lights. It exceeded half on both tracks. All 40 runs held P0. The cheaper scene above shows why these results do not justify enabling reconstruction by default.

| Track | Mode | Setup to first draw, ms | Setup to first temporal draw, ms | Recovery after cut, frames | Settled RGB error, 0–255 |
| --- | --- | ---: | ---: | ---: | ---: |
| Gallery | Native | 201.2 | 201.8 | 7 | 0.980 |
| Gallery | Upscaled | 340.1 | 340.7 | 7 | 1.082 |
| Rotunda | Native | 288.9 | 289.7 | 1 | 3.780 |
| Rotunda | Upscaled | 366.2 | 368.9 | 6 | 4.278 |

Startup measures elapsed wall time. GPU timestamps for these first draws were intermittent. The separate recovery run freezes the camera and moving object after `engine.cut()`. It compares 48 frames with a 3840 × 2160 reference at 4× MSAA reduced in linear light.

Settled error is the median mean absolute display RGB error of the last eight frames. Recovery starts at the first of three consecutive frames within 110% of that error, counting the cut draw as zero. Six and seven frames correspond to 100 and 117 ms at 60 Hz.

```sh
node tools/build.ts
for track in gallery rotunda; do
  node tools/shot.ts --page examples/upscale-check/index.html --url-params "backend=webgpu&bench=cost&track=$track" --timed --frames 3 --size 1920x1080 --timeout 180
  node tools/shot.ts --page examples/upscale-check/index.html --url-params "backend=webgpu&bench=recovery&track=$track" --mode plain --frames 3 --size 1920x1080 --timeout 180
done
```

## Five-track visibility and reconstruction checks

At `539a4b96b` (the depth checks in `2e6a92686`), `city100k`, `interior`, `openfield`, `forest1m` and `mountains` each matched the depth control on all 120 frames at 960 × 540. The checks compared 62,208,000 samples per track at 1× MSAA and 248,832,000 at 4× MSAA on the same WebGPU host as the gallery. No samples were missing, nearer or farther away. This includes the first frame after each reveal.

These checks cover depth. See the [separate shadow comparison](../../examples/occlusion-check/main.ts) for the limit of that evidence.

To reproduce the timing protocol, run the series below five times on an idle machine, reversing the list for rounds two and four. Capture the GPU clock throughout each recording window. Keep raw JSON lines and record the driver and revision alongside them. The [Mac instructions](../../bench/tracks/apple.md) use the longer default protocol.

```sh
for track in city100k interior openfield forest1m mountains; do
  for msaa in 1 4; do
    node bench/tracks/run.ts --track "$track" --mode occlusion --size 1 --backend webgpu --width 960 --height 540 --msaa "$msaa"
  done
  node bench/tracks/run.ts --track "$track" --mode timed --size 1 --backend webgpu --width 1920 --height 1080 --paced 1 --short 1 \
    --series native,flat,tree,visible,scaled,scaled-visible,upscaled,combined,repeat
done
```

### Timing all five tracks

The tests used WebGPU in Chrome 158.0.8127.88 on Linux with an RTX 4070 SUPER (620.85.02) and a Core i7-12700K. Revision `0f0f31849` has the same renderer and track code as `91b6670dc`. Output was 1920 × 1080 at 1× MSAA with dynamic resolution off.

The order of all nine variants reversed between rounds. Each track ran five complete rounds with a second native TAA run per round. Each time cell gives the median of the five per-run medians and the median of the five p95 values in milliseconds.

| Track | Faster control | GPU control | GPU with Hi-Z | CPU control | CPU with Hi-Z | GPU change vs control | Native repeat noise |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | flat | 0.329 / 0.359 | 0.283 / 0.298 | 0.200 / 0.400 | 0.200 / 0.400 | -13.7% | 4.8% |
| interior | tree | 0.380 / 0.430 | 0.411 / 0.472 | 0.100 / 0.300 | 0.200 / 0.300 | +8.4% | 1.9% |
| openfield | tree | 0.301 / 0.332 | 0.302 / 0.336 | 0.200 / 0.300 | 0.200 / 0.300 | +0.3%* | 1.3% |
| forest1m | flat | 0.744 / 2.323 | 0.616 / 1.940 | 0.100 / 0.300 | 0.200 / 0.300 | -17.5% | 2.9% |
| mountains | flat | 0.280 / 0.295 | 0.280 / 0.293 | 0.400 / 0.700 | 0.200 / 0.600 | +0.7%* | 1.8% |

The control uses the faster median of flat and hierarchical visibility. The following table gives GPU times for the automatic hierarchy at full size and at a fixed 1280 × 720 input size. The two scaled controls use the same smaller input as the temporal upscaler.

| Track | Native | Native + Hi-Z | Scaled | Scaled + Hi-Z | Upscaled | Upscaled + Hi-Z |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | 0.333 / 0.368 | 0.283 / 0.298 | 0.227 / 0.252 | 0.186 / 0.199 | 0.381 / 0.413 | 0.349 / 1.533 |
| interior | 0.379 / 0.447 | 0.411 / 0.472 | 0.213 / 0.234 | 0.243 / 0.266 | 0.368 / 0.399 | 0.404 / 0.435 |
| openfield | 0.302 / 0.333 | 0.302 / 0.336 | 0.204 / 0.230 | 0.205 / 0.232 | 0.372 / 0.401 | 0.373 / 0.419 |
| forest1m | 0.738 / 1.778 | 0.616 / 1.940 | 0.621 / 1.865 | 0.467 / 1.484 | 0.831 / 2.099 | 0.649 / 1.772 |
| mountains | 0.281 / 0.296 | 0.280 / 0.293 | 0.182 / 0.194 | 0.183 / 0.202 | 0.346 / 0.361 | 0.354 / 0.396 |

| Track | Hi-Z at ⅔ vs scaled | Upscaler vs scaled | Upscaler vs native | Both vs upscaler | Both vs native |
| --- | ---: | ---: | ---: | ---: | ---: |
| city100k | -20.3% | +66.1% | +16.8% | -8.1% | +5.1% |
| interior | +14.1% | +73.0% | -2.9% | +9.8% | +6.3% |
| openfield | +0.5%* | +82.4% | +23.2% | +0.5%* | +23.8% |
| forest1m | -24.8% | +32.8% | +12.6% | -21.9% | -11.4% |
| mountains | -1.1%* | +89.5% | +23.1% | +1.4%* | +26.0% |

GPU changes are medians of paired percentages. Negative values mean less GPU time. An asterisk marks an inconclusive comparison. The five differences did not all point the same way, or the median change did not exceed the largest native repeat difference on that track.

Long paced and unpaced trials dropped below P0 on light workloads. The separate short protocol used three or more complete 120-frame paths after warmup and at least 700 ms of recording. Every accepted row had at least 178 GPU samples and at least 90% of the clock readings at P0. These timings describe short bursts. Sustained performance remains unverified.

Hi-Z saved 13.7% in the city and cost 8.4% indoors. Neither reached the 30% savings target. In the open field the median overhead was 0.3%, below the 3% limit, but the paired changes ranged from −1.3% to +3.4%. Repeat that comparison and the mountain run before drawing conclusions.

Only the forest ran faster than native with both options enabled. Upscaling alone saved 2.9% indoors and cost time on the other four tracks. The gains in the [gallery and rotunda](#gallery-and-rotunda) depend on the shading load. Both features remain opt-in.

### CPU time and frame intervals

The [timing loop](../../bench/tracks/page.ts) records wall time around `player.draw` and the interval between consecutive animation callbacks. Each time cell gives median / p95 in milliseconds, aggregated over the same five rounds as the GPU results. The interval includes browser scheduling. It cannot be used to estimate GPU work.

| Track | CPU native | CPU upscaled | CPU both | Interval native | Interval upscaled | Interval both |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | 0.2 / 0.4 | 0.2 / 0.4 | 0.2 / 0.4 | 0.7 / 17.5 | 0.7 / 17.6 | 0.7 / 17.5 |
| interior | 0.2 / 0.3 | 0.1 / 0.3 | 0.2 / 0.3 | 0.6 / 17.6 | 0.6 / 17.5 | 0.7 / 17.6 |
| openfield | 0.2 / 0.3 | 0.2 / 0.3 | 0.2 / 0.3 | 0.6 / 17.5 | 0.6 / 17.6 | 0.6 / 17.6 |
| forest1m | 0.1 / 0.3 | 0.1 / 0.3 | 0.2 / 0.3 | 0.6 / 17.6 | 0.6 / 17.5 | 0.6 / 17.5 |
| mountains | 0.3 / 0.7 | 0.4 / 0.7 | 0.3 / 0.6 | 0.9 / 17.6 | 0.9 / 17.5 | 0.8 / 17.5 |

The city with both features on had a GPU p95 of 1.533 ms against 0.368 ms at native resolution. Across the five rounds its GPU p95 ranged from 0.376 to 1.789 ms. Two rounds captured no timestamps for the cut frames, so the timings cannot establish whether the cuts caused the spikes. Recheck this case with more timestamps before relying on its median.

## Indexed draws on Apple virtual hardware

On 30 December 2026 the [mountains control](https://github.com/Arkazzae/zorza.js/actions/runs/52792900940) compared two runs without occlusion and then changed only the second run to use occlusion. The control matched exactly. The second comparison failed in every frame on an Apple M1 virtual machine with the Apple Paravirtual device, macOS 26.7.3 and Chrome 159.0.8154.59.

| MSAA | Frames | Depth samples | Different with occlusion |
| --- | ---: | ---: | ---: |
| 1× | 120 | 62,208,000 | 42,746,287 |
| 4× | 120 | 248,832,000 | 170,988,042 |

A [standalone WebGPU page](https://github.com/Arkazzae/zorza.js/blob/fe0b8ee3d/.github/metal-index.html) wrote out the vertex attribute, vertex index and instance index. [96 of 240 draws](https://github.com/Arkazzae/zorza.js/actions/runs/52794850585) read the wrong vertex. A base of 65,536 fetched vertex 0 and a base of 65,538 fetched vertex 2. Both index formats and both direct pass and bundle encoders showed the problem. These observations apply to the virtual device tested here.

Of [seven variants](https://github.com/Arkazzae/zorza.js/actions/runs/52794262016), moving the large offset into the vertex buffer binding restored matching depth. The renderer binds each stream at a multiple of 65,536 vertices and keeps the remaining offset in the direct draw. Morph targets reconstruct the full vertex index from the instance record. Indirect occlusion draws already use a full base in their argument buffer. The [readback fixture](../../examples/readback-check/main.ts) checks displaced geometry in both a static and a dynamic draw beyond the boundary.

[Repeating the control and comparison](https://github.com/Arkazzae/zorza.js/actions/runs/52801874624) on `f0f1db47e` with Chrome for Testing 159.0.8154.113 gave zero depth differences over all 311,040,000 samples at 1× and 4× MSAA combined. A separate [reference pass](../../bench/tracks/compare-occlusion.ts) counted 276 holes at 1× and 309 at 4×, identical with culling off and on. Both repeated controls matched in colour. With culling enabled, 141,987 pixels differed in RGB at 1× and 283 at 4× over 120 frames. The check establishes matching depth only.

### Texture formats and temporal reconstruction

The [eight hardware checks](https://github.com/Arkazzae/zorza.js/actions/runs/52800768244) at `f0f1db47e` passed on the Apple adapter with Chrome for Testing 159.0.8154.113. Each case measured 300 frames with zero GPU errors. Both WebGPU and WebGL 2 sampled native ASTC and ETC2 textures. Each backend passed 30 temporal and 19 flight quality checks. The [Apple WebGPU rail test](../../examples/flight-check/history.ts) at 1920 pixels wide measured the following.

| Input scale | Contrast | Required above | Variance | Maximum |
| --- | ---: | ---: | ---: | ---: |
| 100% | 65.6573 | 63.0719 | 6.2813 | 13.3871 |
| 75% | 64.5249 | 55.8139 | 1.1540 | 4.5384 |
| 50% | 56.1936 | 36.6652 | 8.1987 | 15.7614 |

The [candidate rerun](https://github.com/Arkazzae/zorza.js/actions/runs/52814160359) at `c3303c20e` passed the same eight cases. It reproduced all six contrast and variance measurements above. The candidate had the same engine, shaders and examples as `efe5e74ef` on Linux.

## Paired measurements on Apple Metal

The [39 batches on macOS 26](https://github.com/Arkazzae/zorza.js/actions/runs/52806258854) ran at `f0f1db47e` with headless Chrome 159.0.8154.113 and WebGPU. The runner reported Apple M1 (Virtual), Apple Paravirtual device and no fallback adapter. The [collector](../../bench/tracks/apple.md) reproduced the summary byte for byte from the saved batches. No batch recorded a power warning.

Every frame of all five tracks matched the depth with culling disabled at 960 × 540 and both 1× and 4× MSAA. The 1,555,200,000 samples cover 120 frames per track and sample count. This check compares depth. See the [separate colour results](#indexed-draws-on-apple-virtual-hardware) for mountains.

At 1920 × 1080 and 1× MSAA, five rounds alternated the order of nine variants. Each variant recorded at least 360 frames per round. Each native column gives the median of the five medians and the median of the five p95 values in milliseconds. Noise is the largest absolute change in a round's second native run. The browser exposed no GPU timestamps.

| Track | Native CPU | CPU noise | Native frame interval | Interval noise | Hi-Z interval change |
| --- | ---: | ---: | ---: | ---: | ---: |
| city100k | 0.5 / 1.2 | 40% | 4.8 / 31.1 | 51.2% | +38.7% |
| interior | 0.5 / 1.0 | 40% | 4.8 / 20.6 | 50.0% | +50.0% |
| openfield | 0.5 / 1.2 | 20% | 5.6 / 29.2 | 33.3% | +14.0% |
| forest1m | 0.5 / 1.2 | 20% | 9.1 / 13.8 | 4.4% | −8.6% |
| mountains | 0.8 / 1.9 | 25% | 7.0 / 57.9 | 205.0% | +29.6% |

All five Hi-Z interval comparisons against the faster flat or tree control are inconclusive. A change must exceed the control noise and keep its sign in every round. Rerun these comparisons on a physical Mac before using them to choose a default.

With 48 lights, the native and ⅔-scale frame intervals were 16.4 and 11.6 ms in gallery, 16.3 and 11.6 ms in rotunda. The corresponding CPU times were 0.4 and 0.3 ms in each. After a cut, upscaling recovered in five and four frames respectively. These intervals include scheduling on a shared host.

### Candidate repeat on Apple

The [candidate rerun](https://github.com/Arkazzae/zorza.js/actions/runs/52815389628) at `c3303c20e` passed the same 39 batches on the same virtual hardware model, operating system and Chrome version. The offline audit matched the entire summary. All 1,555,200,000 depth samples matched again. GPU timings were unavailable. The table uses the same units, controls and five-round rule as above.

| Track | Native CPU | CPU noise | Native frame interval | Interval noise | Hi-Z interval change |
| --- | ---: | ---: | ---: | ---: | ---: |
| city100k | 0.4 / 1.0 | 25% | 3.3 / 75.5 | 82.6% | +15.0%* |
| interior | 0.4 / 0.9 | 66.7% | 4.4 / 50.1 | 43.5% | +28.2%* |
| openfield | 0.4 / 0.9 | 66.7% | 4.3 / 11.2 | 60.5% | +21.4%* |
| forest1m | 0.4 / 0.9 | 20% | 8.8 / 10.7 | 6.0% | −10.2% |
| mountains | 0.6 / 1.7 | 50% | 2.2 / 74.6 | 140.9% | +200.0% |

An asterisk marks an inconclusive pair to rerun. The forest and mountain changes cleared the threshold for this run alone. On mountains the native control itself varied by 140.9%. Neither result supports a default change. At 48 lights, the native and upscaled intervals were 16.4 and 11.4 ms in gallery, 16.2 and 11.6 ms in rotunda. CPU times and recovery frame counts matched the first run.

## Candidate measurements on the RTX 4070 SUPER

The [collector](../../bench/tracks/collect.ts) ran all 39 batches on Linux with Chrome 156.0.8078.4, WebGPU on an RTX 4070 SUPER and a Core i7-12700K. The checkout at `451a03901` has the same engine, shaders and examples as the [Apple candidate](#candidate-repeat-on-apple). The offline audit reproduced the full summary. All 1,555,200,000 depth samples matched, using the same ten 120-frame paths at 960 × 540 and MSAA 1× and 4×.

Five alternating rounds of nine variants ran at 1920 × 1080 with 1× MSAA. The long protocol recorded at least three seconds per variant. Each time below is the median of the five per-run medians in milliseconds. Control and Hi-Z are GPU times. The control is the faster of flat and tree. The last column counts windows with P0 in at least 90% of the clock readings, sampled every 100 ms.

| Track | Native CPU | Native interval | Native GPU | Control | Hi-Z | GPU change vs control | Native GPU noise | P0 windows |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | 0.2 | 0.6 | 0.339 | 0.338 | 0.282 | −18.0% | 2.6% | 15/45 |
| interior | 0.1 | 0.5 | 0.378 | 0.377 | 0.417 | +10.6% | 2.6% | 21/45 |
| openfield | 0.1 | 0.5 | 0.309 | 0.310 | 0.311 | +1.3%* | 4.2% | 16/45 |
| forest1m | 0.1 | 0.5 | 0.831 | 0.835 | 0.854 | +2.3%* | 2.8% | 0/45 |
| mountains | 0.3 | 0.8 | 0.287 | 0.289 | 0.285 | −1.0%* | 1.0% | 6/45 |

An asterisk marks inconclusive paired changes. Clock readings ranged from 840 to 2,640 MHz. Only 58 of 225 windows met the clock criterion. Keep this series separate from the [earlier burst measurements](#timing-all-five-tracks). Rerun at stable clocks before drawing speed conclusions. Hi-Z remains opt-in.

In the separate 48-light tests the collector recorded GPU savings at ⅔ scale of 37.45% in gallery and 37.17% in rotunda. The largest native repeat differences were 0.41% and 5.26%. Recovery took seven and six frames respectively. These scenes met the 15% reconstruction target. The five tracks above do not support enabling upscaling for every scene.
