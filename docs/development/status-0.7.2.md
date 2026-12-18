# 0.7.2 implementation and checks

[Release notes](release-notes-0.7.2.md) · [0.7.1 baseline](status-0.7.1.md) · [Hardware procedure](gpu-testing.md)

**15 December 2026. Final candidate `38739c9f`.** It completed the [release qualification](#release-qualification). Its only failures were the four ASTC and ETC2 page runs, which the AMD adapter cannot sample and which passed on Apple M5 at `2796ba0d`. Other results belong to the revisions they name.

## What can be used today

| Area | Scope in the integration | What the checks need to establish |
| --- | --- | --- |
| [Packer](../reference/api/packer.md) | `buildPack` and the CLI read meshopt, Draco and Basis Universal inputs. They share per-input work and allocation limits. The CLI can encode BC, ETC2/EAC and ASTC variants in parallel. | Compare content with the CLI, verify stable output across thread counts, reject malformed or over-budget data and exercise supported and fallback texture paths on devices. |
| [GI](../reference/api/gi.md) | The CPU tracer uses a two-level hierarchy. Producers support relocation, sky, emission and bounces. Dynamic updates report changed ranges. Worker producers discard obsolete batches and retry failed work locally. | Check grid equivalence, stale-probe rejection, light leaks, uploads and worker teardown. Compare cold and warm room bakes with the pre-tracer implementation. |
| [Water and atmosphere](../reference/api/shaders-and-hooks.md#water-over-an-opaque-bed) | Water and other depth hooks use resolved opaque depth. The atmosphere shares an absolute timeline across fog and cloud fronts. The combined fixture isolates fronts and flashes and counts GPU objects during teardown. | Check depth orientation, subrects, reflection misses, foreground occlusion and light transport on both backends. Inspect motion and cuts alongside the controls. |
| [Temporal rendering](temporal-0.7.2.md) and glass | Each prepared temporal view has a history, with clamped reconstruction and unjittered view-target sampling. Rough glass builds mips from the rendered rectangle. | Measure rail contrast, temporal variance and disocclusion. Compare glass at 100%, 85%, 75% and 50%, including offset views. Repeat resize and teardown. |
| Materials, geometry and displacement | `zorzajs/materials` supplies portable hook presets. `zorzajs/geometry` adds paths, bevels, steps and extrusion along curves. The tessellation controller follows the latest projection and limits rebuilds. | Compare presets with independent samples, preserve the default extrusion bytes, and measure subdivision cost, allocations, delayed publication and seams on moving views. |
| [Cluster LOD](../../bench/cluster-lod/README.md) | Benchmark only. A quadric simplifier builds the hierarchy. WebGPU selects clusters and draws indirectly. WebGL 2 uses fixed cuts with a whole-view bound by default and a cheaper axis mode. | Check simplification at matched triangle counts, selection parity and fixed-cut error. Compare whole-view cuts with hand-built levels and report the extra work. |
| 2D and physics | Text, texture batching, picking, pointer routing, groups and masks are optional. Pose helpers bridge Y-up physics and 2D scenes. Joint, inertia and character fixes have replay and benchmark fixtures. | Verify shader variants, render order, hit parity, storage and allocations. Compare replay hashes across engines and run the added physics scenes through each applicable adapter. |

See the [measured GI and cluster LOD limits](#gi-and-cluster-lod), including how the proxy fraction changes with ray count.

## Startup bytes

The installed package at `d00fb4d7` met all four [startup limits](../../tools/start-ceiling.json) exactly. Vite 8.4.0 with Rolldown 1.3.4 produced the builds. Each pair gives minified bytes / Brotli bytes with chunk hashes zeroed. The last column gives the actual Brotli transfer size before hash normalization.

| Entry | 0.7.1 (`94ae80be`) | `d00fb4d7` and limit | Brotli as served |
| --- | ---: | ---: | ---: |
| WebGPU | 366,940 / 113,987 | 364,896 / 113,355 | 114,449 |
| WebGL 2 | 232,939 / 77,099 | 229,557 / 76,440 | 77,457 |
| 2D WebGPU | 54,869 / 19,868 | 53,322 / 19,826 | 19,924 |
| 2D WebGL 2 | 49,299 / 17,562 | 47,875 / 17,561 | 17,642 |

Both 3D starts are below the `9af929b0` targets of 366,507 and 232,579 minified bytes. `9854158c` lowered the 3D WebGL 2 ceiling after the screen-hook code moved out of the default path. Compare both byte counts without slack.

At `f052e825`, 3D WebGPU still started at 364,896 B minified. Normalized Brotli was 113,397 B, 42 B over the 113,355 B ceiling. The package check reported 54/54 under its former 0.2% allowance. `50dea9e0` enforces the exact ceiling. Applying it to the recorded results leaves 3/4 starts and 20/20 first-frame entries within their limits.

At `89f9761e`, moving one import in `src/render/views-webgpu.ts` restored the startup dependency order. The installed-package measurement at `10363b42` used identical `src` and `shaders` trees. It passed all four startup limits exactly and all 20 first-frame byte and import-round limits with the exact Brotli ceiling. 3D WebGPU returned to 364,896 B minified and 113,355 B normalized Brotli. This run passed 54/54 package checks. At `38739c9f` the package passed 55/55 checks with every startup and first-frame figure at its ceiling. The commit that sets the version to 0.7.2 changes one digit of the coded-error link, which moves the Brotli figures by 1 to 98 B. With the release owner's approval, that commit re-records the Brotli ceilings. The minified ceilings are unchanged.

### First frame

At `d00fb4d7` all 20 entries met the [limits on bytes and import rounds](../../tools/first-frame-ceiling.json). The installed-package fixture traces an ordinary scene, PNG, direct block uploads, TAA, a depth hook, a GI receiver, a plain pack, a pack with variants, a GI bake and a 2D sprite on each backend. An ordinary scene took three import rounds. Both plain and variant packs took four. The scan required GPU block upload code for direct block uploads and packs with variants and excluded it from plain packs. Display latency needs a separate measurement.

The [esbuild application](../../bench/results/060-size.md) has a separate target of at most ten files. With `d00fb4d7` and the measurement fix later integrated as `f703f6fd`, Apple M5 Chrome loaded 72 files for WebGPU and 68 for WebGL 2 through frame 30. Two runs agreed exactly. The corrected window counted a control import in frame 30 and excluded imports from a later timer and frame 31. On 15 December 2026 the release owner moved the file-count target to 0.8.0.

## Verification scope

The [earlier record](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/development/status-0.7.2.md#verification-scope) includes the interim failures, fixes and partial runs.

| Revision | Result and boundary |
| --- | --- |
| `631435d7`, Apple M5 | 162/162 GPU page runs passed. Some pages reported pending or skipped subchecks. The runner gained late-error detection in `3b3cd6e2`, after this run. |
| `cff36f83`, Linux AMD | Ten clean 900-frame heap windows covered five scenes on both backends at 1920 × 1080. Post-GC growth ranged from 19,488 to 86,608 bytes. One window per case cannot establish a leak. |
| `d00fb4d7`, [Linux CI](https://github.com/Arkazzae/zorza.js/actions/runs/49450584706) | 4/4 jobs passed. Node passed 3,354 tests and skipped 16. Chrome and Firefox each matched 539 replay digests from 17 scenes. The offline checks covered 22 WGSL modules and 24 linked GLSL ES programs. |
| `d00fb4d7`, Linux with the skinned Fox fixture | Node passed 3,364 of 3,370 tests with no failures. The six skipped tests passed in a separate 7/7 run with `--expose-gc`. Architecture found no violations in 1,625 files. |
| `d00fb4d7`, installed package | 54/54 checks passed. The package retained all 1,031 entry and name pairs from 0.7.1. A separate strict 0.7.1 consumer audit found [nine TypeScript diagnostics](release-notes-0.7.2.md#typescript-migration) for exhaustive format tables, outline readers and full test doubles or wrappers. |
| `d00fb4d7`, [generator](../guides/init.md) and [playground](https://github.com/Arkazzae/zorza.js/blob/d00fb4d7/docs/start/playground.md) | The six starters built with Vite in JS and TS (12/12) and passed 6/6 strict TS checks. Chrome on Apple M5 ran all seven offline examples in each language without external requests. Seven initial captures were blank. Retrying readback after readiness took up to 3.8 s. |
| `d00fb4d7`, AMD Radeon AI Pro R9700 | All 51 model PNG hashes per backend matched 0.7.1. Against three.js and Babylon.js each backend had 47 agreements, three reference disagreements and one Zorza difference (`PotOfCoalsAnimationPointer`). |
| `d00fb4d7` vs 0.7.1, Linux AMD | At 1920 × 1080 and 2560 × 1664, `static10k`, `instances100k`, `skinned200`, `lights500` and `static10k:merge=0` gave 40 clean uncapped launches across both versions and both backends. Cold load added eight clean launches. One repetition per case gives no speed verdict. These runs excluded the heap windows. |
| `88d9b79d`, focused checks | 79/79 tests passed across the builder, measurement tools, adapters and GI proxies. Architecture found no violations in 1,627 files. |
| `ffd8dc22`, integration | Type checking, build and architecture passed. The [2D JavaScript example](../guides/2d.md#draw-a-square-in-javascript) passed six Node checks per package with the published 0.7.1 and `d00fb4d7` modules. They exercised mouse and keyboard input with DOM and backend doubles. |

After `d00fb4d7`, `80fd7aaa` preserved Node warning delivery on builder import, `2f6d8f02` required matching image evidence before issuing a [cross-engine verdict](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host), and `88d9b79d` checked the Babylon.js and PlayCanvas adapters against pinned declarations. Through `ffd8dc22` the changes touched tools, benchmarks, tests and guides. The engine sources and shaders were unchanged.

The focused results below cover individual changes after `ffd8dc22`. `68780a90` strips comments from production velocity shaders. `66c4a959`, `1107c62d` and `e6c45427` specialize the [native WebGPU temporal texture path](release-notes-0.7.2.md#changes-for-existing-scenes). `faceb273` extends offline shader validation. `a26f44aa` changes the ASTC partition search. Earlier byte, timing and image results apply only to the revisions named.

### GI and cluster LOD

On AMD at `d00fb4d7` the focused GI and output run passed 10/10. Workers passed 7/7 checks per backend. The WebGPU, WebGL 2 and limited WebGL 2 receivers each passed 25/25. The limited path recovers sRGB8 values at 1:1 scale (`f20bffa5`). An earlier paired 1080p test measured extra output-pass time on both adapters. Full-frame cost remains unmeasured.

In the [702-probe room](../../bench/gi/README.md), five changes across three update modes at 128 and 192 rays per probe gave 30 transitions. All matched fresh irradiance, visibility and offset fields bit for bit after ten updates with a budget of 72 probes each. At 192 rays, the median paired wall-time ratios to the pre-tracer `7adbd62d` were 1.0413 for the first bake and 0.9603 warm, within the 1.05 and 1.00 limits. All 27 A/B pairs and 25 of 27 A/A pairs were clean. Both differences were below the A/A p90 noise of 7.40% and 5.81% respectively.

[Cluster LOD](../../bench/cluster-lod/README.md) remains a benchmark. On the R9700 at `d00fb4d7`, the WebGPU and TypeScript selectors agreed outside the 0.01% threshold band across 1,012,000 cluster decisions from 3,000 camera cases. The band accounted for 6,301 differences. At zero error, all 16 image comparisons matched the full mesh bit for bit.

- **WebGPU instance criteria.** At 1920 × 1080, 4× MSAA and a one-pixel threshold, 100 instances of a million-triangle mesh took 0.5242 ms median GPU time including culling, under half the full mesh's 8.8815 ms. Culling took 0.0556 ms against a 0.5 ms limit. The renderer issued one draw per bucket without waiting for a buffer map.
- **Other timings.** Discrete levels took 0.4959 ms on those instances. On a separate terrain, clusters took 0.1738 ms against 0.1992 ms for the full mesh, above half. Neither comparison is an instance criterion. Each scene had one timing run.
- **WebGL 2.** Whole-view cuts passed 52/52 checks. All 12 comparisons with hand-built levels met the image and time criteria. Eight matched triangle counts at every level. The other four included two unmatched levels on the ridge or tube. Across the eight matched comparisons, whole-view cuts used 0.857–1.601× the triangles and 0.966–1.086× the GPU time of the view-centre mode.
- **[GI proxies](../../bench/cluster-lod/proxy/README.md#choosing-a-fraction-at-256-rays).** On eight dense scenes, a cut error of 1/128 of mesh radius met the 0.5 sampling-error margin in 8/8 at 64 rays per probe and 4/8 at 256. At 256 rays, `fraction: 2 ** -9.5` (about 1/724) met it in 8/8. `83fd1ed2` added regression coverage. The 32,768-triangle budget covers the whole scene. Combining the 256-ray sphere, torus and tube would require 36,912 triangles before adding the room. If `coarsened` is true, rebalance or test the returned cut. New geometry and ray counts need their own sweep. Selection is manual and geometry streaming remains outside this cycle.

### Temporal flight and trails

At `b2e0a88e` against `1417913b`, the Apple flight matrix passed 11/12. At 3840 × 1608 and 100% scale, WebGPU rail variance rose from 12.3914 to 20.6648. That revision passed 114/114 page checks, with automated rail coverage limited to width 1920. At `ea86f04a`, the moving-light fixture still showed 10/255 of blue residue on red at frame eight.

On Apple M5, Chrome 158.0.8127.108 and Metal, the `9eab37c0` test build passed 12/12 rail comparisons across both backends, both widths and all three scales, plus 114/114 page checks. Its `src/render` and `shaders` trees match `a26f44aa` exactly. At 3840 × 1608 and 100% WebGPU scale, variance fell from 20.665 on `d00fb4d7` to 11.745, below the historical maximum of 12.391. Contrast fell from 71.207 to 64.508 and stayed above the historical minimum of 62.769.

Compared with `d00fb4d7`, all four WebGPU light-off and occluder-removal cases reduced the eight-frame trail sum, peak and last-frame residual. The sum fell by 1.3% to 39.2%, depending on the case. The four WebGL 2 controls gave identical values for all 12 measures. A residual trail can still be visible. On 15 December 2026 the release owner moved residual trails, the two-resolution flight and the moving-cut review to 0.8.0.

### Combined scene

The [moving portal review](../../examples/confluence-check/README.md#review-a-moving-portal-cut) at `d00fb4d7` covered 238 frames at 1920 × 1080. Each backend supplied 17 frames from −8 to +8 for the full scene and each of six controls, disabling bed displacement, GI, water, fronts, flash or the portal one at a time. Manual inspection of frames −1, 0 and +1 and the surrounding sequence showed the portal and its reflection switching from orange to blue in the same frame. The old colour was absent in subsequent frames. The separate [moving-light and occlusion checks](#release-qualification) can still show a residual trail. On 15 December 2026 the release owner moved residual trails and the repeat of this review to 0.8.0.

### Physics diagnostics

The [locked-hinge tests](../../test/physics/hinge-energy.test.ts) preserve cases 1397 and 392 from a seed-1 sweep of 1,500 pairs. The solver branch examined 1,421 pairs with locks over 600 steps. No corrected pair produced a non-finite result, violated its locks or exceeded the energy limit. Five earlier results were non-finite, leaving 1,416 comparable pairs. The worst final error among nine previously flagged cases was 0.00000470 in case 296.

Commit `77358218` restored cone limits with a reaction at the anchor after a ragdoll and six anchor cases failed at `9ae49cf0`. The [ragdoll diagnostic](../../bench/physics/README.md#coverage-checks-and-accuracy) compared `36ff8fd8` with `d00fb4d7` over 900 steps with 440 dynamic bodies. All six seeds had smaller swing and twist errors, larger peak anchor separation and deeper final overlap. The median peak anchor gap rose from 2.275 to 6.364 mm and the median deepest final overlap from 0.052 to 0.102 mm. No body went through the floor.

In a sphere diagnostic at `d00fb4d7` with the centre of mass displaced by ten million radii, the largest measured axial impulse response error was 5.52%. At a hundred million radii, some orientations gave a zero or reversed response. These observations depend on orientation and scale.

The physics branch passed 28 fixture tests. Seed-1 analyses completed all 24,000 steps across the 22 supported combinations below. No bodies were lost. Eight combinations are unsupported. These checks establish fixture coverage only.

| Adapter | Supported scenes |
| --- | --- |
| Zorza and Jolt | Terrain, triangle mesh, compound, ragdolls and character |
| Rapier and Rapier SIMD | Terrain, triangle mesh, compound and character |
| Havok | Terrain, triangle mesh and compound |
| cannon-es | Compound only |

### Texture encoding

The P45 reruns used the original 37 image and format profiles, the single-thread paths and the 3× limit on an AMD Ryzen 9 9900X. The runner verified the inputs before timing. ASTC uses KTX 4.4.2 as its time reference. The test build `86212e76` used `d00fb4d7` as the A/B baseline. Its `src/pack/astc.ts` is byte-identical to [the integrated file at `a26f44aa`](https://github.com/Arkazzae/zorza.js/blob/a26f44aa59bf362c9a94a461da85de67e85d34cc/src/pack/astc.ts).

| P45 time criterion | `b2e0a88e` | `ac7e26c4` | Rerun with the `a26f44aa` ASTC encoder |
| --- | --- | --- | --- |
| ETC2/EAC vs BC7/BC5 | 6/7 within 3×. Fur 512 RG11 was 3.50× BC5. | 7/7 within 3×. Fur 512 RG11 was the highest ratio at 2.84× BC5. | 7/7 within 3×. Fur 512 RG11 was the highest ratio at 2.83× BC5. |
| ASTC vs KTX, PSNR-matched preset | 12/30 within 3×. The highest ratio was 13.83× for UI at 6 × 6. | 13/30 within 3×, with 17 over. The highest ratio was 12.37× for UI at 6 × 6. | 12/30 within 3×, with 18 over. The highest ratio was 11.87× for UI at 6 × 6. |
| ASTC vs KTX, original fixed `medium` preset | 8/30 within 3×. | 8/30 within 3×, with 22 over. The highest ratio was 22.86× for the first normal map at 6 × 6. | 8/30 within 3×, with 22 over. The highest ratio was 23.26× for the first normal map at 8 × 8. |

At `ac7e26c4`, every ASTC profile received a verdict. With PSNR matching, leaf, UI, social, photo and grey with alpha exceeded 3× at every footprint. The 4 × 4 mosaic and 8 × 8 grey profiles also exceeded it. At fixed `medium`, 8/10, 7/10 and 7/10 profiles exceeded it at 4 × 4, 6 × 6 and 8 × 8 respectively.

Separate AMD A/B runs checked the optimizations against earlier Zorza encoders. The EAC RG11 change in `8031255b` matched the encoded bytes for 32 inputs and 241,904 blocks. The ASTC series through `ac7e26c4` preserved bytes across 14 tested block sizes. Across the 37 P45 profiles, output at `ac7e26c4` matched `8881166a` byte for byte.

Against `d00fb4d7`, all 30 ASTC profiles matched byte for byte. CPU time across 90 pairs was 61.511 s before and 57.659 s after. Across 88 quiet pairs it was 61.505 s before and 57.653 s after. Median CPU time fell in 27/30 profiles. UI at 6 × 6 had a median ratio of 0.93953× across three quiet pairs.

The KTX rerun classified every profile. Measured PSNR and preset selection matched `ac7e26c4`. The 6 × 6 icon moved from 1.43× to 5.63× as the short calibrated KTX time fell. The icon remained exact after decoding. On 15 December 2026 the release owner moved ASTC encoding time to 0.8.0.

## Release qualification

The final candidate is `38739c9f`. It ran with `tools/qualify-072.ts --steps build,gpu,quality,node --frames 300` on Linux x64 with an AMD Ryzen 9 9900X, an AMD Radeon AI PRO R9700 (RDNA 4, RADV), Chrome 158.0.8127.107 and Node v26.13.0. In the built code, the commit that sets the package version to 0.7.2 changes only the version in the coded-error link, so these results apply to it. The [focused temporal checks](#temporal-flight-and-trails) passed on the matching render trees.

| Check at `38739c9f` | Result |
| --- | --- |
| GPU case manifest | 166 runs of 94 cases at 300 frame intervals. WebGPU passed 77/79, WebGL 2 75/77 and automatic backend selection 10/10. The four failures are `compressed-astc` and `compressed-etc2` on both backends. Each page reported that the device lacks `texture-compression-astc` or `texture-compression-etc2` on WebGPU, or `WEBGL_compressed_texture_astc` or `WEBGL_compressed_texture_etc` on WebGL 2. The Radeon does not sample those formats. |
| ASTC and ETC2 on Apple M5 | At `2796ba0d` the same four runs passed 4/4 on Apple M5 (Metal 3, with WebGL 2 through ANGLE on Metal) in Chrome 159.0.8154.59. Each ran 300 frames with no GPU errors and sampled its format natively, with no fallback. The 14 inputs that `bench/gen/compressed-check.ts` generates for these pages hash identically at `2796ba0d` and `38739c9f`, and no renderer, example or shader file changed between the two. |
| Reference models | All 51 pictures per backend. Against three.js and Babylon.js each backend had 47 agreements, three reference disagreements (`DispersionTest`, `EnvironmentSpecular` and `EnvironmentOrientation`) and one Zorza difference (`PotOfCoalsAnimationPointer`, [planned for 0.8.0](plan-0.8.0.md#6-the-last-reference-model-that-differs)). The RGB hash of every Zorza picture on both backends matched the 0.7.1 run on the same Radeon, 102 of 102. The combined digests differ from the 0.7.1 Apple digests only because the hardware differs. |
| Node with the skinned Fox pack | 3,448 tests in 490 files: 3,442 passed, none failed and 6 skipped. The six skipped tests are the record checks that need `--expose-gc`. |
| Source and package | Type checking, the architecture check, the error-code table and the full `npm test` passed. `npm test` ran 3,448 tests: 3,441 passed, none failed and 7 skipped. The package passed 55/55 checks with every figure at its ceiling, before the version commit re-recorded the [Brotli ceilings](#startup-bytes). Only CI validates shaders, as this machine has no Naga or glslang. |
| Pack pages | After the pack worker review fixes, `pack-in-browser-check`, `pack-worker-check` and `pack-worker-check-origin` passed 3/3 on the same machine, each at 300 frames with no GPU errors. |
| Hosted CI | The [push](https://github.com/Arkazzae/zorza.js/actions/runs/49656911626) and [pull-request](https://github.com/Arkazzae/zorza.js/actions/runs/49656922961) runs passed all four jobs. The pull-request browser smoke job passed on its third attempt, after Chrome twice failed to start on the hosted runner ([planned for 0.8.0](plan-0.8.0.md#17-chromes-start-on-the-hosted-runner)). |
| Pack workers | Two independent adversarial reviews examined the pack workers. The second, at `38739c9f`, found nothing that blocks the release. Its five robustness findings (four need a misbehaving worker or a fake port; one is an input whose fields are inherited or getters, which `buildPack` accepts and the pool refuses) are [planned for 0.8.0](plan-0.8.0.md#15-pack-workers-that-fail-or-drip). Worker packs matched `buildPack` byte for byte for BC, ETC2, all 14 ASTC footprints, mixed families, KTX2 variants and the redo path. |

On 15 December 2026 the release owner moved the [two-resolution temporal flight](temporal-0.7.2.md#reproducing-the-comparison), the [GI room check](#gi-and-cluster-lod), the [combined-scene moving-cut review](#combined-scene) and the quiet-machine performance comparison of the five render workloads, cold load and 900-frame heap windows to 0.8.0. Their criteria are in the [0.8.0 plan](plan-0.8.0.md#11-checks-carried-from-072). 0.7.2 makes no speed claim.

On 17 December 2026 the owner shortened these checks to one short run, and 0.8.0 derives no speed claim from them ([section 11](plan-0.8.0.md#11-checks-carried-from-072)).

On 15 December 2026 the release owner moved residual trails, ASTC encoding time, the esbuild file-count target, phone tests and Safari browser replays, and clear coat with glass on one material to 0.8.0. In 0.7.2 they are [known limits](release-notes-0.7.2.md#experimental-and-known-limits), not release conditions.

The AMD adapter tested at `bda9eada` lacked native ASTC and ETC2. BC and fallback images worked. Mac codec checks passed 8/8 at `b2e0a88e`. No phone test or Safari browser replay result is recorded. Both moved to 0.8.0. The JavaScriptCore shell on macOS and Node each matched all 539 digests from 17 scenes at `d00fb4d7`.

Run the source and installed-consumer checks from the same clean candidate. Record the commit, tool versions, hardware and skipped tests. The shader check needs Naga and the GLSL ES validator. A standalone `npm test` can skip fixture-dependent cases.

```sh
npm run typecheck
node_modules/.bin/tsc -p bench/cluster-lod
node tools/check-architecture.ts
node tools/error-codes.ts --check
node test/tools/validate-shaders.ts
npm test
node tools/build-package.ts
node tools/check-package.ts --out .shots/package-072
```

Plan the hardware run with `node tools/qualify-072.ts --dry-run`. The wrapper below uses `bench/.models` and `bench/.vendor`, copying missing inputs from `QUALIFY_DATA` when supplied or fetching them otherwise. The reference stage prepares the skinned Fox pack for the Node stage.

```sh
sh bench/qualify-072.sh --steps build,gpu,quality,node --frames 300 --out .shots/qualify-072
```

Keep the output directory and its `summary.json` and `summary.md`. Use `--resume` with the same revision, Chrome version, frame count and group plan. Preserve `steps.json` with the reports and inspect failures even when the runner exits successfully. At `d00fb4d7` the [manifest](../../tools/gpu-pass-cases.ts) planned 91 cases and 162 runs (78 WebGPU, 76 WebGL 2 and 8 automatic), including `gi-worker-check` on both backends. At `38739c9f` it planned 94 cases and 166 runs (79 WebGPU, 77 WebGL 2 and 10 automatic). Count it again for each candidate.

For a matched comparison, run the following in both the 0.7.1 checkout and the candidate with the same hardware, Chrome, vendors and assets. Keep the original Apple M5 and Metal archive separate from the h3 results.

```sh
for backend in webgpu webgl2; do
  node tools/bench.ts --suite quality --zorza-backend "$backend" --out "ref-$backend"
done
```

Compare all 51 successful Zorza images per backend by model name and `engines.zorza.hash` in each `bench/.runs/ref-<backend>/quality/report.json`. Inspect any changed images and verify both reference engines rendered. The `--previous` option compares the two reference engines only. The 1920-wide temporal rail test uses Apple thresholds. The comparison of contrast and variance against `1417913b` at both widths moved to 0.8.0 with the checks listed after the record above.
