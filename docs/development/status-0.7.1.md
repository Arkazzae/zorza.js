# 0.7.1 verification record

[Release notes](release-notes-0.7.1.md) · [GPU guide](gpu-testing.md)

## Source and compatibility

The release uses the engine from [`5a8ea3ee`](https://github.com/Arkazzae/zorza.js/commit/5a8ea3eec939f58462a363a6f6091de23656aa45) on dev. [PR #40](https://github.com/Arkazzae/zorza.js/pull/40) includes the rendering work and the animation fixes from [PR #41](https://github.com/Arkazzae/zorza.js/pull/41). The full Node suite passed 2,337 tests with zero skips, including the three animation regression tests added after the rendering checks. All 24 package checks passed. Only `anim/graph.js` and `anim/clip.js` changed in the package after those rendering checks.

The rendering candidate was `489eb927`, including dev through `f4210b82` and main through `61912afc`. Compare with `d5845865` (0.7.0). The earlier development build used runtime `e73a3d70`.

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

- **Stage compilation and bounds — include.** The [wind and gradient control](../../examples/hook-render-check/main.ts) passed 119 checks on each backend, including shadow and motion. The [stretch control](../../examples/stretch-hook-check/main.ts) passed 20 each. The independent [visibility reference](../../test/render/hook-bounds.test.ts) clips deformed triangles against six planes for 90 objects over 16 camera positions, six point-light faces and two cascades. It checks 12,960 object/view pairs per simulated backend. Both negative controls caught a deliberately missing displacement margin. Per-axis stretch draws through mirror and cofactor-normal twin pipelines, so it adds pipeline variants; inspect pipeline residency before switching a large existing world. With `stretch: 'static'`, fixed placements prune the variants no placement can reach, as the [stretch test](../../test/render/stretch-hooks.test.ts) checks.
- **View frame and shared UV input — opt in.** [The material example](../../examples/parallax-check/main.ts) passed eight checks per backend. It exercises missing or zero height, simultaneous cameras and perspective and orthographic inputs. Keep masks, independent texture placements and incompatible instance layouts on their documented paths. The relief search, atlas padding, grazing and distance fades belong to the shader. The [limits](../reference/api/shaders-and-hooks.md#portable-shader-hooks) remain 12 packed floats and at most eight named textures before backend binding limits.
- **Tessellation — include in geometry.** [Node coverage](../../test/asset/tessellate.test.ts) includes adaptive edge conformity, UV seams, hard normals, material ranges, malformed data, pinned ranges and a 131,072-triangle case. [Cross-sections](../../examples/tessellation-check/main.ts) passed five checks per backend. Use precomputed geometry where load time matters. Defer continuous camera-dependent remeshing, skinning and repair of pre-existing T-junctions.

### Indirect lighting

- **Receiver and regions — opt in.** The [room, receiver, crossing and response fixtures](../../bench/gi/README.md#weighted-grids-and-reusable-bakes) passed 13, 21, 8 and 11 checks respectively per backend. The limited WebGL 2 receiver passed 21. Two 4,032-probe regions were crossed at 23 positions. A stock receiver and an identity hook agreed. Query [grid support and allocation](../reference/api/gi.md#overlapping-regions) before relying on indirect light. Keep explicit atlas fallback on unsupported layouts.
- **Producer and bake — example only.** A scheduled update of 72 probes per frame removed the measured partition leak by frame two. All 702 probes matched a fresh bake after ten frames. The loaded bake and static atlas retained roughly 47 and 41 red codes on the occluded patch. Proxy geometry and wind can still disagree. The bake stores a source fingerprint and lives outside the pack. No dynamic full-scene GI or new pack section is asserted.

### Water and weather

- **Refraction edge fade — opt in.** [Glass](../../examples/refraction-check/main.ts) passed 35 checks on each backend. Physical thickness remains independent of screen position. Animated UVs on the glass normal map provide the tested flow input. Generic glass hooks, depth-derived thickness and unified foam sorting need separate coverage. Keep the existing animated film for those effects.
- **Local light cadence — opt in.** The [moving-light test](../../examples/volume-light-check/main.ts) passed 14 checks per backend against a 64-sample control. At half resolution and 24 samples, mean channel error for a point light fell from 21.46 to 0.16 on WebGPU and from 21.49 to 0.17 on WebGL 2. Check local-light cost and aliasing per field. The option supplies no local-light shadow map.
- **Mist, reflections and sky — keep the experiments.** [Weather controls](../../examples/weather-check/README.md) passed 26 checks per backend. Retain the volume option for travelling through spray and slices for short shafts. Retain the reflection texture where an extra view cannot justify its cost. Screen sampling loses offscreen objects. Keep the separate cloud deck and shared application weather parameters. Reconsider new renderer passes after matched-quality motion and cost measurements.

### Views and playback

- **Portal — include the limits and explicit cuts.** [View tests](../../examples/views-check/main.ts) passed 12 checks per backend. Prepared views preserve a continuous single-camera history. Call `cut` at discontinuities. The [plane helper](../../examples/screen-stack-check/plane.ts) keeps a portal's projected corner and basis as three homogeneous rows within the existing parameter budget. A zero limit keeps the single-camera fallback available.
- **Screen effects — example only.** [Screen composition and oblique projection](screens-0.7.1.md) passed 23 checks per backend. The separate WebGPU depth experiment measured 2.687 ms median and 5.177 ms p95 for a 4× depth resolve at 3,840 × 1,608. This excludes the output sample. Defer a public depth binding until the GL path, transparent coverage and resolve costs are justified.
- **Per-view history and quality — keep the example.** [The two-size comparison](../../examples/flight-check/README.md) found extra history storage and unstable thin details. Two display layers are only an approximation of a native HDR portal. Keep single-view TAA. For a tier change, a staged replacement allows cancellation but raises peak tracked residency. Reuse an existing renderer on a size-only switch where the view targets also fit. Both backends returned to zero tracked bytes after 18 destructions each.
- **Pacing and measurements — opt in.** [Profiler](../../examples/profiler-check/README.md) passed ten checks in each of WebGPU, WebGPU without timers and WebGL 2. A 40-frame WebGPU window contained 39 fresh readings and one outstanding frame. Replaying the saved trace reproduced the 18 percentiles. Prepared view lists, missing timers and 3D WebGL 2 use unavailable GPU times. The profiler distinguishes wall, CPU and GPU intervals. The queue limits work in flight, with no measurement of presentation latency.
- **Playback — example only.** [Clock](../../examples/clock-check/README.md) rendered 2,112 frames per backend in the verification path and produced 4,224,000 stereo PCM frames at 48 kHz. The interactive test used one audio element for seeking, mute, pause, gain and loop. The synthetic track tests synchronisation.

### Assets and cluster LOD

- **Preparation — retain the reproducible tool.** [Generated ridge](../../bench/terrain/README.md) records checksums, axes, colours, levels, load stages and tracked memory. All four source paths and the two recovery cases passed on the hardware. Raw mesh and colour used 1,213,200 transfer bytes, elevation and colour 554,522 and the packed and streamed forms 747,584. Generated data also reproduced the WebGPU mesh-row reuse bug. After [the fix](../../src/render/edit-statics.ts), the first and last high-detail frames had identical hashes on both renderers.
- **Cluster LOD — benchmark only.** The [shared-storage pilot](../../bench/cluster-lod/README.md) audited 1,920 selections and 82 distinct cuts including a second scene. On frame 29 the compact representation used 8 ranges versus 15 with separate node storage. The images agreed between those implementations, with up to 5 pixels of silhouette difference from the full mesh. Conventional LOD held full detail there. There is no matched-error win against it. A full-size paired bottleneck study against independent object LOD is still needed before promoting cluster LOD, GPU selection, paging or an archive format.

## Allocation samples

For short-lived objects, the public [stock 3D control](../../bench/allocations/main.ts) ran on 0.7.0 and on the candidate with GPU timers off. After 600 warm-up frames, the 300-frame CDP sample at 512 B intervals attributed 292,328 / 303,216 B to engine stacks on WebGPU and 192,696 / 200,988 B on WebGL 2. All positive controls exceeded 1.4 MB. The largest two sites were `updateAmbient` and `recordFrame` in every profile. These are individual samples including collected allocations. This evidence does not establish zero allocations or a statistically significant version difference.

```sh
node --input-type=module -e "import {build} from './tools/build.ts'; await build({root:process.cwd(),outDir:'.shots/alloc-root',dirs:['src','shaders','bench/allocations','examples/lifecycle']})"
for backend in webgpu webgl2; do
  node tools/shot.ts --root .shots/alloc-root --page bench/allocations/index.html \
    --url-params "3d=1&backend=$backend" --mode plain --allocation-warmup 600 \
    --frames 300 --heap-sampling 512 > ".shots/alloc-$backend.json"
done
```

## Release boundary

This release keeps the public pack reader and the existing shading defaults. The opt-in features above can be reviewed independently. The [publish workflow](../../.github/workflows/publish.yml) runs on a matching version tag or by manual dispatch from main. Any performance claim requires new matched pairs, A/A noise limits and the target hardware declaration. Archive new results separately from the 0.7.0 qualification. The public checks need no captures or recordings from outside the repository.
