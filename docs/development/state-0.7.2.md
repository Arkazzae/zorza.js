# 0.7.2 state

[Implementation and checks](status-0.7.2.md) · [Plan](plan-0.7.2.md) · [Release notes](release-notes-0.7.2.md) · [Hardware testing](gpu-testing.md)

**14 December 2026, 20:00. A checkpoint of unfinished work.** The [status page](status-0.7.2.md) records what is on `dev` and how it was checked. This page records where every piece that is not finished stands, so the work can be picked up again from this page and the repository. It is removed from the tree when 0.7.2 is released.

## Where we are

- The package still has the 0.7.1 version field. No release branch, tag or package exists for 0.7.2, and `main` is the 0.7.1 release (`94ae80be`).
- The scope is the whole [plan](plan-0.7.2.md), with its [section 7](plan-0.7.2.md#7-added-during-the-cycle-packing-and-decoders) and the work that reviews added during the cycle, listed under each stream below. Nothing has been dropped.
- **Last fully checked head of `dev`: `0571df09`.** On that tree the whole Node suite ran (2,616 tests: 2,615 passed, 1 skipped, none failed) with the type check, the architecture check (1,401 files, no violation) and the four CI jobs.
- **From this checkpoint on, `dev` may hold commits that landed before their checks ran.** Each such range is named under its stream, with what was not run. None of it is release evidence until it has been checked on the tree that holds it.
- The start files at `0571df09` are WebGPU 366,986 / 114,084 B and WebGL 2 232,628 / 77,046 B (minified / Brotli), equal to [`tools/start-ceiling.json`](../../tools/start-ceiling.json). The release needs them back at 366,507 and 232,579 B minified or lower. The ceiling only moves down, in a commit that carries its measurement.

The work is split into three streams, one section each. A lane is named by its local worktree. Its head is local until the lane lands, so a hash in a table below may not exist on the remote. Branch names are given without their prefix.

## Rules for landing during the checkpoint

1. Only commits that sit on the current head of `dev` land: cherry-pick or rebase, fetch immediately before, plain fast-forward, never forced. Ten lanes still descend from the history that `dev` had before it was rewritten (marked *old base* below); merging one of them would bring that history back.
2. A lane whose work does not compile, or does not rebase cleanly, stays on its branch and is listed here with its head.
3. Work may land before its deeper review and is then listed as unverified in its stream's section, with the checks that are owed. Two checks are never owed: a commit under `src/` or `shaders/` lands only after the package build and the package check on the rebased head, because the start ceiling cannot rise; and a commit that adds, moves or rewords a message carries the regenerated `docs/reference/errors.md` in the same commit.
4. These files change only at integration: `tools/start-ceiling.json`, `tools/gpu-pass-cases.ts`, `src/index.ts`, the plan and the status page. `docs/reference/errors.md` is written by `node tools/error-codes.ts --docs` and never edited or merged by hand. A landed series lists the wiring it still needs there.
5. Release evidence comes from the repository's own scenes and the reference models. No asset from outside the repository is the source of committed test data.

## Left before the release

1. Finish and land the lanes in the three tables.
2. Check everything that landed unverified: the whole Node suite and the type check on the bench host, the package build and package check, and by name every GPU page whose engine source changed.
3. Bring the start files back under the figures above, after the temporal and texture series have landed.
4. Run the [release qualification](status-0.7.2.md#release-qualification) on the release head: the 51 reference models, the hardware pass on both backends, and the tarball size with the development copy.
5. Bring the status page and the release notes to the release head. Entries owed so far: packer error codes, GI in a caller's worker, material presets, the hinge and joint changes, the tessellation controller's new timing, the simplifier gate, the GI proxy default and the rough-glass fix.
6. The version field, the release pull request to `main`, the tag and the package wait for the owner's decision.

## Render and integration

Heads as of 19:50 on 14 December. "Reported" means the lane's own figures, not yet repeated at integration.

| Lane | Head | Commits | Uncommitted files | Work | State |
| --- | --- | ---: | ---: | --- | --- |
| `072-clod-quality` | `bbe98b7c` | 2 | 0 | The simplifier comparison passes or fails on four clauses: RMS error at most 1.15 times the reference, normal error at most 1.15 times or 0.05° more, UV error at most 1.15 times or 1e-5 more, maximum error at most 1.5 times. | Handed over, first in the landing queue. At integration: its 10 tests pass, the benchmark type-checks, and a planted fault in the normal clause fails 3 tests. Owed: two more planted faults and a rerun of the comparison that the lane reports as 16 of 16 cells. |
| `072-clod-proxy` | `b277d5f9` | 4, old base | 0 | A ray-tracing proxy for diffuse GI cut from the cluster hierarchy at a fraction of the mesh radius, 1/128 by default. Benchmark only. | Handed over, not yet checked at integration. Reported: the gate holds at 64 rays on eight scenes with proxies of 782 to 3,120 triangles; at 256 rays the default fails on the four-cell sphere, which needs 1/724. Owed: bake times, which were not measured. |
| `072-clod-gpu` | `dbb92e39` | 3 | 1 | Cuts switch for the whole view by default on WebGL 2, with a corner check and the cost of both modes. | Held. The corner check fails on the ridge at level 1 in both modes and the cause is not known; the check also barely detects its own planted fault. Reported cost: 3.3 to 8.8% slower on 5 of 12 rows. |
| `072-gl-identical` | `a3058802` | 5 | 0 | Instances of one mesh draw identical images: draw-order tests, a guide note and an example check. | In progress. |
| `072-arch-start` | `8ce736cc` | 2 | 0 | Streamed material textures are mapped without the edit ledger, and the package's main entry is held to the start rules. | Waiting for hand-over. Touches `src/scene`, so it needs the package build and a start-size measurement. |
| `072-temporal` | `afb42b63` | 13 | 0 | The rest of the temporal view work: a clamped Catmull-Rom upsample, history rounding through `rg11b10ufloat`, an unjittered lookup of view targets, and gates at every scale in `flight-check`. | In progress. The lane's last commit records its rail gate as met; nothing of it is checked at integration. |
| `072-rtcore` | `d1c1f850` | 8, old base | 0 | Speed of the GI tracing core against the gate in the plan: a warm bake no slower than before the new core and a first bake at most 1.05 times as long. | In progress. |
| `072-gi-cornell` | `057811e0` | 5, old base | 6 | A Cornell room, a path-traced probe reference and a gate of the probe field against it; edge-leak cases are the uncommitted part. | In progress. |
| `072-2d-probes` | `ecbd18c5` | 7, old base | 21 | Heap probes that settle on progress and CPU time instead of a fixed time limit, so they stop failing on a loaded machine. | In progress. |
| `072-qualify` | `e04365c0` | 2 | 1 | The qualification runner reruns in groups short enough for the machine lock. | In progress; a run was under way at the checkpoint. |
| `072-tess-alloc` | `9998c5d5` | 2 | 0 | Six review findings on the tessellation controller, listed below. | In progress; the first (allocation on a moving view) has a commit. |
| `072-joints` | none | 0 | 3 | Six review findings on joints and the local server, listed below. | In progress, nothing committed. |
| `072-mat-presets` | none | 0 | 4 | Stylised material presets (matcap, toon) built on the portable surface hooks. | Design accepted with conditions, nothing committed. |
| `072-pack-codes` | none | 0 | 2 | The packer's messages become error codes in production files like the rest of the library; build-time tools load the development copy. | In progress, nothing committed. |
| `072-gi-workers` | none | 0 | 0 | Both GI producers usable from a worker that the caller owns; the library still starts none. | Design accepted, no code. |
| `072-glass-scale` | none | 0 | 0 | Rough glass keeps its brightness at every render scale; a dead depth branch leaves the WebGL 2 screen-hook pass. | Started at the checkpoint. |

Landing queue, in order: `072-clod-quality`, `072-clod-proxy`, `072-arch-start`, then each lane as it is handed over. Not started: recovery of the start bytes, fuzzing of the decoders on the bench host, removal of the earlier paged cluster LOD pilot once the whole-view mode has landed, and the engine-side change for the first-frame finding.

### Open review findings

Reported by reviews of code that is on `dev`. Each is assigned to the lane named.

**Tessellation controller** (`072-tess-alloc`). `update()` allocates 16 B per half-edge while the view moves inside a band, 298 KB an update at 6,282 triangles, and takes 8, 94 and 198 ms at 49,000, 84,000 and 198,000 triangles. Hysteresis flips at the end of a band: no rebuild at 4%, 99 to 100 rebuilds per 100 updates at 6%. A coarser stale result can be published while the camera is nearer (228 triangles in place of 15,441). A failed preparation is retried under two different rules. The triangle cap can stop three below its limit when charts coincide. Slivers one unit in the last place wide give children of zero area. 25,000 fuzz cases gave no crack, T-junction or winding error.

**Joints and local server** (`072-joints`). A hinge gains energy: 11,895 times on the axis (1, 1, 1) and 2.12 times on z, in 0.7.1 as well. The symmetric solve is wrong for ill-conditioned blocks of full rank, so a thin rod explodes from a length to width ratio of 1,200. The hinge projection added this cycle repairs 130 of 1,000 locked cases and breaks 3 in about 1,500. Every joint type allocates per step (hinge 48,218 B, slider 22,269, distance 7,677, spring and cone 4,989), and the allocation gate leaves joints out. The gyroscopic flag is not set again after a collider is added, a drift of 9.4%. The local server applies `Range` to `HEAD`.

**Rough glass and screen hooks** (`072-glass-scale`). Rough glass changes brightness with the render scale: at 0.75, WebGL 2 is about 23 levels darker and WebGPU 7 to 8 brighter. This dates from 0.5.0 and 0.6.0. The WebGL 2 pass of a depth-reading hook holds a branch that no input reaches.

**Atmosphere.** A review of the fog and budget changes was running at the checkpoint and has not reported.

### Decisions the plan does not hold yet

- The packer follows the library's rule on messages: full text in the development copy, codes in production files. It has no exemption, and a phrase passed into a shared sentence counts as message text.
- Diffuse GI stays on the CPU for 0.7.2 and becomes usable in a worker that the caller owns. The library starts no worker and needs no `SharedArrayBuffer`.
- Stylised materials are presets built on the portable hooks, not new material kinds.
- The packer bounds its work with one shared budget of bytes and steps, and the codec limits land before that budget.
- The packer refuses an ETC2 RGB8 variant, which has no alpha, for the base colour of a `MASK` or `BLEND` material instead of storing it.

## Packer, decoders and textures

Written by the stream at 20:10 on 14 December. Agreed landing order: codec limits, packer budget, textures, Basis, Draco.

**Heads at the stop, about 22:05.** The stream stopped then, before the lanes still in review-fix rounds reported. Where a head here differs from the table below, this one is current.

- Codec limits: `072-codec-limits-2`, `c31cbe7d`, 10 commits on `0571df09`, handed over to integration. Checked on that head: type check; architecture check (1,404 files); error table current; reference replay identical; 61 of 62 tests in the touched files, 1 skipped until the Basis series lands; four planted faults caught. Not run on that head: package build and check.
- Textures, moved onto codec limits: `072-tex-runtime-7`, `5d4d5e88`, 13 commits on `c31cbe7d`. Two conflicts in `src/pack/ktx2.ts` were resolved keeping both checks. Checked on that head: type check; architecture check (1,420 files); error table current; reference replay identical; 1,006 tests in the pack, asset, gpu, tools, docs, package and bench folders and the texture tests of the render folder, 1,003 passed and 3 skipped for want of `bench/.vendor`. Not run on that head: package build and check, GPU pages. On the earlier base all ten commits before the reader fix pass alone, six of them with the package check at 30 of 30.
- Cut off in review-fix rounds, not accepted, worktrees clean: packer budget `072-pack-budget` `2ecadaf3` (15 commits on `75dea9ac`), Draco `0a02590b`, Basis `dc924edb`, encoder wiring `1d4abca1`, ETC2 encoder `9e1ba3e2`. The ASTC encoder (`79834413`) is finished and not yet moved to the new base. The first-frame gate is uncommitted in its worktree.
- The independent review of the block decoders, encoders and wiring stopped before it reported.

**On `dev`**

- Packer core as a library under `src/pack/` with injected codecs, its own SHA-256 and PNG writer. Checked: full suite, package check, a replay of 409 reference cases.
- meshopt decoder (`EXT_meshopt_compression` and `KHR_meshopt_compression`). Checked: full suite, package check, reference replay, mutations, and differential fuzzing against the reference encoder as a black box.
- `zorzajs/pack` entry (experimental) with its own inflate and deflate, the browser check page, and the follow-up that tests the 15-bit code limit. Checked: full suite, package check, browser page.
- Known defects in what is on `dev`, found by a review on hostile input, with fixes in the lanes below: decompression without an output limit (PNG, KTX2); allocation and work driven by counts with no bytes behind them (sparse accessors, instancing, nodes times meshes, clip duration, shared meshopt streams, morph targets); lookup tables that answer prototype keys; a bare `PackError` escaping `buildPack`. Measured by the review: 10,000 s of animation takes 5.6 s to pack; sixteen buffer views sharing one meshopt stream turn 70 KB into 11.6 s and 1 GiB; 16,384 morph targets take 54 s and 854 MB; warnings and node reading are quadratic.

**Not on `dev`**

| Lane | Branch and head | Base | Work | Checked | Open |
| --- | --- | --- | --- | --- | --- |
| `072-verify2` | `072-tex-runtime-6`, `18e92193`, 13 commits | `0571df09` | Texture runtime: ASTC and ETC2/EAC variants in the pack format, the reader and both backends. **Ready to land.** | On `18e92193`: type check, the error table is current, and the 50 tests in the files of the last two commits pass. On `cb46da21`, the first eleven commits: type check, architecture check with no violation (1,414 files), and 958 of 960 tests in the pack, asset, gpu, tools, docs, package and bench folders and the texture tests of the render folder, with 2 skipped for want of `bench/.vendor`. On the same eleven patches one base earlier (`ef213e58`) and not again since: package check 30 of 30; nine GPU pages pass (`compressed-check` for BC, ASTC, ETC2 and no family on both backends, and the pack-in-browser page); reference replay identical; five mutations of the format layer caught. Starts measured there: WebGPU 364,394 / 113,173 B, WebGL 2 230,476 / 76,513 B, both 2D starts unchanged. An independent review found nothing that holds the release, and the last two commits close its two findings on this series: the packer refuses an ETC2 RGB8 variant for an image whose alpha a material draws, and the test double for WebGL extensions answers only its own names. | Per-commit gates ran for 4 of the 10 commits. `test/render/set-material.test.ts`, an allocation probe, passed 8 of 9 alone at a load average above 100 and was not rerun on a quiet machine. The test double's constant names for five extensions (BPTC, RGTC, parallel compile, anisotropy, timer query) were written without a local source and are to be checked against the registry. Wiring owed at integration: entries for the ASTC and ETC2 families in `tools/gpu-pass-cases.ts`, and the ceiling can be lowered to the starts in this row. |
| `072-pack-entry` | `072-codec-limits`, `e97b3215`, 3 commits so far | `75dea9ac` | An output limit for every decompression: the PNG header is checked before its data, a KTX2 level's declared length before decompressing, and `inflate` and `zstdDecompress` take a byte limit. | Not accepted yet. | Four KTX2 reader fixes (sides above 65,536, overlapping levels, data format descriptor checks, orientation), the PNG reader allocating before its length check, eight adopted mutation tests, hostile-input tests for both codecs. |
| `072-pack-lib` | `072-pack-budget`, no commit | `75dea9ac` | One budget of bytes and steps per input file. | Nothing yet. | Own-key lookups everywhere; byte and step charges with defaults tied to input size; the eight exhaustion cases; the error class at the edge of `buildPack`; a limit on morph targets; the sampler input type; explicit refusals for missing properties. |
| `072-tex-etc2` | `072-tex-etc2`, `f7eae969` | old base | ETC2/EAC encoder and decoder. | By the lane: the decoder against hand-built vectors; the encoder within 0 to 1.2% of an exhaustive optimum on sampled blocks; on WebGPU all 39 vectors and the encoder's output match the decoder. | Not accepted yet. A speed round is in progress: 2.6 to 5 times the time of our BC7 encoder, down from 10 to 28. |
| `072-tex-astc` | `072-tex-astc`, `79834413` | old base | ASTC LDR encoder and decoder. | By the lane: the decoder agrees with a reference tool's decoder on 246,834 foreign blocks and with WebGPU on all 55 valid vectors in 14 footprints; the encoder is within 1 dB of the tool's medium preset at 4×4 on colour and above it on normal maps; every emitted block decodes to the error the encoder scored. | Not accepted yet. Colour images encode 4 to 17 times slower than that preset on one thread. One test vector made from an image that does not belong in the repository is replaced; the replacement is folded into the decoder commit when the branch moves to the new base. |
| `072-tex-wire` | `072-tex-wire`, `31acfa66` and uncommitted work | old base | Encoders in the CLI: `--compress astc\|etc2` with a footprint option, the GPU page judging every decoder vector and real encoder output, pre-encoded ASTC normal maps accepted after a decoder check, encoding on several threads, documents. | Not accepted yet. | The WebGL 2 half of the GPU verdict and the final gates. |
| `072-draco` | `072-draco`, `9e71de08` and uncommitted work | old base | Draco decoder. | 37 reference streams decode exactly as the reference decoder does as a black box; an audit of 38 reversed decisions. | Held by review findings, fixes in progress: working memory and work not charged to a budget; a `RangeError` on one input; a texture coordinate prediction wrong for large values; triangle strips; symbol tables; 20 surviving mutations. |
| `072-basis` | `072-basis`, `43cdb700` | old base | KTX2/Basis decoders and Zstandard. | UASTC and ETC1S match a reference tool's output texel for texel on 51 files; Zstandard matches Node's on every valid stream. | Held by one review finding, fix in progress with four smaller ones: decompressed output is not limited to the declared size. |
| `072-first-frame` | nothing committed | old base | A gate on the bytes of the first frame for ten kinds of content, with tests of the measure and of each kind's dynamic imports. | Nothing yet. | One build per group of kinds, run in parallel, because the first form added 82 s to the package check; then the commits. Its first measurement found that the first frame of a plain WebGPU scene loads 69 files, which is work for the engine. |

An independent review of the block decoders, the encoders and their wiring is in progress and has not reported.

## 2D, benchmarks, determinism and devices

Written by the stream at 20:00 on 14 December. **The stream is stopped.** Nothing of it is on `dev`, nothing of it has run on a GPU, and nothing of it runs on the bench host, where its clone stays at `75dea9ac` after two single diagnostic launches and no measured batch.

All nine branches start at `75dea9ac`. Each ends in a checkpoint commit of unfinished work that was not type-checked as a whole and passed no gate; every changed file parses. For about twenty minutes two parallel passes wrote in each tree, so each diff needs a read before anything is built on it. `docs/reference/errors.md`, `tools/start-ceiling.json`, `src/index.ts` and `tools/gpu-pass-cases.ts` are untouched on all nine. Working notes and drafts that are not in the tree are kept locally under `zorza-archive/2026-12-14-072-lanes`. "Reported" means the lane's own result before the stop, not repeated since.

| Branch | Checkpoint | Done | Left | Checked |
| --- | --- | --- | --- | --- |
| `072-2d-batch` | `4116e0f7` | Batching across textures written for both backends in lazily loaded modules: sixteen texture bindings, a slot per quad in an extra word whose upper bits are reserved for a group index; a one-texture batch keeps the stock pipeline. A first test file. Two new messages. | Run the test; check page; bench case against PixiJS; documents. Groups, nine-slice, tiling, clipping and masks are not started. | Nothing run. |
| `072-2d-text` | `38db0c88` | Types, layout, bitmap and canvas fonts with a shelf atlas, a text scene in a lazy chunk, the engine option, layout and scene tests, an allocation probe. A glyph is an ordinary sprite slot on its atlas page. | Reconcile two layout drafts; lazy entries in the architecture check; check page; bench cases; documents; an independent review of the bitmap font validator. Open: a changed label uploads every visible quad again until the four draw functions take an upload offset. | Nothing run. |
| `072-2d-pointer` | `bd29ab9c` | Pose sync: `World2D.writePoses`, `Scene2D.setSpritePoseYUp` and `setSpritePosesYUp`, bit-identical to the manual negation; guide, reference and example text; a bench script. A first pick index with tests. Three new messages. | Finish picking; pointer events; their bench case against PixiJS and check page. | Reported: poses 3 of 3, pose sync 6 of 6, zero bytes sampled, both failing before the change. Not run: type check, architecture check, the pick tests. |
| `072-bench-playcanvas` | `b60b0f92` | Per-instance colour through a custom instancing layout: 4 draws where the grouped path made 24, with the grouped path kept behind `instances=grouped`; `CameraFrame` from the public entry; method text. | Draw counts and image parity on both backends; the timed A/B on the bench host. Audit findings to act on: the three.js adapter simulates `particles100k` on the CPU while three's own examples use a compute pass; Babylon.js merged statics keep the default culling strategy. | Reported: unit test 6 of 6. Nothing ran on a GPU. |
| `072-bench-physics` | `f9b3e256` | A test pinning the eleven existing scene definitions; shape kinds for capsule, hull, compound, heightfield and mesh; overlap solids; procedural surfaces. | Scene builders (drafted outside the tree), runner, every adapter, checks, README. Ragdoll results wait for the joint fixes. | The pinning test passes on the checkpoint. |
| `072-determinism` | `df20d7be` | A defect and its fix: a triangle mesh accepted non-finite vertices, which gave the BVH an inconsistent sort order that depends on the JavaScript engine; it is refused now, with a test. Seventeen replay scenes, a recorded hash file with its test, a tool comparing Node with browsers. One new message. | The Safari result (automation is enabled and the run had started); the guard on `Math` calls; documents; the workflow step. Firefox is not installed on the development machine, so SpiderMonkey needs CI. Joint scenes are recorded again after the joint fixes. | Reported: replay test 18 of 18; Chrome 158 against Node 26.13, 539 of 539 digests equal; the mesh test fails with the fix reverted. |
| `072-geometry-extrude` | `2289d8da`, after the finished stage `c4815055` | `c4815055` pins the default extrusion to the bytes of 0.7.1. Checkpoint: `steps`, bevel and extrusion along a path, a shape path builder, tests with solid checks. | Settle the tests (one tolerance was being corrected); comparison with three.js; cost measurement; size check; every document, the rows of `coming-from-three.md` included. | Reported for `c4815055`: passes at its base and fails on a one-token mutation. Checkpoint: nothing run. |
| `072-device-runner` | `7a666560` | adb plumbing; a remote debugging target for `tools/shot.ts` (`--cdp`, `--device android`) with device facts in the result; a fake endpoint and an adb shim for tests. | Run the tests; the device pass, starting with `examples/compressed-check`; the documents. No phone was attached and none is planned for now. iOS is not covered: no reverse port, no secure context over the LAN, no thermal data. | Nothing run. |
| `072-qualify-cross` | `e5d78521` | A planner, a batch runner for the bench host and a paired analysis with its test; a clone on the bench host. Finding: a competitor row on WebGL ran on a software renderer at 25 fps and the bench did not refuse it, so the analysis refuses WebGL launches without a recorded hardware renderer. | Decide the WebGL rows; the unattended nine-pair run at the release head against three.js, Babylon.js and PlayCanvas; the report page. | Reported: analysis test 7 of 7. No measured batch ran. |
