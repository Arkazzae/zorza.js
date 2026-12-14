# 0.7.2 implementation and checks

[Release notes](release-notes-0.7.2.md) · [Integration record](state-0.7.2.md) · [Plan](plan-0.7.2.md) · [0.7.1 baseline](status-0.7.1.md) · [Hardware procedure](gpu-testing.md)

**14 December 2026. Development candidate `832bf4ab`.** The version field is still 0.7.1. Results below belong to the named revisions. The [release requirements](plan-0.7.2.md#release-evidence) still apply to the final candidate.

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

Each cell gives minified bytes / Brotli bytes for the installed package with Vite 8.4.0 and Rolldown 1.3.4. The Brotli comparison zeroes chunk hashes to remove changes caused by file names. The middle column records the limits in [the configuration](../../tools/start-ceiling.json) at `41979141`. No startup measurement is attributed to that commit.

| Entry | 0.7.1 (`94ae80be`) | Ceiling at `41979141` | Measured at `832bf4ab` |
| --- | ---: | ---: | ---: |
| WebGPU | 366,940 / 113,987 | 366,986 / 114,084 | 364,827 / 113,305 |
| WebGL 2 | 232,939 / 77,099 | 232,628 / 77,046 | 230,493 / 76,460 |
| 2D WebGPU | 54,869 / 19,868 | 54,869 / 19,868 | 53,322 / 19,826 |
| 2D WebGL 2 | 49,299 / 17,562 | 49,299 / 17,562 | 47,875 / 17,561 |

At `832bf4ab` the 3D starts were below the `9af929b0` targets of 366,507 and 232,579 minified bytes. Compare the actual figures with both limits without slack, including Brotli. A pass from a tool with a compression tolerance is insufficient by itself. Lower limits only with a recorded measurement on the target tree.

### First frame

`tools/check-package.ts` also traces the installed application's first frame for ten workloads per backend. At `832bf4ab` the ordinary scene took three import rounds and 26 files on WebGPU or 28 on WebGL 2. A plain pack took four rounds and 27 or 29 files. A pack with variants took four rounds and 28 or 30 files. The check distinguishes pack metadata that names block formats from the GPU block upload modules. It requires the latter in the positive controls and excludes them from plain packs.

The other workloads cover PNG, direct block uploads, TAA, depth hooks, a GI receiver, a GI bake and a 2D sprite. These records count module loads and bytes. They do not measure display latency. The first-frame workloads had no byte ceilings at this checkpoint.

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

The temporal view allocation probe failed at `8d380b9e`. Isolated repeats at `832bf4ab` included both passes and a failure with a negative control measurement. The per-frame allocation result remains unresolved.

### Physics diagnostics

The [locked-hinge tests](../../test/physics/hinge-energy.test.ts) preserve cases 1397 and 392 from a seed-1 sweep of 1,500 pairs. The solver branch examined 1,421 pairs with locks over 600 steps. No corrected pair produced a non-finite result, violated its locks or exceeded the energy limit. Five earlier results were non-finite, leaving 1,416 comparable pairs. The worst final error among nine previously flagged cases was 0.00000470 in case 296.

The five new benchmark scenes have 22 supported combinations across six adapters. The physics branch passed 28 fixture tests, including geometry, body counts and initial poses. These checks do not establish throughput. Keep unsupported combinations explicit.

| Adapter | Supported scenes |
| --- | --- |
| Zorza and Jolt | Terrain, triangle mesh, compound, ragdolls and character |
| Rapier and Rapier SIMD | Terrain, triangle mesh, compound and character |
| Havok | Terrain, triangle mesh and compound |
| cannon-es | Compound only |

The development timing run at `cc1a7023` against `94ae80be` had nine clean pairs and nine A/A controls for just 10 of 107 frame metrics. Those ten and the three cold-load metrics were ties. Earlier measurements and their limitations are in the [pre-integration record](https://github.com/Arkazzae/zorza.js/blob/41979141/docs/development/status-0.7.2.md). Keep fixture checks separate from end-to-end results.

## Release qualification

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

The archived 0.7.1 image digests came from Apple M5 and Metal. On a different GPU, run the following in both the 0.7.1 checkout and the candidate with the same hardware, Chrome, vendors and assets.

```sh
for backend in webgpu webgl2; do
  node tools/bench.ts --suite quality --zorza-backend "$backend" --out "ref-$backend"
done
```

Compare all 51 successful Zorza images per backend by model name and `engines.zorza.hash` in each `bench/.runs/ref-<backend>/quality/report.json`. Inspect any changed images and verify both reference engines rendered. The `--previous` option compares the two reference engines only. The 1920-wide temporal rail test also uses Apple thresholds. Compare contrast and variance against `1417913b` on the same host at both widths.

| Evidence still required on the candidate | Acceptance criteria |
| --- | --- |
| Source, package and CI | Account for every failure and skip. Include Fox via `ZORZA_TEST_PACK`, pinned vendors and explicit GC checks. Verify Linux CI, package exports and both diagnostic conditions. Compare tarball size and startup bytes with 0.7.1. |
| GPU and images | Complete the manifest at 300 intervals, including GPU errors, late compiles, backing stores and resource lifetimes. Compare all 51 reference models per backend with 0.7.1 and inspect each changed result. |
| Temporal views | Run `flight-temporal` at 1920 × 804 and 3840 × 1608. Rail contrast must rise at 100%, 75% and 50% on both backends. Temporal variance may rise by at most 2 at 50% and must hold or fall at the other two scales. |
| GI | Verify the 702-probe room against a fresh bake after ten updates at 72 probes per frame. Relative to the pre-tracer tree, warm bake time must be at most 1.00× and first bake time at most 1.05× with equivalent results. |
| Combined scene | Inspect moving footage around every cut with displacement, GI, water, fronts, flash and the portal switched independently on both backends. |
| Performance | On a quiet machine, run the five render workloads, cold load and 900-frame heap windows separately. Retain noisy runs. A speed claim needs nine clean matched-quality pairs, eight wins and a median above the A/A noise floor. |
| Review | Confirm API stability and fallbacks with the release owner. Keep publication separate from verification. |
