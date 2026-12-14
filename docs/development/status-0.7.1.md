# 0.7.1 verification record

[Release notes](release-notes-0.7.1.md) · [GPU guide](gpu-testing.md)

## Source and compatibility

The release uses the engine from [`5a8ea3ee`](https://github.com/Arkazzae/zorza.js/commit/5a8ea3eec939f58462a363a6f6091de23656aa45) on dev. [PR #40](https://github.com/Arkazzae/zorza.js/pull/40) includes the rendering work and the animation fixes from [PR #41](https://github.com/Arkazzae/zorza.js/pull/41). The full Node suite passed 2,337 tests with zero skips, including the three animation regression tests added after the rendering checks. All 24 package checks passed. Only `anim/graph.js` and `anim/clip.js` changed in the package after those rendering checks.

The rendering candidate was `489eb927` on `codex/071-rendering`, including dev through `f4210b82` and main through `61912afc`. Compare with `d5845865` (0.7.0). The earlier development build used runtime `e73a3d70` and Eclipse `47270d8`. The updated flight uses `84b09d0` and the installed local 0.7.1 tarball. Both flight revisions descend from `5dde4db`. The public demo keeps its pinned dependency. All public engine tests run independently of the private demo.

- **Integration.** Kept the input fixes, shader integer and naming checks, IK, UI handle growth, binary painter-order lookup and continuous collision detection fixes from dev. Resolved the package budget conflict using the tighter limits already met here. The source and lockfile use 0.7.1.
- **Defaults.** Existing packs, ordinary hook layouts and the single-grid call remain valid. Surface frames, hook GI, multiple regions, glass fade, fog lighting cadence and the submission queue are opt-in. The portable compiler and culling fixes apply automatically. Tessellation is a CPU preparation function. The frame loop adds no subdivision work.
- **Host.** Apple M5, 16 GiB, Metal, Chrome 158.0.8127.36, Node 26.13.0. Timing samples were collected during development. They do not meet the paired-run rule of the [performance gates](plan-0.7.0.md#performance-gates). There is no FPS, latency or cross-machine speed claim.

## Candidate checks

The local build at `489eb927` includes the shadow retry fix. An earlier failed or simultaneous scene load could reserve a feature index without creating its depth pipeline. Previously, that gap prevented later scenes from recording their own shadows. The planner now fills ready entries and retries gaps. The [standard](../../test/render/feature-word.test.ts) and [hooked](../../test/render/stretch-hooks.test.ts) tests cover both paths.

| Check | Result |
| --- | --- |
| TypeScript and architecture | Both passed |
| Node 26, with the local Fox animation pack | 2,334 passed, zero skipped |
| Offline shader validation | 15 WGSL modules and 15 linked GLSL ES programs |
| Chrome on Metal, 300 frame intervals per case | 139/139 across four disjoint groups, 41,700 intervals |
| Local npm tarball | 24/24 checks including Node, CLI, Vite and declaration consumers |
| 3D startup, minified, WebGPU / WebGL 2 | 366,940 B / 232,939 B |
| 2D startup, minified, WebGPU / WebGL 2 | 54,869 B / 49,299 B |

Both clean 300-frame passes (`37eac717` and `489eb927`) matched the case list exactly. The final pass had no reported GPU errors, exceptions or console errors. The pages exposing `stats.lateCompiles` reported zero. A first 2D shapes heap sample during concurrent builds exceeded the 8 B/frame threshold. Three isolated reruns each on dev and on the candidate measured 5.84 B/frame, with no change to the test or threshold. Use the render suite's separate warm heap traces to assess allocation. The initial 300-frame page deltas also contain fixture activity and warm-up. The [rendering review](https://github.com/Arkazzae/zorza.js/pull/40) tracks the separate 900-frame heap measurements for both renderers. Each capped window includes the benchmark workload and browser allocations. Inspect the cleanliness flags in the generated report before interpreting timing data.

```sh
# After preparing the quality models, use a pack containing a skinned model and clips.
ZORZA_TEST_PACK="$PWD/bench/.data/quality/Fox.bin" node --test --test-concurrency=3 "test/**/*.test.ts"
node tools/build.ts
node tools/gpu-pass.ts --frames 300 --out .shots/gpu-071
node tools/bench.ts --quick --suite render --engines zorza,zorza-webgl2 --out release071-render
```

The reference suite covered 51 models on WebGPU at `37e71baa` and WebGL 2 at `489eb927`. All 102 Zorza outputs remained byte-identical to the 0.7.0 baseline. See the digests and existing reference differences below.

### Fixed placements in Eclipse

Use `stretch: 'static'` when only initial placements need per-axis scale. Dynamic spawns in that mode still accept material overrides and use uniform scale. Use the mesh list or `true` for later nonuniform scale changes. The default WebGL 2 path retains its existing instancing batches. Editable scenes retain the full variant set. Fixed WebGPU placements can omit unreferenced variants automatically when no mesh requires dynamic stretch.

A clean Eclipse checkout used the installed 0.7.1 tarball and the candidate build switch. It passed 152 interactive checks across both renderers at DPR 1 and 2, with Chrome muted. For the image comparison, each renderer repeated the earlier tessellation run at the same 15 timestamps on Ultra at 1,920 × 804 with lightning and captions disabled. All 30 decoded RGB images were identical. The peak buffer, draw and triangle counts also matched.

| Peak prepared pipelines | Earlier development build | 0.7.1 candidate |
| --- | ---: | ---: |
| WebGPU | 301 | 169 |
| WebGL 2 | 145 | 98 |

These counts describe shader preparation. They do not measure frame time or GPU memory residency. The earlier disabled-feature controls below are a separate comparison with 0.7.0.

## Earlier development checks

- TypeScript and architecture checks passed. The validator checked 15 WGSL modules and compiled and linked 15 GLSL ES programs. The Node run at `6235d605` passed 2,328 tests with zero skips, including the independent visibility checks on both simulated backends.
- The initial 300-frame Chrome run at `1f1be16f` passed 131/132. The failing WebGPU low-tier displacement comparison had 11 differing pixels at a maximum of six codes. The same issue reproduced on stock 0.7.0. Matching the reference material's instance tint removed all 11, keeping the scene and four-code threshold intact. A 300-frame follow-up on the clean `e73a3d70` snapshot passed all 21 cases, including all seven additions and the corrected material.
- A clean eight-frame replay passed 138/139 and exposed a publication race in the streamed door fixture on WebGL 2. Forty synthetic ticks could expire before the handle existed. The test now waits for the intended placements and keeps its original minimum ticks and six assertions. Both renderers passed the 300-frame recheck and two more eight-frame replays at `6235d605`. The clean Chrome run at that revision passed **139/139** with eight frames per case across four groups. The combined list matched the complete test plan. The 300-frame rechecks above cover selected cases.
- Reference pictures at 1,280 × 960 used the same 51 models, three.js 0.187.0 and Babylon.js 9.38.0 on both runs. All 102 Zorza outputs were byte-identical to `d5845865`, with the WebGPU suite run at `1f1be16f` and WebGL 2 at `e73a3d70`. The 47 agreements, the `PotOfCoalsAnimationPointer` difference and disagreements between references for `DispersionTest`, `EnvironmentOrientation` and `EnvironmentSpecular` all predate these changes.
- The built package passed 24 installation, CLI, declarations and bundler checks. The ordinary 3D Vite starts measured 367,076 B on WebGPU and 233,163 B on WebGL 2 minified. The 2D starts measured 54,869 B and 49,299 B. The [startup ceilings](../../tools/start-ceiling.json) moved down. A separate local build labelled `0.7.1-dev.1` passed the same 24 checks. The updated package measurements appear above.

For each backend, take the SHA-256 of the concatenation of the 51 `zorza.png` files under the quality report's `shots` directory, sorted by relative path in Unicode code-point order. The baseline and candidate produced these digests.

| Renderer | SHA-256 |
| --- | --- |
| WebGPU | `0a91d251d1eada08a709277bcede645a3fcdd98fe95e3fc36055fefb4f02256a` |
| WebGL 2 | `8297c7cbdeb9cdee6e06ad632a0770f2b748a1da065781ee9da362b33a43b9e7` |

From a clean checkout with the model cache, pinned reference bundles and shader validators installed, run the [verification rules](../../ARCHITECTURE.md#11-verification-rules):

```sh
npm run typecheck
npm run check-architecture
npm test
node test/tools/validate-shaders.ts
node tools/build.ts
node tools/gpu-pass.ts
npm run bench -- quality
node tools/build-package.ts
node tools/check-package.ts
```

These additional commands isolate the high-risk changes. Use `--out` to keep separate GPU runs.

```sh
node --test test/asset/tessellate.test.ts test/render/hook-bounds.test.ts test/render/edit-statics.test.ts
node tools/build.ts
node tools/gpu-pass.ts --only material-shader-check,hook-render-check,stretch-hook-check,parallax-check,tessellation-check
node tools/gpu-pass.ts --only gi-room,gi-receiver,gi-receiver-limited,gi-crossing,gi-response
node tools/gpu-pass.ts --only refraction-check,weather-check,volume-light-check,views-check,screen-stack-check
node tools/gpu-pass.ts --only terrain-check,clock-check,profiler-check,profiler-no-timestamps
node tools/bench.ts --suite quality --zorza-backend webgpu --out quality-071-gpu
node tools/bench.ts --suite quality --zorza-backend webgl2 --out quality-071-gl
```

## Decisions by work area

### Materials and geometry

- **Stage compilation and bounds — include.** The [wind and gradient control](../../examples/hook-render-check/main.ts) passed 119 checks on each backend, including shadow and motion. The [stretch control](../../examples/stretch-hook-check/main.ts) passed 20 each. The independent [visibility reference](../../test/render/hook-bounds.test.ts) clips deformed triangles against six planes for 90 objects over 16 camera positions, six point-light faces and two cascades. It checks 12,960 object/view pairs per simulated backend. Both negative controls caught a deliberately missing displacement margin. In the flight, restoring native per-axis transforms and sharing wet scans saved 168,672 buffer bytes on WebGPU and WebGL 2. That also increased pipeline variants in this scene. The 1,280 × 536 controls counted 231 → 301 on WebGPU and 115 → 145 on WebGL 2. Inspect pipeline residency before switching a large existing world.
- **View frame and shared UV input — opt in.** [The material example](../../examples/parallax-check/main.ts) passed eight checks per backend. It exercises missing or zero height, simultaneous cameras and perspective and orthographic inputs. Keep masks, independent texture placements and incompatible instance layouts on their documented paths. The relief search, atlas padding, grazing and distance fades belong to the shader. The actual flight uses up to 12 steps, removes three map bindings per relief hook and no longer writes an estimated eye per camera. The [limits](../reference/api/engine-and-scene.md) remain 12 packed floats and at most eight named textures before backend binding limits.
- **Tessellation — include in geometry.** [Node coverage](../../test/asset/tessellate.test.ts) includes adaptive edge conformity, UV seams, hard normals, material ranges, malformed data, pinned ranges and a 131,072-triangle case. [Cross-sections](../../examples/tessellation-check/main.ts) passed five checks per backend. Use precomputed geometry where load time matters. Defer continuous camera-dependent remeshing, skinning and repair of pre-existing T-junctions.

### Indirect lighting

- **Receiver and regions — opt in.** The [room, receiver, crossing and response fixtures](../../bench/gi/README.md#weighted-grids-and-reusable-bakes) passed 13, 21, 8 and 11 checks respectively per backend. The limited WebGL 2 receiver passed 21. Two 4,032-probe regions were crossed at 23 positions. A stock receiver and an identity hook agreed. Query [grid support and allocation](../reference/api/gi.md#overlapping-regions) before relying on indirect light. Keep explicit atlas fallback on unsupported layouts.
- **Producer and bake — example only.** A scheduled update of 72 probes per frame removed the measured partition leak by frame two. All 702 probes matched a fresh bake after ten frames. The loaded bake and static atlas retained roughly 47 and 41 red codes on the occluded patch. Proxy geometry and wind can still disagree. The bake stores a source fingerprint and lives outside the pack. In Eclipse only the canyon uses the new hook receiver. The forest retains its existing atlas. No dynamic full-scene GI or new pack section is asserted.

### Water and weather

- **Refraction edge fade — opt in.** [Glass](../../examples/refraction-check/main.ts) passed 35 checks on each backend. Physical thickness remains independent of screen position. The flight drops its camera-following ramp, saving 16,380 texture bytes on both. Animated UVs on the glass normal map provide the tested flow input. Generic glass hooks, depth-derived thickness and unified foam sorting need separate coverage. Keep the existing animated film for those effects.
- **Local light cadence — opt in.** The [moving-light test](../../examples/volume-light-check/main.ts) passed 14 checks per backend against a 64-sample control. At half resolution and 24 samples, mean channel error for a point light fell from 21.46 to 0.16 on WebGPU and from 21.49 to 0.17 on WebGL 2. Check local-light cost and aliasing per field. The storm in the demo still uses authored flashes. The option supplies no local-light shadow map.
- **Mist, reflections and sky — keep the experiments.** [Weather controls](../../examples/weather-check/README.md) passed 26 checks per backend. Retain the volume option for travelling through spray and slices for short shafts. Retain the reflection texture where an extra view cannot justify its cost. Screen sampling loses offscreen objects. Keep the separate cloud deck and shared application weather parameters. Reconsider new renderer passes after matched-quality motion and cost measurements.

### Views and playback

- **Portal — include the limits and explicit cuts.** [View tests](../../examples/views-check/main.ts) passed 12 checks per backend. Prepared views preserve a continuous single-camera history. Call `cut` at discontinuities. The comparison flight uses the actual projection restricted to the portal plane, storing three homogeneous rows with the existing parameter budget. A zero limit keeps the single-camera fallback available.
- **Screen effects — example only.** [Screen composition and oblique projection](screens-0.7.1.md) passed 23 checks per backend. The separate WebGPU depth experiment measured 2.687 ms median and 5.177 ms p95 for a 4× depth resolve at 3,840 × 1,608. This excludes the output sample. Defer a public depth binding until the GL path, transparent coverage and resolve costs are justified.
- **Per-view history and quality — keep the example.** [The two-size comparison](../../examples/flight-check/README.md) found extra history storage and unstable thin details. Two display layers are only an approximation of a native HDR portal. Keep single-view TAA. For a tier change, a staged replacement allows cancellation but raises peak tracked residency. Reuse an existing renderer on a size-only switch where the view targets also fit. Both backends returned to zero tracked bytes after 18 destructions each. The private app still builds a replacement canvas for profile changes.
- **Pacing and measurements — opt in.** [Profiler](../../examples/profiler-check/README.md) passed ten checks in each of WebGPU, WebGPU without timers and WebGL 2. A 40-frame WebGPU window contained 39 fresh readings and one outstanding frame. Replaying the saved trace reproduced the 18 percentiles. Prepared view lists, missing timers and 3D WebGL 2 use unavailable GPU times. The profiler distinguishes wall, CPU and GPU intervals. The queue limits work in flight, with no measurement of presentation latency.
- **Playback — example only.** [Clock](../../examples/clock-check/README.md) rendered 2,112 frames per backend in the verification path and produced 4,224,000 stereo PCM frames at 48 kHz. The interactive test used one audio element for seeking, mute, pause, gain and loop. The synthetic track tests synchronisation. Eclipse's original score remains in the private app.

### Assets and cluster LOD

- **Preparation — retain the reproducible tool.** [Generated ridge](../../bench/terrain/README.md) records checksums, axes, colours, levels, load stages and tracked memory. All four source paths and the two recovery cases passed on the hardware. Raw mesh and colour used 1,213,200 transfer bytes, elevation and colour 554,522 and the packed and streamed forms 747,584. Generated data also reproduced the WebGPU mesh-row reuse bug. After [the fix](../../src/render/edit-statics.ts), the first and last high-detail frames had identical hashes on both renderers.
- **Cluster LOD — benchmark only.** The [shared-storage pilot](../../bench/cluster-lod/README.md) audited 1,920 selections and 82 distinct cuts including a second scene. On frame 29 the compact representation used 8 ranges versus 15 with separate node storage. The images agreed between those implementations, with up to 5 pixels of silhouette difference from the full mesh. Conventional LOD held full detail there. There is no matched-error win against it. The original Eclipse pilot remains application code. A full-size paired bottleneck study against independent object LOD is still needed before promoting cluster LOD, GPU selection, paging or an archive format.

### Cluster LOD in the original flight

Eclipse replayed 144 camera positions over 35.6–41.3 seconds at 1,920 × 804 for each backend and each of two paths. Compare the full terrain with the existing selector. Both paths keep the full set of buffers resident. The selector averaged 53.41 active clusters. The following counts are whole-scene medians except for the terrain triangle count, which is the mean.

| Metric | WebGPU full → selector | WebGL 2 full → selector |
| --- | ---: | ---: |
| Terrain triangles | 119,040 → 105,290 | 119,040 → 105,290 |
| Draw calls | 3,869.5 → 3,921.5 | 102 → 154 |
| Tracked buffers, bytes | 91,918,316 → 91,918,316 | 92,003,960 → 92,003,960 |
| CPU frame time, ms | 0.3 → 0.4 | 0.8 → 0.8 |

The main pass had the largest median among the measured WebGPU passes, 29.82 → 38.86 ms. GPU total was 34.28 → 45.52 ms across 81 and 82 distinct timer samples from the measured windows. The WebGL 2 flight had no GPU timing. Other GPU tests ran concurrently. This diagnostic establishes the trade-off in submitted work, about 11.6% fewer terrain triangles for 52 extra draws. It cannot establish an isolated timing difference. Keep the pilot optional until all four paths have comparable silhouette error and clean paired timings.

## Flight verification

These earlier checks used the development build. See [fixed placements](#fixed-placements-in-eclipse) for the latest comparison.

The private application ran against a generated local package. Fixed-time runs disabled lightning and kept the camera, grade, grain seed, backend and resolution fixed. The early comparison toggled scale, glass, grid receivers, shared UVs, GI, parallax and tessellation at seven times, then combined them at 17 times. This produced 132 captured frames across the two backends. Turning off the shared UV option also restores the original canyon lighting path.

| Final comparison | WebGPU | WebGL 2 |
| --- | ---: | ---: |
| 1,920 × 804 Ultra, captures with and without tessellation | 15 + 15 | 15 + 15 |
| Peak buffers without tessellation | 89,728,492 B | 89,815,612 B |
| Peak buffers with tessellation | 91,918,316 B | 92,003,960 B |
| Added by trunk models alone | 167,548 B | 167,548 B |
| Mean absolute channel difference at the crest, 31 s, 8-bit codes | 1.032 | 1.037 |
| 640 × 268 full motion, fixed 24 fps and restart | 2,112 frames | 2,112 frames |
| Interactive checks at DPR 1 and 2 | 76/76 | 76/76 |

The adapted geometry covers the beach, riverbed, travertine and two species of tree trunks. The first unbounded terrain trial cost about 27 MB extra. Limiting subdivision to the approach reduced the final combined increase to about 2.19 MB. Buffer counters exclude scratch allocations, decoded textures and browser surfaces. The held captures and both motion runs reported zero GPU errors and zero late compilations.

Chrome ran muted while the Web Audio clock and controls remained active. Tests included 4K, Ultra, High and Performance, pause, seek, gain, mute, uncapped playback and DPR changes without a resize event. The four interactive runs completed 415/415 queue submissions, at most two pending, with one audio download and one context per run. These checks cover playback behaviour. No subjective audio review or frame-rate qualification follows from them.

For a steady-state check, repeat a short oscillation through the waterfall at 640 × 268. Warm 750 frames and collect garbage before each measurement, then record three consecutive 300-frame windows. Keep the same camera phase at the ends. The heap continued to warm in the early windows. In the last window WebGPU went from 42,270,812 to 42,269,680 B and WebGL 2 from 41,781,588 to 41,780,456 B. Array backing storage was constant throughout each run at 117,762,609 B and 122,296,499 B respectively. No growth was observed in the final window. This checks retained heap at the observation points and cannot rule out short-lived allocations.

### Installed versions with the additions disabled

A separate run compared 0.7.0 with the installed `0.7.1-dev.1` tarball. Use the same application revision, the ordinary build without the candidate flag and `tessellation=0`. Twelve captures per renderer at 960 × 402 covered 2, 7, 9.2, 11.5, 14, 24, 31, 38.2, 47.8, 67.5 and 84 seconds, then restart. Ten of twelve WebGPU pictures were identical, with at most one code of difference in the other two. Nine of twelve WebGL 2 pictures were identical, with at most six codes in the other three. Whole-image mean absolute difference stayed below 0.0001 code in all captures. The held frames had identical shadow pass counts and identical buffer, texture and target counters between versions. No GPU errors or late compiles were reported.

| Peak counter | WebGPU 0.7.0 → candidate | WebGL 2 0.7.0 → candidate |
| --- | ---: | ---: |
| Shadow passes | 4 → 4 | 4 → 4 |
| Render targets, bytes | 195,447,931 → 195,447,931 | 162,296,988 → 162,296,988 |
| Prepared pipelines | 155 → 231 | 84 → 110 |
| Draw calls | 3,982 → 3,892 | 175 → 173 |
| Submitted triangles | 15,620,664 → 15,453,582 | 48,226,616 → 47,158,991 |

Per-instance bounds change visible work. Supporting stretched materials expands the [variants](../../src/render/forward-variants.ts) that are prepared when mesh layouts permit stretching. Measure compilation time and residency before shipping a large material library. The subsequent fixed-placement optimization and its own control are described above. These earlier counts used the original variant planner. These counters do not imply a performance win.

A second 640 × 268 check with the additions disabled warmed 1,050 frames before measuring 300. Array backing storage remained unchanged in all four cases. Change in retained JS heap for stock / candidate was +13,676 / +13,808 B on WebGPU and +13,808 / +13,360 B on WebGL 2.

For short-lived objects, the public [stock 3D control](../../bench/allocations/main.ts) ran on each tree with GPU timers off. After 600 warm-up frames, the 300-frame CDP sample at 512 B intervals attributed 292,328 / 303,216 B to engine stacks on WebGPU and 192,696 / 200,988 B on WebGL 2. All positive controls exceeded 1.4 MB. The largest two sites were `updateAmbient` and `recordFrame` in every profile. These are individual samples including collected allocations. This evidence does not establish zero allocations or a statistically significant version difference.

```sh
node --input-type=module -e "import {build} from './tools/build.ts'; await build({root:process.cwd(),outDir:'.shots/alloc-root',dirs:['src','shaders','bench/allocations','examples/lifecycle']})"
for backend in webgpu webgl2; do
  node tools/shot.ts --root .shots/alloc-root --page bench/allocations/index.html \
    --url-params "3d=1&backend=$backend" --mode plain --allocation-warmup 600 \
    --frames 300 --heap-sampling 512 > ".shots/alloc-$backend.json"
done
```

## Release boundary

This release keeps the public pack reader and the existing shading defaults. The opt-in features above can be reviewed independently. The [publish workflow](../../.github/workflows/publish.yml) runs on a matching version tag or by manual dispatch from main. Any performance claim requires new matched pairs, A/A noise limits and the target hardware declaration. Archive new results separately from the 0.7.0 qualification. No private captures or unreleased recordings are needed for the public checks.
