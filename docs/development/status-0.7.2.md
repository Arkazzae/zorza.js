# 0.7.2 implementation and checks

[Release notes](release-notes-0.7.2.md) · [Integration record](state-0.7.2.md) · [Plan](plan-0.7.2.md) · [0.7.1 baseline](status-0.7.1.md) · [Hardware procedure](gpu-testing.md)

**15 December 2026. Working tree at `fbadc1ff140919535682d7a5016918a68841b486`.** The package still declares 0.7.1. The release decision is pending. Results belong to the named revisions. See the [release requirements](plan-0.7.2.md#release-evidence) for the final candidate.

## What can be used today

| Area | Scope in the integration | What the checks need to establish |
| --- | --- | --- |
| [Packer](../reference/api/pack.md) | `buildPack` and the CLI read meshopt, Draco and Basis Universal inputs. They share per-input work and allocation limits. The CLI can encode BC, ETC2/EAC and ASTC variants in parallel. | Compare content with the CLI, verify stable output across thread counts, reject malformed or over-budget data and exercise supported and fallback texture paths on devices. |
| [GI](../reference/api/gi.md) | The CPU tracer uses a two-level hierarchy. Producers support relocation, sky, emission and bounces. Dynamic updates report changed ranges. Worker producers discard obsolete batches and retry failed work locally. | Check grid equivalence, stale-probe rejection, light leaks, uploads and worker teardown. Compare cold and warm room bakes with the pre-tracer implementation. |
| [Water and atmosphere](../reference/api/engine-and-scene.md#water-over-an-opaque-bed) | Water and other depth hooks use resolved opaque depth. The atmosphere shares an absolute timeline across fog and cloud fronts. The combined fixture isolates fronts and flashes and counts GPU objects during teardown. | Check depth orientation, subrects, reflection misses, foreground occlusion and light transport on both backends. Inspect motion and cuts alongside the controls. |
| [Temporal rendering](temporal-0.7.2.md) and glass | Each prepared temporal view has a history, with clamped reconstruction and unjittered view-target sampling. Rough glass builds mips from the rendered rectangle. | Measure rail contrast, temporal variance and disocclusion. Compare glass at 100%, 85%, 75% and 50%, including offset views. Repeat resize and teardown. |
| Materials, geometry and displacement | `zorzajs/materials` supplies portable hook presets. `zorzajs/geometry` adds paths, bevels, steps and extrusion along curves. The tessellation controller follows the latest projection and limits rebuilds. | Compare presets with independent samples, preserve the default extrusion bytes, and measure subdivision cost, allocations, delayed publication and seams on moving views. |
| [Cluster LOD](../../bench/cluster-lod/README.md) | Benchmark only. A quadric simplifier builds the hierarchy. WebGPU selects clusters and draws indirectly. WebGL 2 uses fixed cuts with a whole-view bound by default and a cheaper axis mode. | Check simplification at matched triangle counts, selection parity and fixed-cut error. Compare whole-view cuts with hand-built levels and report the extra work. |
| 2D and physics | Text, texture batching, picking, pointer routing, groups and masks are optional. Pose helpers bridge Y-up physics and 2D scenes. Joint, inertia and character fixes have replay and benchmark fixtures. | Verify shader variants, render order, hit parity, storage and allocations. Compare replay hashes across engines and run the added physics scenes through each applicable adapter. |

The [GI proxy experiment](../../bench/cluster-lod/proxy/README.md) chose a cut error of 1/128 of mesh radius on eight fixtures at 64 rays per probe. That cut exceeded the sampling-error bound on the four-cell sphere at 256 rays. Keep the ray count with any comparison. The index-paging pilot was removed. Geometry streaming remains outside this cycle.

## Startup bytes

Each cell gives minified bytes / Brotli bytes for the installed package with Vite 8.4.0 and Rolldown 1.3.4. The Brotli comparison zeroes chunk hashes. The measurements at `9ae49cf0`, `a8fdcc54` and `57af1c49` agree. Commit `852d20b8` set the [startup limits](../../tools/start-ceiling.json) to the values measured at `a8fdcc54`.

| Entry | 0.7.1 (`94ae80be`) | Measured at `832bf4ab` | Limit at `852d20b8` |
| --- | ---: | ---: | ---: |
| WebGPU | 366,940 / 113,987 | 364,827 / 113,305 | 364,896 / 113,355 |
| WebGL 2 | 232,939 / 77,099 | 230,493 / 76,460 | 230,493 / 76,460 |
| 2D WebGPU | 54,869 / 19,868 | 53,322 / 19,826 | 53,322 / 19,826 |
| 2D WebGL 2 | 49,299 / 17,562 | 47,875 / 17,561 | 47,875 / 17,561 |

Both 3D starts at `a8fdcc54` were below the `9af929b0` targets of 366,507 and 232,579 minified bytes. Compare the final measurements with both limits without slack, including Brotli.

### First frame

Commit `852d20b8` also set [first-frame limits](../../tools/first-frame-ceiling.json) on minified bytes, Brotli bytes and import rounds for ten workloads per backend. The installed-package fixture traces an ordinary scene, PNG, direct block uploads, TAA, a depth hook, a GI receiver, a plain pack, a pack with variants, a GI bake and a 2D sprite. The trace measures module loading. Display latency requires a separate run.

The macOS run at `57af1c49` matched all 20 first-frame entries exactly on all three measures.

At `9ae49cf0` an ordinary scene took three import rounds and 26 files on WebGPU or 28 on WebGL 2. A plain pack took four rounds and 27 or 29 files. A pack with variants took four rounds and 28 or 30 files. Scan controls distinguish metadata naming block formats from actual GPU upload modules. They require those modules for direct block uploads and packs with variants and exclude them from plain packs.

## Verification scope

| Revision | Result and boundary |
| --- | --- |
| `4e87df8b` | Earlier Node run with 2,630 passes, one skip and no failures. Type checking, architecture (1,410 files) and the 30 package checks passed. |
| `643df388` | The pre-whole-view checkpoint passed the two TypeScript checks, architecture (1,438 files), error table, shader validation and 30 package checks. The 3D starts measured 364,391 / 113,197 and 230,473 / 76,515 bytes. The whole-view changes followed this run. |
| `c8b72c66` | Both TypeScript projects and the cluster LOD project checked clean. Architecture found no violation in 1,580 files. The installed package passed 53 checks. Of 3,220 Node tests, 3,213 passed, six GC tests were skipped and the error table was stale. The six passed separately with `--expose-gc`. The table was regenerated in `3f6b188c`. |
| `c8b72c66`, focused GPU run | 31 of 32 runs passed. The WebGPU matcap check at 10 km failed. The comparison changed in `8d380b9e` to sample the same shaded fragment. |
| `9683a0d9`, macOS | Eight targeted texture runs passed across ASTC, ETC2, BC and fallback cases. Device support still needs separate checks. |
| `8d380b9e`, AMD | Worker GI passed 7 of 7 checks and 2D features passed 9 of 9 on each backend. Matcap failed on both backends. |
| `832bf4ab`, AMD | Eight focused runs passed. Each backend passed 18 material preset checks, 34 weather checks, seven GI worker checks and ten 2D feature checks. The corrected matcap reference samples the analytical ramp with bilinear filtering. |
| `832bf4ab`, package and shaders | All 53 installed-package checks passed. Offline validation covered 22 WGSL modules and compiled and linked 24 GLSL ES programs. |
| `832bf4ab`, replay | Node 26.13.0 matched the recorded data. After an Xauthority startup failure, Chrome 158.0.8127.107 matched all 539 digests from 17 scenes. This comparison covers those two engines only. |
| `9ae49cf0`, h3 | Of 3,264 Node tests, 3,251 passed, seven physics tests failed and six GC tests were skipped. The six passed separately with `--expose-gc`. Architecture reported zero violations in 1,588 files. All 53 installed-package checks passed. Shader validation covered 22 WGSL modules and 24 linked GLSL ES programs. |
| `9ae49cf0`, focused GPU | All 16 runs on h3 passed across WebGPU and WebGL 2. They covered 2D features, material presets, weather, the combined scene, temporal flight, views, TAA and worker GI. |
| `9ae49cf0` vs `94ae80be`, h3 | All 51 Zorza WebGPU image hashes matched by model on Linux, AMD Radeon AI Pro R9700 and Chrome 158.0.8127.107. The corresponding WebGL 2 comparison was unavailable at this checkpoint. |
| `77a05ab2` | All 56 focused tests passed. The [motion fixture](../../examples/confluence-check/README.md) captures the portal cut with six controls on both backends. |
| `a8fdcc54` | All 53 installed-package checks passed. The measured startup and first-frame sizes informed the limits added in `852d20b8`. |
| `77358218` | All 59 focused tests passed, including text recovery, temporal allocations and the seven physics regressions. Offline validation covered 22 WGSL modules and 24 linked GLSL ES programs. Node 26.13.0 matched the replay records and Chrome 158.0.8127.108 matched all 539 digests from 17 scenes. |
| `57af1c49`, macOS, Node 26.13.0 | With the Fox pack and vendor fixtures, 3,277 of 3,283 tests passed and none failed. The six skipped retention tests passed in a separate run with `--expose-gc`. The suite exercised allocations with active cone limits and passed all seven tests that failed at `9ae49cf0`. |
| `57af1c49`, macOS, source | Both TypeScript projects and `bench/cluster-lod` passed type checking. Architecture reported zero violations across 1,598 files and 9,017 imports. The diagnostic codes matched the reference table. |
| `57af1c49`, macOS, package and shaders | All 53 installed-package checks passed. The tarball contained 1,574 files and measured 2,858,633 bytes packed and 14,016,847 bytes unpacked. Offline shader checks validated 22 WGSL modules and compiled and linked 24 GLSL ES programs. |
| `57af1c49`, [Linux CI](https://github.com/Arkazzae/zorza.js/actions/runs/49419030712/job/152114234248) | Node 26.13.1 matched the recorded replays. Chrome 158.0.8127.88 and Firefox 161.0 each matched all 539 digests across 17 scenes. Safari was not run. On software renderers, Chrome passed 7/7 smoke tests and Firefox passed 7/7 WebGPU tests and 1/1 WebGL 2 test (`2d-check`). The [full workflow](https://github.com/Arkazzae/zorza.js/actions/runs/49419030712) passed. |
| `4c3f61b9`, benchmark tooling | The [runner](../../bench/render.md#cross-engine-comparison-on-a-shared-linux-host) probes each WebGL row at startup and on resume. Each timed launch checks its own renderer. Tests used a recorded h3 renderer description and dry runs. A live h3 run with the new profile is still required. |
| `4c3f61b9`, macOS | Node passed 3,282 tests with no failures. The six skipped tests passed separately with `--expose-gc`. Three TypeScript projects passed and architecture found no violations in 1,599 files. All 53 package checks passed. The tarball was byte-identical to `57af1c49`. |
| `4c3f61b9`, Metal | The combined digest of 51 WebGPU images matched 0.7.1. All six runs of 2D features, worker GI and Confluence passed across WebGPU and WebGL 2. |
| `06d6f639`, [CI](https://github.com/Arkazzae/zorza.js/actions/runs/49422834387) | The full workflow passed. In a separate Mac test the corrected TAA bindings passed 22/22 checks. Reversing motion in WGSL failed four checks. |
| `567b3dab`, hook fixture | In paired trials, warming the readback context eliminated the uninitialized `SharedImage` warning, with 2/3 runs passing both before and after the change. On the integrated revision, 3/3 fresh Mac launches passed with one-minute load averages of 3.78–4.17 at launch. Consistently meeting the 16.67 ms first-frame limit under load remains an open issue. |
| `631435d7`, Apple M5 | 162/162 GPU page runs passed (78 WebGPU, 76 WebGL 2, eight automatic). Some pages reported pending or skipped subchecks. Both combined digests from 51 model PNGs per backend matched 0.7.1. |
| `8881166a`, [Linux CI](https://github.com/Arkazzae/zorza.js/actions/runs/49439628906) | 4/4 jobs and 53/53 installed-package checks passed. Node reported 3,313 passes and 16 skips. Chrome and Firefox each matched 539 replay digests across 17 scenes. A separate Linux run covered the 16 skipped checks. |
| `8881166a`, macOS reference suite | The 51 model PNGs on each backend again matched 0.7.1 by combined digest. Against three.js and Babylon.js, each backend recorded 47 agreements, three disagreements between the references and one Zorza difference (`PotOfCoalsAnimationPointer`). The earlier full GPU manifest belongs to `631435d7`. |
| `b261c425` and `38f55cad` | Two adapter tests covered effective MSAA reporting and the WebGL sample cap. The plain JavaScript cube passed four Chrome smoke runs across WebGPU and WebGL 2, with a Vite installed-package build and a single-file esbuild build. |
| `3b3cd6e2`, [Linux CI](https://github.com/Arkazzae/zorza.js/actions/runs/49443256258) | 4/4 jobs and 53/53 installed-package checks passed. A separate control triggered a real late GPU validation error and the revised runner exited with status 1. Its diagnostic window covers errors reported through the final canvas readback. |
| `8031255b`, AMD | 8/8 focused GI and output runs passed. The WebGPU, WebGL 2 and limited WebGL 2 receiver variants each passed 25/25 checks. The sRGB8 recovery in `f20bffa5` applies at 1:1 scale. The paired output-pass timing at 1080p measured a cost on both tested adapters. Full-frame cost and other drivers remain unmeasured. |
| `fbadc1ff`, local checks | Type checking and architecture passed. The standalone ZIP passed the extracted demo, exports, CPU and declaration checks. The release workflow attaches the checked ZIP on `release.published`. [Standalone workflow](../../.github/workflows/standalone.yml) |

The temporal allocation probe failed at `8d380b9e` and produced a negative baseline in one repeat at `832bf4ab`. The renderer now reuses the validated texture-view scale and skips unchanged clear-colour writes. The probe rejects negative windows and requires two fresh clean windows. At both `77358218` and `57af1c49` the heap sampler recorded zero bytes in 1,000 temporal frames and 3,816 bytes in the positive control.

### Physics diagnostics

The [locked-hinge tests](../../test/physics/hinge-energy.test.ts) preserve cases 1397 and 392 from a seed-1 sweep of 1,500 pairs. The solver branch examined 1,421 pairs with locks over 600 steps. No corrected pair produced a non-finite result, violated its locks or exceeded the energy limit. Five earlier results were non-finite, leaving 1,416 comparable pairs. The worst final error among nine previously flagged cases was 0.00000470 in case 296.

The seven failures at `9ae49cf0` covered a ragdoll settling test and six cone anchor cases. Commit `77358218` restores angular limits with a reaction at the anchor. The [seed-1 ragdoll diagnostic](../../bench/physics/README.md#coverage-checks-and-accuracy) compared the original solver with the coupled correction on the physics branch (`84f566e9`). Over 900 steps, final swing and twist excess fell from 0.3341 and 2.1429 radians to 0.000155 and 0.000112. Peak anchor separation rose from 1.52 to 6.92 mm and deepest final body overlap from 0.039 to 0.190 mm. Both runs ended with 363 of 440 bodies awake.

The physics branch passed 28 fixture tests. Seed-1 analyses completed all 24,000 steps across the 22 supported combinations below. No bodies were lost. Eight combinations are unsupported. These checks establish fixture coverage only.

| Adapter | Supported scenes |
| --- | --- |
| Zorza and Jolt | Terrain, triangle mesh, compound, ragdolls and character |
| Rapier and Rapier SIMD | Terrain, triangle mesh, compound and character |
| Havok | Terrain, triangle mesh and compound |
| cannon-es | Compound only |

The development timing run at `cc1a7023` against `94ae80be` had nine clean pairs and nine A/A controls for just 10 of 107 frame metrics. Those ten and the three cold-load metrics were ties. Earlier measurements and their limitations are in the [pre-integration record](https://github.com/Arkazzae/zorza.js/blob/41979141/docs/development/status-0.7.2.md). Keep fixture checks separate from end-to-end results.

### Texture encoding

The P45 rerun at `ac7e26c4` used the original 37 image and format profiles, the single-thread paths and the 3× limit on an AMD Ryzen 9 9900X. The runner verified the source images and inputs before timing. ASTC uses KTX 4.4.2 as its time reference.

| P45 time criterion | `b2e0a88e` | `ac7e26c4` |
| --- | --- | --- |
| ETC2/EAC vs BC7/BC5 | 6/7 within 3×. Fur 512 RG11 was 3.50× BC5. | 7/7 within 3×. Fur 512 RG11 was the highest ratio at 2.84× BC5. |
| ASTC vs KTX, PSNR-matched preset | 12/30 within 3×. The highest ratio was 13.83× for UI at 6 × 6. | 13/30 within 3×, with 17 over. The highest ratio was 12.37× for UI at 6 × 6. |
| ASTC vs KTX, original fixed `medium` preset | 8/30 within 3×. | 8/30 within 3×, with 22 over. The highest ratio was 22.86× for the first normal map at 6 × 6. |

Every ASTC profile received a verdict. With PSNR matching, leaf, UI, social, photo and grey with alpha exceeded 3× at every footprint. The 4 × 4 mosaic and 8 × 8 grey profiles also exceeded it. At fixed `medium`, 8/10, 7/10 and 7/10 profiles exceeded it at 4 × 4, 6 × 6 and 8 × 8 respectively. P45 remains open for ASTC.

Separate AMD A/B runs checked the optimizations against earlier Zorza encoders. The EAC RG11 change in `8031255b` matched the encoded bytes for 32 inputs and 241,904 blocks. The ASTC series through `ac7e26c4` preserved bytes across 14 tested block sizes. The 30-profile single-thread A/B for the equivalent `42ef37cc` patch against `8881166a` had identical bytes in all 90 pairs. Total CPU time was 68.230 s before and 61.578 s after. For the 88 pairs that met the quiet-run criterion, it was 68.225 s before and 61.573 s after. The ranking cache retained 34,955 B of typed-array data on the P45 profiles and up to 230,975 B when all 490 reachable layouts were populated. Object overhead is separate.

## Release qualification

Qualification remains open for 4K flight, temporal ghosting, native mobile texture formats and the final candidate run. At `b2e0a88e` against `1417913b`, the Apple flight matrix passed 11/12. At 3840 × 1608 and 100% scale, WebGPU rail variance rose from 12.3914 to 20.6648. The 114/114 automated run covered rails only at width 1920. At `ea86f04a`, the moving-light fixture still showed 10/255 of blue residue on red at frame eight.

The AMD adapter tested at `bda9eada` lacked native ASTC and ETC2. BC and fallback images worked. Mac codec checks passed 8/8 at `b2e0a88e`. Phone tests and Safari replay tests are pending.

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

Keep the output directory and its `summary.json` and `summary.md`. Use `--resume` with the same revision, Chrome version, frame count and group plan. Preserve `steps.json` with the reports and inspect failures even when the runner exits successfully. As of `853fb72c` the [manifest](../../tools/gpu-pass-cases.ts) plans 91 cases and 162 runs (78 WebGPU, 76 WebGL 2 and 8 automatic), including `gi-worker-check` on both backends. Count it again before release.

For a matched comparison, run the following in both the 0.7.1 checkout and the candidate with the same hardware, Chrome, vendors and assets. Keep the original Apple M5 and Metal archive separate from the h3 results.

```sh
for backend in webgpu webgl2; do
  node tools/bench.ts --suite quality --zorza-backend "$backend" --out "ref-$backend"
done
```

Compare all 51 successful Zorza images per backend by model name and `engines.zorza.hash` in each `bench/.runs/ref-<backend>/quality/report.json`. Inspect any changed images and verify both reference engines rendered. The `--previous` option compares the two reference engines only. The 1920-wide temporal rail test also uses Apple thresholds. Compare contrast and variance against `1417913b` on the same host at both widths.

| Evidence still required on the candidate | Acceptance criteria |
| --- | --- |
| Source, package and CI | Repeat CI on the final revision and review any failures or skips. Include Fox via `ZORZA_TEST_PACK`, pinned vendors and explicit GC checks. Compare tarball size with 0.7.1 and recheck all byte limits after any changes. |
| GPU and images | Complete the manifest at 300 intervals, including GPU errors, late compiles, backing stores and resource lifetimes. Check both backends against 0.7.1 for all 51 models on the final revision. Inspect every changed result. |
| Temporal views | Run `flight-temporal` at 1920 × 804 and 3840 × 1608. Rail contrast must rise at 100%, 75% and 50% on both backends. Temporal variance may rise by at most 2 at 50% and must hold or fall at the other two scales. |
| GI | Verify the 702-probe room against a fresh bake after ten updates at 72 probes per frame. Relative to the pre-tracer tree, warm bake time must be at most 1.00× and first bake time at most 1.05× with equivalent results. |
| Combined scene | Inspect moving footage around every cut with displacement, GI, water, fronts, flash and the portal switched independently on both backends. |
| Performance | On a quiet machine, run the five render workloads, cold load and 900-frame heap windows separately. Retain noisy runs. A speed claim needs nine clean matched-quality pairs, eight wins and a median above the A/A noise floor. |
| Review | Confirm API stability and fallbacks with the release owner. Keep publication separate from verification. |
