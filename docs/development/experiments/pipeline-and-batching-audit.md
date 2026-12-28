# Pipeline preparation and instancing

Optimisation trial for the 0.9.0 [performance plan](../plan-0.9.0-performance.md#optimisation-trials).

## Question

Which pipelines and programs does a scene build and never draw with, does anything compile late, why do adjacent draws
not batch, and what does a frame upload? Would a change of warm-up or grouping win clearly and lose nowhere?

## Set-up

- Base commit: `a6a0ba71`. The audit is `bench/pipelines/`. The audit itself changed nothing in `src/`.
- Host: Linux 6.18, RTX 4070 SUPER, Chrome stable in gamescope, 1280 × 720, tier `high`.
- Eight scenes: the tracks `city100k` (city), `interior` and `forest1m` (forest, thinned to `--size 0.1`), and the viewer
  scenes `materials` (many materials), `sun` (shadowed city), `pack` (BoomBox, CesiumMilkTruck, DamagedHelmet and Fox
  from glTF-Sample-Assets `e124e8d8`), `glass` (transparent) and `particles` (shadows, particles, bloom).
- Both backends. `mode=count` attaches `inspectShaders`, `createFrameDebugger` and the counters of `taps.ts`.
  `mode=time` attaches none of them.

```sh
export CHROME=$PWD/tools/chrome-gamescope.sh CHROME_HEADLESS=0 CHROME_BIN=<chrome>
node tools/pack.ts BoomBox.glb CesiumMilkTruck.glb DamagedHelmet.glb Fox.glb --out sample.bin
node bench/pipelines/run.ts --pack sample.bin                # counts, into .shots/pipelines
node bench/pipelines/run.ts --pack sample.bin --mode time    # load, CPU, GPU, picture hashes
```

All timings here are **preliminary**: other agents' builds ran on the same machine.

## Pipelines built and drawn

Nothing compiled late: `stats.lateCompiles` was 0 and the inspector's coverage was `pass` in all 16 runs.

WebGPU, pipelines never used by a draw, by group:

| Scene | Built | Drawn | Shadow depth | Post and bloom effects | Mipmap | Forward, direct output | Forward, other | Particles |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | 30 | 9 | 5 | 9 | 3 | 3 | 1 | 0 |
| interior | 30 | 10 | 5 | 8 | 3 | 3 | 1 | 0 |
| forest1m | 30 | 10 | 5 | 9 | 3 | 3 | 0 | 0 |
| materials | 33 | 13 | 5 | 8 | 1 | 0 | 6 | 0 |
| sun | 23 | 6 | 4 | 8 | 3 | 2 | 0 | 0 |
| pack | 31 | 9 | 5 | 8 | 1 | 6 | 2 | 0 |
| glass | 38 | 11 | 5 | 8 | 2 | 0 | 12 | 0 |
| particles | 30 | 15 | 4 | 4 | 3 | 2 | 0 | 2 |

WebGL 2:

| Scene | Built | Drawn | Never drawn |
| --- | ---: | ---: | --- |
| city100k | 8 | 5 | 2 TAA movers, 1 forward |
| interior | 8 | 6 | 1 TAA movers, 1 forward |
| forest1m | 8 | 6 | 2 TAA movers |
| materials | 15 | 9 | 6 forward |
| sun | 4 | 4 | none |
| pack | 7 | 5 | 2 forward |
| glass | 14 | 8 | 6 forward |
| particles | 15 | 12 | 2 particles, 1 auto exposure |

"Never drawn" means in the frames the run drew: 240 for a viewer scene, the whole path for a track.

Where the unused ones come from:

- **Direct output.** `buildRenderScene` compiles the direct-path forward variants, and records a second bundle for each
  static chunk, although `engine.post.directOutput` is `false` by default.
- **Other forward variants.** Each material is crossed with each kind of mesh (skinned, per-axis scale, mirrored),
  because a spawn may put any material on any mesh. A variant narrowed away would compile late on such a spawn.
- **Shadow depth.** Built at engine start on a tier with shadows. `createScene` waits for them only with a caster.
- **Effects.** Bloom, exposure and depth of field are queued in the background so that turning one on does not hitch.
- **Mipmap.** One pipeline for each texture format.

## Draws and batching

Main pass, per sampled frame. "Excess" counts pipeline and binding changes above the minimum inside one bundle or pass,
summed over the sampled frames. "Mergeable" counts draws with the same pipeline, bindings and geometry as another draw
of the same bundle or pass.

| Scene | Backend | Draws | Instances/draw | Batch breaks (all sampled frames) | Excess pipeline/bindings | Mergeable |
| --- | --- | ---: | ---: | --- | --- | ---: |
| city100k | WebGPU | 1931 | 13.5 | geometry 2941, pipeline 2; 919 at bundle starts | 0/0 | 0 |
| city100k | WebGL 2 | 11 | 2214 | geometry 16, pipeline 2, textureSet 2 | 0/0 | 0 |
| interior | WebGPU | 35 | 119 | geometry 53, pipeline 5; 11 at bundle starts | 0/0 | 0 |
| interior | WebGL 2 | 10 | 211 | geometry 15, pipeline 2 | 0/0 | 0 |
| forest1m | WebGPU | 291 | 182 | pipeline 197, geometry 188; 196 at bundle starts | 0/0 | 0 |
| forest1m | WebGL 2 | 4 | 11459 | pipeline 4, textureSet 2 | 0/0 | 0 |
| materials | WebGPU | 16 | 3.1 | pipeline 27, textureSet 3; 18 at bundle starts | 0/0 | 0 |
| materials | WebGL 2 | 13 | 3.8 | pipeline 27, geometry 6, textureSet 3 | 0/3 | 0 |
| sun | WebGPU | 86 | 1.9 | geometry 119, pipeline 69, textureSet 3; 66 at bundle starts | 0/0 | 0 |
| sun | WebGL 2 | 21 | 5.8 | geometry 50, pipeline 6, textureSet 3 | 0/0 | 0 |
| pack | WebGPU | 8 | 1.0 | pipeline 12, geometry 6, textureSet 3 | 3/0 | 0 |
| pack | WebGL 2 | 8 | 1.0 | pipeline 12, geometry 6, textureSet 3 | 0/0 | 0 |
| glass | WebGPU | 7 | 1.3 | pipeline 12; 6 at bundle starts | 0/3 | 0 |
| glass | WebGL 2 | 6 | 1.5 | pipeline 12 | 0/3 | 0 |
| particles | WebGPU | 9 | 123 | pipeline 12, geometry 3; 9 at bundle starts | 2/0 | 0 |
| particles | WebGL 2 | 4 | 1.0 | pipeline 3, textureSet 3, geometry 3 | 0/0 | 0 |

The sort leaves nothing to join. No bundle or pass holds two draws that could be one, and state changes are within one a
frame of the minimum. The breaks that remain are different meshes, different pipelines, or chunk boundaries that culling
needs. Shadow passes (`sun`, `particles`) have no mergeable draws either, with or without their material bind group.

## Uploads and load

Bytes are what the page handed to the WebGPU queue or the GL context. Load is one cold run each, with the driver's shader
cache off. "Pipeline window" is the time from the first pipeline request to the last one built, so it includes engine
start and background effects and can exceed the load.

| Scene | Backend | Scene load bytes | First frame bytes | Steady frame bytes | `createScene`, ms | `sceneBuildMs` | Pipeline window, ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| city100k | WebGPU | 15 218 952 | 4 000 | 4 000 | 1052 | 745 | 1519 |
| city100k | WebGL 2 | 406 232 | 152 292 | 110 720 | 576 | 381 | not measured |
| interior | WebGPU | 1 150 892 | 4 032 | 4 276 | 932 | 590 | 1363 |
| interior | WebGL 2 | 398 288 | 7 532 | 18 816 | 608 | 420 | not measured |
| forest1m | WebGPU | 15 207 240 | 4 000 | 4 000 | 942 | 610 | 1317 |
| forest1m | WebGL 2 | 394 520 | 230 100 | 166 752 | 787 | 440 | not measured |
| materials | WebGPU | 10 507 976 | 4 816 | 3 968 | 419 | 416 | 944 |
| materials | WebGL 2 | 10 486 884 | 23 716 | 4 148 | 1483 | 1440 | not measured |
| sun | WebGPU | 1 521 612 | 13 624 | 5 792 | 739 | 734 | 1249 |
| sun | WebGL 2 | 1 405 688 | 126 796 | 7 716 | 337 | 311 | not measured |
| pack | WebGPU | 156 314 336 | 4 564 | 3 764 | 543 | 540 | 864 |
| pack | WebGL 2 | 156 301 280 | 17 248 | 3 776 | 527 | 506 | not measured |
| glass | WebGPU | 364 588 | 4 528 | 3 808 | 658 | 655 | 997 |
| glass | WebGL 2 | 349 912 | 17 508 | 3 828 | 991 | 968 | not measured |
| particles | WebGPU | 608 828 | 14 716 | 4 800 | 486 | 344 | 687 |
| particles | WebGL 2 | 596 012 | 26 912 | 4 836 | 564 | 285 | not measured |

WebGPU uploads about 4 KB in a steady frame, because static chunks are bundles. WebGL 2 uploads the draw order of the
instances it culls on the CPU, which is the 111 to 167 KB of the two large tracks.

## Candidates, ranked by what the numbers justify

1. **Prepare the direct-output variants only when `directOutput` is on.** 2 to 6 pipelines and a set of bundles for each
   scene that can draw directly. Tried below.
2. **Let a game narrow the material and mesh cross product.** The largest unused forward group (on WebGPU 12 in `glass` and
   6 in `materials`; on WebGL 2, 6 in each). It needs a declaration from the game, or a spawn compiles late. Not tried.
3. **Build the shadow depth set with the first caster.** 4 or 5 pipelines in scenes without casters. No scene load waits
   for them, so the gain is driver time in the background only. Not tried.
4. **A new sort key, shared material bind groups, shadow run merging.** No mergeable draw was measured, so there is
   nothing to gain. Not tried.

## What was tried

One condition in `buildRenderScene` (`src/render/renderer.ts`):

```diff
-  if (!r.transparent && r.knobs.maxRenderScale >= 1 && opts.editable !== true && …) {
+  if (r.post.settings.directOutput && !r.transparent && r.knobs.maxRenderScale >= 1 && opts.editable !== true && …) {
```

Five alternating pairs, control against candidate, WebGPU, shader cache off. Medians, ranges in brackets.

| Scene | Pipelines | `sceneBuildMs` control | candidate | `createScene` control | candidate |
| --- | --- | --- | --- | --- | --- |
| city100k | 30 → 27 | 575 (520–703) | 485 (427–901) | 825 (759–993) | 762 (693–1488) |
| interior | 30 → 27 | 358 (248–824) | 214 (187–281) | 613 (500–1396) | 490 (436–845) |
| forest1m | 30 → 27 | 348 (335–415) | 323 (251–463) | 545 (524–677) | 536 (433–749) |
| sun | 23 → 21 | 328 (298–564) | 275 (232–434) | 330 (300–571) | 278 (234–439) |
| pack | 31 → 25 | 546 (492–932) | 438 (400–535) | 549 (494–934) | 441 (404–541) |

- Pictures: identical hashes in all 10 runs of each scene, at the sampled frames.
- CPU and GPU frame medians: equal to within 0.1 ms. No late compile, no GPU error.
- WebGL 2 has no direct path, so the condition does not reach it. It was not timed against a control.

**This first form was not adopted.** `directOutput` is a post setting that a game can turn on at any time, and the guide
shows it with no ordering rule. With the condition alone, turning it on after `createScene` leaves that scene on the HDR
path, silently, because compiling then would be a late compile.

## Decision

**Adopted in a second form.** A scene built with `directOutput` on prepares the canvas path as part of its load, as
before. A scene that meets the setting later compiles the variants and records the bundles in the background, draws the
HDR way until they are ready, and then draws straight in. No frame compiles. The path's code also left the first frame
of a game that does not use it, 3.4 KB minified (1.3 KB brotli) on WebGPU.

The second form against its base `1dbbacaf`, WebGPU, `directOutput` off, ten alternating pairs, both shader caches off.
Medians, ranges in brackets. Other agents loaded the machine (load average 16 to 45 on 20 threads), so read the paired
difference and not the absolute times.

| Scene | Pipelines | `sceneBuildMs` control | candidate | Paired difference, median | Pairs faster |
| --- | --- | --- | --- | ---: | ---: |
| sun | 23 → 21 | 469 (269–698) | 269 (208–386) | −178 ms | 10 of 10 |
| city100k | 30 → 27 | 424 (341–1059) | 321 (249–1038) | −106 ms | 9 of 10 |

The sampled frames hashed the same in all runs of a scene. No late compile and no GPU error.

Turning the setting on late has two costs. The frames until the pipelines are ready draw the HDR way, and the bundles of
all static chunks are then recorded in one task between two frames. That task was not timed.

## The devtools on real scenes

First use of the tools on these scenes. The findings below describe `a6a0ba71`; the fixes followed the audit. `createFrameDebugger`'s `sceneDraws` equalled `engineDrawCalls`, and `totals`
were complete, in every run but one kind. No `unexpected` or `unprepared` variant was reported.

| Finding | Where |
| --- | --- |
| **Wrong:** `sceneDraws` is not `engineDrawCalls` with particles on WebGL 2 (4 against 8, 10 and 9). Particle programs are not forward variants, so their draws are in no `main` pass. The reference page says the two are equal. | `src/devtools/frame-webgl.ts`, `draw` |
| **Misleading:** `firstUse` is set when a render bundle records a pipeline, even if no pass ever runs the bundle. The unused direct variants look used (2 or 3 a scene). | `src/devtools/shaders.ts` |
| **Misleading:** `firstUse` stays `null` for pipelines that only run during a load, such as the mipmap pipelines. A "never used" list built from it includes pipelines that ran. | `src/devtools/shaders.ts` |
| **Misleading:** the first draw of a bundle gets `batchBreak` `pipeline`, `geometry`, `blendOrder` or `instanceRange`. The real barrier is the bundle, and no sort can join across it. There is no `bundle` reason. | `src/devtools/frame-record.ts`, `batchBreak` |
| **Missing:** neither tool nor `engine.stats` reports the bytes a frame uploads. `stats.uploadBytes` covers instance data. The audit wraps the queue and context itself. | `taps.ts` |
| **Missing:** `ShaderReport` has no list of variants never drawn with, and no load total. The audit derives both. | `ShaderReport` |
| **Unexplained:** on WebGL 2, `stats.pipelines` is below the number of programs the inspector saw (7 of 8, 14 of 15, 10 of 15). | `engine.stats` |

## Not covered

- No software adapter, Apple or phone GPU.
- No scene with morph targets, a shader hook, camera views or scene edits, so their variants were not audited.
- WebGL 2 pipeline build time was not separated from the scene build.
- The times of the load table and of the first A/B are preliminary. The second A/B was paired, on a loaded machine too.
  Repeat it on an idle one before quoting absolute times.
