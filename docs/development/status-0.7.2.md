# 0.7.2 implementation and checks

[Release notes](release-notes-0.7.2.md) · [Plan](plan-0.7.2.md) · [0.7.1 baseline](status-0.7.1.md) · [Hardware procedure](gpu-testing.md)

**14 December 2026. Development snapshot of `d78e713d`.** The cycle started from the 0.7.1 release (`94ae80be`). The previous snapshot of this record was `9af929b0`. The package still has the 0.7.1 version field, and no release tag or package has been published. Every rendering feature below is opt-in: a scene that does not ask for it gets no new pass, target or download. The changes that reach existing 0.7.1 scenes are listed in the [release notes](release-notes-0.7.2.md#changes-for-existing-scenes).

**Arriving before the release.** These belong to 0.7.2 and are not on this branch yet:

- ASTC and ETC2/EAC texture variants, with their encoders in the CLI.
- Draco and Basis Universal decoders in the packer.
- The rest of the temporal view work: a Catmull-Rom upsample and an unjittered lookup of view targets.
- A ray-tracing proxy for diffuse GI, cut from the cluster LOD hierarchy.
- A whole-view switch mode for the WebGL 2 cuts of the cluster LOD benchmark.

## What can be used today

Hashes name the tree a check ran on. Counts of passing checks are per backend unless noted.

| Area | Entry point | Evidence and remaining boundary |
| --- | --- | --- |
| Packer as a library | [`buildPack`](../reference/api/pack.md) from `zorzajs/pack`, experimental | The CLI's packer moved to `src/pack/`, takes its codecs from the caller and has its own inflate and deflate, written from RFC 1950 and RFC 1951, and its own SHA-256. The CLI passes Node's zlib, and its packs keep their bytes. [`pack-in-browser-check`](../../examples/pack-in-browser-check) packs three GLB files in Chrome with no codecs and compares the result with the CLI's pack: 17 of 19 sections equal byte for byte, and both impostor atlases equal texel for texel; it passed at `cc1a7023`. The package check packs a GLB with the installed entry in Node and builds a Vite page that imports only `zorzajs/pack`, which must import no Node module. Boundary: `buildPack` is synchronous; a Zstandard-supercompressed KTX2 variant needs the caller's `zstdDecompress`; the packer's messages keep their full text in production files and have no error codes. |
| meshopt decoder | `npx zorzajs pack` and `zorzajs/pack` | `EXT_meshopt_compression` and `KHR_meshopt_compression` buffer views decode with the packer's own decoder, written from the two extension texts: attribute streams of versions 0 and 1, triangle and index streams, and the octahedral, quaternion, exponential and colour filters. A model with every kind of view packs to the same SHA-256 compressed as uncompressed under both extensions. Boundary: the decoded-bytes limit (2^30) applies per buffer view, not per file. Draco and Basis Universal are still refused. |
| Dynamic diffuse GI | [`createDynamicDiffuseGi`](../reference/api/gi.md#spatial-updates) from `zorzajs/gi`, experimental | Both producers gained a constant `sky`, up to eight generations of [bounced light](../reference/api/gi.md#bounced-light), `setMeshEmission`, and probes moved out of closed geometry. In the [GI room](../../bench/gi/README.md) on both backends, the partition queued 702 probes and traced 57,754 queries, closing the shutter queued 702 and traced 41,945, both took ten solve updates, and all five final fields matched a full solve exactly. A closed room of albedo 0.5 reads 2 − 2^−n after n generations. A dark room beside a lit one receives 0.5% of the lit room's brightest lobe (`7adbd62d`). A wall face that read 94% too dark from probes 0.02 inside it now reads within 1.8% on average and 4.4% at worst. Under a low sun one moving crate re-queues 24 of 162 probes, where it re-queued all of them. `gi-receiver` passed 25 of 25 on WebGPU, WebGL 2 and limited WebGL 2, and `gi-response` 17 of 17, at `7b360f7f`. Not built, by measurement: a temporal blend of probe updates, since the solver has no noise between updates and a blend would only delay real changes; and octahedral visibility maps, since the leak test passes without them. Boundary: rigid proxies with one albedo and emission per mesh, and one sky radiance for every direction. |
| GI tracing core | `src/gi/trace`, used by both producers; no new export | Two-level bounding volume hierarchy with binned SAH bottom trees and f32 records of 32-byte nodes and 48-byte triangles, traversed with a fixed stack. 1,000,000 random rays over five fixtures agreed with a double-precision brute force on every closest hit and any-hit (`d962ff8f`). On all 9 GI test files the probe data stayed within 1e-4 relative of the replaced tracer before it was removed. A producer keeps 112.5 bytes per triangle, against 127.7 with the replaced tracer. **Not met:** the room scene's bake is slower than before the change. Shadow rays replayed from a fully cached bake of the benchmark room take 1.18 times as long, and 1.13 times with a torus in the room (`70a74eec`). Against `7943a23e`, the room's warm bake at `7b360f7f` took 1.09 times as long and the first bake of a process 1.35 times (35.8 to 48.2 ms), minimum and tenth percentile of interleaved runs on a loaded Apple M5. The release requires at most 1.00 and 1.05 with unchanged answers. The producer, tree building included, runs wherever the caller runs it: a page, a worker or Node. |
| Cluster LOD | [`bench/cluster-lod`](cluster-lod-0.7.2.md), benchmark only | A hierarchy of clusters and groups built with the benchmark's own quadric simplifier; a WebGPU pilot that culls in compute and issues one indirect draw per bucket, with no map the frame waits for; and fixed-error cuts drawn through the engine's discrete LOD on WebGL 2. On 100 instances of a one-million-triangle mesh at 1920 × 1080 and 1 px, the GPU path took 0.063 times the full mesh's GPU time. **Not met:** it took 1.63 to 1.73 times the GPU time of per-instance fixed cuts over three runs. On WebGL 2 the cuts beat hand-made levels of equal triangle count on image error in all 12 default rows, within an A/A margin on frame time. Boundary: outside the package and renderer; no streaming; the earlier paged pilot is still in the tree. |
| Water | [`createWaterScreen`](../reference/api/engine-and-scene.md#water-over-an-opaque-bed) from `zorzajs`, experimental | The reflection now marches in screen steps independent of `reach`, carries on behind nearer objects and builds its view ray from points far apart. A trunk floating over the water left 1,596 sky-coloured gap pixels in the bank's reflection and now leaves none. The same scene at 1 km and 10 km from the origin agrees within 1% of its pixels, and `reach` 10 and 1000 give identical images. Under TAA the water now runs before the resolve: a still water pixel changes by 0.16 and 0.11 levels a frame at full scale and 1.03 and 0.45 at half scale on WebGPU and WebGL 2, against 1.09 and 0.88, 3.50 and 2.59 with the hook after the resolve. `water-check` passed 41 of 41 at `cc1a7023`. Cost at 1920 wide on WebGPU, wet minus dry on a loaded machine: a median of 2.05 ms over eight runs on the merged tree, against 1.79 ms over five runs of the shader before these changes. The two are not separated, so no speed claim is made. WebGL 2 timer queries gave no usable signal. Boundary: one depth layer, no depth written, and sky colour in place of reflections under 1/32 of a pixel. |
| Atmosphere | [`createAtmosphere`](../reference/api/engine-and-scene.md#shared-atmosphere) from `zorzajs`, experimental | Ground fog no longer scales with coverage, so clear-sky fog is twice as dense as at `9af929b0`. The optional `budget` bounds the cells generated per update and publishes only complete fields: about 0.35 ms for 64³ cells against about 7 ms without it, in Node on an Apple M5 under load. An update allocates nothing. `weather-check` passed 30 of 30 at `2769334e`, with a maximum red error of 1 output step and 497,664 uploaded bytes. Boundary: `budget` is opt-in, so the default still regenerates the whole grid on each changed time; with `budget: true` the field trails the requested time by 0.35 to 0.7 s at 60 updates per second; acceleration is uncapped. |
| Per-view temporal rendering | [`CameraView.temporalScale` and `ViewList.temporal`](temporal-0.7.2.md) | Display-fog views gained a copyable depth: without the fix WebGPU reports 8 GPU errors (`59200f8b`). Views below full scale cycle ceil(8 × (destination width / raster width)²) jitter points. The depth test allows for a slope across one pixel, so the band under the horizon of a still 640 × 360 view changes by 10.0 and 7.3 levels a frame on WebGPU and WebGL 2, against 44.9 and 45.5. Two WebGPU temporal views allocate 50 B a frame against 47 B for the same views without the resolve, and two WebGL 2 views link four TAA programs instead of eight. `flight-temporal` passed 18 of 18 at `bb72e234`. **Not met:** thin-line contrast does not rise at 100%, 75% or 50% scale; the fixes for it are arriving. Boundary: histories stay full size at reduced raster scales. |
| Adaptive displacement | [`createTessellationController`](../reference/api/content-and-geometry.md#camera-adaptive-subdivision) from `zorzajs/geometry` | The controller validates once, at creation, and an unchanged view allocates nothing. At most one preparation runs and a newer view no longer cancels it. A round cut short by `maxTriangles` keeps its longest edges, so detail no longer drops as the camera approaches. `tessellation-check` draws exactly 1,152 triangles near and 72 far on both backends and passed 22 of 22 at `132fd2b0`. Boundary: CPU subdivision runs synchronously; separately authored tiles need a common boundary policy. |
| Depth for screen hooks | [`ScreenHookDesc.depth`](../reference/api/engine-and-scene.md#depth-in-a-screen-hook) | A hook that reads depth runs as its own draw at render size, after the depth resolve and before the temporal resolve, depth of field and bloom. It reads a copy of the scene colour, one target counted in `stats.targetBytes`, and cannot declare `fn display`. Its modules load only for a scene that declares such a hook, and the WebGL 2 pass stays out of the start chunk (`f3e16888`). `screen-hook-check` passed 16 of 16 and `views-check` 13 of 13 at `cc1a7023`. Boundary: the copy and the draw run every frame, also when the hook's effect is out of view. |
| Development copy of the package | `development` export condition | Every entry names a second copy of the library under `dist/dev/` with messages as written. The production files are byte-identical to a build without it. Its effect on the packed tarball is measured in the release qualification. The package check proves that each condition resolves to its copy in Node and Vite and that no import crosses between the copies. |
| Start-size measure | `tools/check-package.ts`, [`tools/start-ceiling.json`](../../tools/start-ceiling.json) | Brotli is now compared with every chunk hash zeroed, because start files name each other by content hash and a change in a lazy chunk moved the served size by tens of bytes. Minified size is compared as before. Neither has slack. The ceiling file records its unit. |

## Startup bytes

Vite 8.4.0 and rolldown 1.3.4 on the installed package, a page that imports only `createEngine` or `createEngine2D`, minified / Brotli with chunk hashes zeroed:

| Start | 0.7.1 (`94ae80be`) | This branch | Change |
| --- | ---: | ---: | ---: |
| WebGPU | 366,940 / 113,987 | 366,986 / 114,084 | +46 / +97 |
| WebGL 2 | 232,939 / 77,099 | 232,628 / 77,046 | −311 / −53 |
| 2D WebGPU | 54,869 / 19,868 | 54,869 / 19,868 | 0 |
| 2D WebGL 2 | 49,299 / 17,562 | 49,299 / 17,562 | 0 |

Against the previous snapshot (`9af929b0`, 366,507 and 232,579 B minified, both below 0.7.1) the 3D starts are 479 and 49 B larger. The depth hook pass first split the WebGL 2 start chunk in two; repeating one constant in the lazy pass took back 171 B and one file on WebGL 2 and 38 B on WebGPU (`f3e16888`).

## Changes since the previous snapshot

These change scenes that already used the 0.7.2 features at `9af929b0`:

- Depth screen hooks, water among them, run before the temporal resolve, depth of field and bloom. Water highlights now feed bloom, depth of field blurs water by the depth of the bed, and a depth hook may not declare `fn display`.
- Water: `reach` only limits how far a reflection looks, so deep water keeps its colour when `reach` changes. Reflections pass behind nearer objects. Where the reflection's share of a pixel is under 1/32, the sky colour stands in, fading in up to 1/16. Every water image moves.
- Atmosphere: clear-sky ground fog is twice as dense. A destroyed scene receives nothing and counts zero bytes.
- Tessellation controller: creation throws for a bad mesh or option instead of rejecting the first update. A newer view no longer aborts work in flight. At the cap the longest edges split, the count may sit one below the cap, and equal lengths break ties by position.
- Dynamic GI: shadow paths end at the scene box. A grid solved with a `sky` replaces the ambient instead of adding to it. Probes inside closed geometry move out or go inactive, which costs more rays near geometry: the partition in the GI room traced 57,754 queries instead of 47,438. The benchmark's GI bake files are ZGIB version 2, and version 1 files are refused.
- Temporal views keep history where one pixel spans a depth slope.

## Interaction and compatibility

The [combined control](../../examples/confluence-check/README.md) uses five features in one scene: displaced bed, dynamic GI, water, weather fronts and a temporally upscaled portal. It passed 7 of 7 checks on both backends at `cc1a7023`.

The private Eclipse flight was compared on 13 December, on the candidate of the previous snapshot. Chrome 158.0.8127.36 on Apple Metal 3 rendered Ultra at 1920 × 804 at 15 held times. WebGL 2 matched all 15 baseline RGBA hashes. WebGPU matched 13 on the first attempt and all 15 on a repeat; the first two discrepancies remain unexplained. That comparison has not been repeated on this branch.

## Verification scope

- At `cc1a7023`: the full Node suite ran 2,593 tests, 2,589 passed, 4 were skipped and none failed. Both TypeScript projects and the cluster LOD project checked clean, the architecture check found no violation in 1,388 files, Naga and glslang validated 18 WGSL modules and 18 linked GLSL ES programs, and regenerating the error table changed nothing. The installed package passed 30 of 30 checks.
- From `cc1a7023` to `d78e713d` only the cluster LOD benchmark and its tests changed. At `d78e713d` `test/cluster-lod` passed 62 of 62, the cluster LOD project checked clean and the architecture check found no violation in 1,396 files. The full suite and the package were not rerun there.
- GPU pages ran 8 frames per case, on WebGPU and WebGL 2 unless noted, on the tree named:
  - `cc1a7023`: `pack-in-browser-check` (automatic backend), `water-check` 41/41, `confluence-check` 7/7, `screen-hook-check` 16/16, `views-check` 13/13.
  - `7b360f7f`: `gi-receiver` 25/25, also on limited WebGL 2, `gi-response` 17/17, `confluence-check` 7/7.
  - `bb72e234`: `flight-temporal` 18/18, `taa-check` 23/23 on WebGPU and 22/22 on WebGL 2, together with the pages above.
  - `132fd2b0`: `tessellation-check` 22/22 and `terrain-check`. `2769334e`: `weather-check` 30/30.
  - Cluster LOD on WebGPU: at `645b9e6d`, on the hierarchy as built before the quadric simplifier, the WGSL selection rule agreed with the TypeScript selector on every group and cluster decision outside a 0.01% band of the threshold on the ridge, sphere and torus, 1,000 cameras each. On the quadric simplifier's hierarchy the cut covered exactly the full mesh's pixels outside a one-pixel silhouette band at 210 cameras, the cull agreed with the selector on 101,861 pairs, and the GPU reported no error. The WebGL 2 cut gate is recorded in the [benchmark README](../../bench/cluster-lod/README.md#c7-on-webgl-2).
- One 2D heap probe, `test/2d/effect-setters.test.ts`, failed once in a full run under heavy load and on CI at `9af929b0`, and passed 10 of 10 alone. Of the 4 skipped tests at `cc1a7023`, one needs `ZORZA_TEST_PACK` set and three need `bench/.vendor`: the three.js transform comparison, the live cases against vendored three.js and the hook chunk test, which needs esbuild. The skinned Fox fixture is not among them, so it ran. The release qualification runs with both in place.

```sh
node --test "test/**/*.test.ts"
npm run typecheck
node_modules/.bin/tsc -p bench/cluster-lod
node tools/check-architecture.ts
node test/tools/validate-shaders.ts
node tools/error-codes.ts --docs
node tools/build-package.ts && node tools/check-package.ts
node tools/build.ts
node tools/gpu-pass.ts --only pack-in-browser-check,water-check,confluence-check,screen-hook-check,views-check,taa-check,flight-temporal,gi-receiver,gi-receiver-limited,gi-response,tessellation-check,terrain-check,weather-check --frames 8 --out .shots/check-072
```

The cluster LOD pages need their own build and preparation, in the [benchmark README](../../bench/cluster-lod/README.md#gpu-runtime).

## Release qualification

To be filled from the qualification run at the release commit. No figure below has been measured yet.

| Check | Requirement | Result |
| --- | --- | --- |
| Release commit | Version field 0.7.2 | |
| Full Node suite, with the skinned Fox fixture, `ZORZA_TEST_PACK` and `bench/.vendor` | No failure, and none of the four tests above skipped | |
| TypeScript, cluster LOD project, architecture, shader corpus, error table | Clean | |
| Installed package | All checks of `check-package.ts` | |
| Packed tarball | Size of the 0.7.2 tarball, with the development copy, against 0.7.1's | |
| Startup bytes | At or below `tools/start-ceiling.json`; every increase over 0.7.1 explained | |
| GPU manifest, 300 intervals | All 146 runs of 83 cases, with GPU errors, late compiles and resource lifetimes captured | |
| Reference models | All 51 per backend against 0.7.1 | |
| Render workloads, cold load, 900-frame heap windows | As in the [plan](plan-0.7.2.md#release-evidence) | |
| Paired performance runs | Nine clean pairs with matched quality for any speed claim | |
| Private flight | Held times and moving footage around every cut, features on and off, both backends | |
| GI bake speed in the room scene | Warm bake at most 1.00 and first bake of a process at most 1.05 times the tree before the tracer change, answers unchanged | |
| Temporal view contrast | Rail contrast rises at 100%, 75% and 50% on both backends | |
| Linux CI | Every job green on the release commit | |

## Remaining release work

- Merge the items arriving before the release and extend this record and the release notes with their evidence.
- Bring the room scene's GI bake back to the speed before the tracer change, or decide between reverting the change and accepting its cost.
- Raise the thin-line contrast of temporal views below full scale.
- Return the 3D starts to their size at the previous snapshot, 366,507 and 232,579 B minified, by moving what the render core gained into lazily loaded modules.
- Decide whether the atmosphere's `budget` becomes the default, and whether the packer's messages keep their full text in the production files.
- Stability to confirm before release: `createTessellationController` and `CameraView.temporalScale` are public and carry no experimental tag in the code.
- Remove the earlier paged cluster LOD pilot and its old simplifier from the benchmark.
- Run the release qualification above and investigate the two first-attempt WebGPU discrepancies in the private flight.
