# 0.8.0 implementation and checks

[Release notes](release-notes-0.8.0.md) · [Migration from 0.7.2](../guides/migrating-to-0.8.0.md) · [Release plan](plan-0.8.0.md) · [Previous checks](status-0.7.2.md)

**18 December 2026.** The package version changed to `0.8.0` at `710e84ff`. Each result below names its revision. The short comparison used `903dd494`, the same engine source as `710e84ff`. The version change affects the package metadata and the error links in production.

The Linux x64 host ran Node 26.13.0 and Chrome 158.0.8127.107 on a Ryzen 9 9900X and a Radeon AI Pro R9700 with RADV. Chrome ran on Xvfb with Vulkan. WebGL 2 used ANGLE. Phone browsers and Safari remain untested.

## Source and installation

| Check | Revision | Result |
| --- | --- | --- |
| Full Node suite with the skinned Fox pack | `903dd494` | 550 files, 4,060 tests. 4,054 passed, 6 skipped, 0 failed. |
| Scene lifetime with `--expose-gc` | `903dd494` | All six skipped cases passed. They cover TAA, released views and scene-owned views on both backends. |
| TypeScript and architecture | `903dd494` | Both project configurations and cluster LOD passed. The import check found 0 violations, 2 recorded exceptions and 0 pending lazy modules. |
| Package | `903dd494` | 57/57 checks passed. TypeScript 5.7.2, 5.9.3, 6.0.3 and 7.0.2 consumed the package with bundler and NodeNext resolution. |
| Installed `loadGlb` in Chrome | `903dd494` | Vite build and dev each sent one worker build. The esbuild page loaded the same mesh on the main thread and reported the worker module failure once. |
| API migration | `903dd494` | Every name in the [0.7.2 inventory](../../test/docs/migrating-to-0.8.0.names.tsv) has a migration entry across the 13 modules. |
| Offline shader validation | `80e1a526` | Naga 28.0.0 validated 26 WGSL modules. glslang 15.1.0 compiled and linked 28 GLSL ES programs. |
| Physics replays | `80e1a526` | Node matched the committed hashes of 17 scenes. Chrome 158 and Firefox 161.0.1 each matched all 539 Node digests. |
| First picture | `80e1a526` | All 46 cold loads of 23 pages across the two backends showed a picture after the first canvas submission. |
| DOM labels | `c4f5c261` | All six [placement checks](../../examples/labels-check/main.ts) passed on each backend. |

The GLB probe now terminates a worker that fails to answer even when the response body is still open. In 2D, tiled and nine-slice panels preserve opacity. Sprite blocks keep the requested position, rotation and scale when the game edits one member. The WebGL renderer also clears per-mode variant tables on shutdown.

## GPU coverage

The [GPU manifest](../../tools/gpu-pass-cases.ts) at `903dd494` ran all 174 combinations of 98 cases at 300 frames. Of those, 166 passed. The AMD adapter lacks the native ASTC and ETC2 features on both backends. Those four runs failed. BC and the fallback cases passed on both.

The four remaining failures concerned the check pages. At `4f2b7d7a`, all six runs of `views-check`, `taa-check` and `canvas-size-check` passed on WebGPU and WebGL 2. The count comparisons preload the same background effects before counting pipelines. The resize check reads 20 centre pixels before presentation and watches for canvas size writes between draws. Both backends passed all 31 resize checks at pixel ratios 1 and 2.

The manifest also reports pending diagnostics. These include known TAA trails, probes still queued during GI updates and the old screen-space reflection checks for an API removed in 0.7.0. The automatic audio run skipped three checks.

## Download size

Vite 8.4.0 with Rolldown 1.3.4 at `903dd494`. The table gives minified bytes and the sum of each file compressed at Brotli quality 9, with chunk hashes and the version in the error link zeroed.

| Workload | WebGPU minified | WebGPU Brotli | WebGL 2 minified | WebGL 2 Brotli |
| --- | ---: | ---: | ---: | ---: |
| 3D start | 331,342 | 110,679 | 205,102 | 73,892 |
| 2D start | 52,745 | 20,759 | 51,237 | 19,772 |
| First frame of `sprite-2d` | 53,192 | 20,918 | 51,680 | 19,928 |

The [approved 2D increase](plan-0.8.0.md#18-a-clearer-api-without-old-names) affects just the WebGL 2 start and the first frame of `sprite-2d`. They grew by 824 and 830 compressed bytes respectively. The sprite page still takes two import rounds on WebGL 2 and three on WebGPU.

esbuild 0.28.2 loaded 32 files for 3D on WebGPU and 34 on WebGL 2. In 2D it loaded 11 and 8. The 3D counts meet the package limits. Both exceed the ten-file goal.

## Reference images

The [reference suite](../../bench/quality/README.md) ran in two clean checkouts, 0.7.2 at `14809a5f` and the integrated renderer at `80e1a526`. Both used the same assets, Chrome build and hardware. Each build packed 51 models and drew all of them on both backends. The comparison used the 0.7.2 Linux run as its control.

| Backend | Equal RGB hashes | Pixels with any channel change | Largest change out of 255 | Changed verdicts |
| --- | ---: | ---: | ---: | ---: |
| WebGPU | 32/51 | 47 | 2 | 0 |
| WebGL 2 | 34/51 | 41 | 1 | 0 |

The [exact comparison](../../bench/quality/qualify-080.ts) reported differences. At most seven pixels changed in any 1280 × 960 image. Seven WebGPU pixels differed by two levels. All other changed pixels differed by at most one level per channel. The suite allows up to two levels between consecutive captures of a stable frame. [Per-model hashes and pixel counts](../../bench/results/080-reference-rgb.csv)

On each backend, 47 models agreed with the two references. The references disagreed on `DispersionTest`, `EnvironmentOrientation` and `EnvironmentSpecular`. Zorza differed on [`PotOfCoalsAnimationPointer`](plan-0.8.0.md#6-the-last-reference-model-that-differs). The same four verdicts appear in the control.

## Short checks

The [short comparison](plan-0.8.0.md#11-checks-carried-from-072) uses each checkout’s own engine adapter. With the isolation removed in a test checkout, the 0.7.2 page failed to load a module available only in the candidate. With isolation, both pages drew the test scene.

### Memory and lighting

At `903dd494`, three fresh launches of `skinned200` on each backend ran five windows of 300 frames. After garbage collection the median growth from the end of window one to the end of window five was 198.9 kB on WebGPU and 131.5 kB on WebGL 2. Both exceeded the [inspection threshold](../../tools/bench/heap-windows.ts).

Snapshots after frames 300 and 1,500 showed the largest increases in V8 instruction streams, byte arrays and deoptimization data retained by compiled code. Backing storage stayed at 5,312,285 bytes on WebGPU and 5,150,700 bytes on WebGL 2 throughout the diagnostic runs. These captures did not identify a growing engine collection.

The 702-probe GI room at `903dd494` matched `7adbd62d` bit for bit through five changes. The [moving portal check](../../test/render/capture-confluence.ts) passed all 238 frames across seven controls and two backends. Visual inspection around the cut showed the portal and its reflection changing from orange to blue together at frame zero. Hiding the portal removed both images.

## Limits of this evidence

The [allocation plan](plan-0.8.0.md#14-allocations-the-tests-do-not-see) calls for every probe to use the same exact check under three inlining configurations. The [stepper](../../test/core/stepper-alloc-probe.ts) still uses a separate sampler. Passing the suite does not establish that every frame path meets this stronger requirement.

## What remains experimental

The [release notes](release-notes-0.8.0.md#known-limits) cover the remaining temporal trails, ASTC encoding cost, dense 2D piles and reference differences. The [inertia sweep](plan-0.8.0.md#sphere-diagnostic) also shows where extreme mass distributions lose precision. The development build warns at principal-moment ratios above 10¹².
