# Benchmarks and quality

What the suites in `bench/` measure, how to run them, and how to read what they print. The engine is judged against three.js, Babylon.js and PlayCanvas on speed, against three.js and Babylon.js on the picture, and its physics module against Rapier, Havok, Jolt and cannon-es. The details, every fairness decision and the methodology are in [bench/README.md](../../bench/README.md); this page is the map. For someone changing the renderer or checking a claim about its performance.

The plan for the 0.5.0 performance release, with the gate it sets on these suites, is [plan-0.5.0.md](plan-0.5.0.md).

The render and quality suites run in headless Chrome on the real GPU, which on Linux needs the gamescope set-up of [GPU testing](gpu-testing.md); the physics suite needs no GPU. CI runs none of them.

## Running the suites

```sh
sh bench/fetch-vendors.sh                 # once: the other engines and esbuild into bench/.vendor (git-ignored)
node tools/bench.ts --quick               # 1 repetition, 1920x1080, shorter windows
node tools/bench.ts --suite render        # rendering only
node tools/bench.ts --scenes instances100k,load --engines zorza,three-webgpu --reps 5
sh bench/fetch-models.sh                  # once: the Khronos sample models into bench/.models (git-ignored)
node tools/bench.ts --suite quality       # pictures, not timings (about 10 minutes)
```

`bench/fetch-vendors.sh` and `bench/fetch-models.sh` download the vendored engines and the test models; nothing of them is committed ([ARCHITECTURE.md §1](../../ARCHITECTURE.md#1-ground-rules): competing engines appear only inside `bench/`). Output goes to `bench/results/<date>.json` and `.md` (and `<name>-quality.json` and `.md`), raw per-run records in `bench/results/raw/`, and screenshots in `bench/.shots/`. All of it is git-ignored; a result meant for publication is added on purpose with `git add -f`. The flags are in [tools](../reference/tools.md#benchts) and `bench/README.md`.

The driver asks the empty page for its adapter before the first cell, prints it, records it as `machine.gpu`, and stops when it is a software one. On Linux with `--use-angle=vulkan` none of the three WebGL backends can create a context, so only the WebGPU engines have been measured there; with `--use-angle=gl` they start, but the two flag sets are not interchangeable.

## The render benchmark

The same scenes, built from one engine-neutral description with fixed seeds, drawn by every engine on the same machine and timed by one harness. All motion is a function of the frame index.

| Scene | Content | Stresses |
| --- | --- | --- |
| `static10k` | 10 000 distinct meshes (about 2.6 M triangles) on a 400 m field, 7 materials, 4 point lights | Draw submission and culling of statics. |
| `static10k:merge=0` | The same with every static drawn on its own | The draw-call stress case. |
| `instances100k` | 100 000 instances of 4 small meshes, 6 tints, 4 lights | Per-frame transform rewrite, culling, instancing. |
| `skinned200` | 200 characters sharing one mesh, 40 joints | Skinning and joint upload. |
| `lights500` | 400 boxes and spheres lit only by 500 moving point lights | Many-light shading. |
| `load` | 8 sculptures, 4 PBR materials with 2048-pixel textures; one 53 MiB GLB or four packs of 9 to 9.5 MiB | Time from navigation start to the first correct frame. |
| `particles100k` (only when named with `--scenes`) | 4 fountains of 25 000 live additive particles each; every engine simulates them its own usual way (Zorza's particle module, three.js on the CPU, Babylon.js's `GPUParticleSystem`) | Particle spawning, simulation and upload, and drawing 100 000 billboards. Its motion is not a function of the frame index: each engine's particle clock runs on, and the pictures it checks show the same steady field. |

**What is measured.** Each frame the harness runs the scene's own update (identical code in every engine), then the engine's conversion of that data (`sync`), then the engine's own update and submission (`render`). Engine CPU per frame is `sync + render`. Per engine, scene, resolution and repetition there are two Chrome launches: **capped** (60 Hz vsync: CPU split, frame-interval percentiles, GPU timer, heap window) and **uncapped** (throughput in frames per second, GPU time at full clocks). GPU time comes from one timer for every WebGPU engine (a begin and end timestamp in every pass; the span from the first pass's beginning to the last one's end); Zorza's own timestamps are switched off while it is measured. The JS heap window forces a collection, traces 900 frames and reports the bytes allocated per frame, the retained growth and the garbage-collection time.

**Every launch proves it rendered.** A launch photographs frame 180 and checks that it is lit and matches the engine's earlier launches, checks after each window that no device was lost and the page logged no error, and renders the frame again at the end. A cell that never succeeds is recorded as failed and never reaches a report.

**Clean and dirty launches.** Every launch records the machine around it: other processes' CPU, GPU load before the launch, power limits and fixed reference workloads. A launch is dirty when any of them is off; the report uses clean launches only and marks a cell DIRTY otherwise. `--strict` is for publishable runs: it refuses to start unless the machine is quiet.

**Reading the numbers.** Ratios in the summary are competitor over Zorza for times and Zorza over competitor for frame rates, so above 1 means Zorza is better. Frame-rate differences under about 1.5 times whose ranges overlap are ties. Engine CPU in a capped run is the clean CPU cost; uncapped frame rate folds CPU and GPU together. The GPU span is an exclusive per-frame cost only when the scene is GPU-bound. Check the background load recorded in the results before trusting small differences. No results are committed yet; they will be published with the methodology, including the scenes where Zorza loses ([README](../../README.md#performance)).

## The physics suite

`--suite physics` runs Zorza's physics module (engine id `engine`) against Rapier, its SIMD build, Havok, Jolt and cannon-es on the same scenes in Node, one fresh process per run, and the performance scenes again in Chrome. It needs no GPU; only its browser phase starts Chrome (`--no-browser` skips it). It is part of `--suite all`, the default. Scenes, phases, configurations and what each column means are in `bench/README.md`, "Physics suite"; the latest measured numbers are in [ARCHITECTURE.md §12](../../ARCHITECTURE.md#12-physics-srcphysics).

```sh
node tools/bench.ts --suite physics --no-browser --out <name>                      # Node phases, all engines
node tools/bench.ts --suite physics --physics-engines engine --physics-phases tune,node --reps 1
```

`node tools/bench-physics.ts` times the module alone, phase by phase of its step, with the deterministic work counters beside the times ([tools](../reference/tools.md#bench-physicsts)).

## The physics gate

A settled pile is chaotic: moving one disc of a pile by 10⁻¹² m at the start can change its deepest final overlap by half. So the pile tests in `test/physics/piles.test.ts` run three seeds each and assert bounds with a margin, and a change that alters the simulation is judged over many seeds by `test/physics/pile-gate.ts`, a tool that `node --test` does not pick up:

```sh
node test/physics/pile-gate.ts                                     # 24 seeds of every scene, this tree
node test/physics/pile-gate.ts --seeds 8 --scene columns,pen       # fewer seeds, some scenes
node test/physics/pile-gate.ts --root <tree> --options '{"blockSweeps":2}' --json variant.json --label variant
node test/physics/pile-gate.ts --compare base.json variant.json    # which measures moved, with p-values
```

- **Runs.** Each scene and seed runs in its own process; `--jobs` defaults to the core count minus two. `--root` names any tree with a `src/physics`, so two versions can be compared on one machine.
- **Scenes.** `pour` and `bin` (the bench tool's acceptance scenes), `columns` and `pen` (gentler versions), `wake` (a disc dropped on one of two sleeping piles), `stack40` and `stack60` (discs, each turned against the one below) and `boxes10`. Seed 0 is the scene of the tests and of `tools/bench-physics.ts`; the definition of every other seed is printed with the results.
- **Measures**, per seed: the deepest overlap and the pairs deeper than 0.1, 0.5 and 1 mm, by an independent ruler from the final poses (`test/physics/overlap-ruler.ts`, the benchmark's measure) and by the module's own manifolds; dynamic bodies awake at the end; seconds from the last impact (a begin event faster than 5 cm/s) to everything asleep for good; bodies lost below the floor; stack drift and sag; and the work per active step from `World.counters` (narrow-phase pairs, constraints, constraint visits, passes), which is deterministic and so independent of the machine's load.
- **Criteria.** The tables give each measure's median, 10th and 90th percentile and worst value, and the fraction of seeds meeting each criterion; `--compare` tests every measure (Mann–Whitney) and criterion (Fisher's exact test).

## The quality suite

The benchmark measures speed; this suite measures the picture. Forty-one public glTF test models from the Khronos glTF Sample Assets, each chosen because it isolates one feature (plain metallic-roughness PBR, normal maps and tangent handedness, texture coordinates and samplers, alpha modes, emissive strength, unlit, texture transform, vertex colours, clearcoat, transmission, volume, ior, specular, negative scale, node animation, skinning, morph targets, a second UV set, `EXT_mesh_gpu_instancing`, and one file that lists material extensions as required), are drawn by Zorza, three.js and Babylon.js under the same camera, lights and tone mapping, and the pictures are compared pixel by pixel. Nothing in it is timed.

- **Equal conditions.** The camera, three point lights, tone mapping (Khronos PBR Neutral, exposure 1), the 1280x960 size, 4x MSAA and the animation moment are computed once in Node from the file and handed to all three pages. No environment, no ambient light, no shadows. What could not be equalised is listed in `bench/README.md`.
- **Two references, on purpose.** Where they agree with each other and Zorza is further from them than they are from each other, the difference is Zorza's. Where they disagree on part of the picture, that part is set aside tile by tile: a 32x32 tile on which they differ by more than the local limit is *disputed*, touching disputed tiles form a group, Zorza is judged against both references everywhere else and, on each group, against the one it is nearer to among those whose loader handles every extension of the file that can change the picture. Where they disagree on average, on every covered tile, or on a group that no reference can judge, the model decides nothing (`reference disagreement`). See `bench/README.md`, "Where the references disagree".
- **Tolerance.** Twelve calibration models (static, core glTF only, which both loaders implement) set it: the largest difference between the two references on those, measure by measure. Two measures: the **mean** absolute channel difference over covered pixels and the **local** measure, the highest mean difference of any 32x32 tile.
- **Verdicts per model:** `agrees`, `differs`, `reference disagreement`, `not packed` (the packer refused the file; the error is in the row), `no picture` and `not judged`. A model agrees only when it agrees with both references. Models Zorza is expected to fail are in the set on purpose.
- **Marks.** An agreement is marked `*` when the packer or the pack reader warned about the file, and `†` when it went through a group of disputed tiles; the report lists each group, the reference that judged it, and every model's verdict under the rule before the disputed tiles beside its verdict now.

A rendering or material feature is done when every model listed for it has the verdict `agrees` against both references, and no model that agreed before the change has stopped agreeing ([ARCHITECTURE.md §11](../../ARCHITECTURE.md#11-verification-rules)). A feature with no model in the list gets one first (`bench/quality/models.ts`). The verdict is about the picture: a model can differ for a reason other than the feature it is listed under, and the change says which.

Options: `--models a,b` runs a subset, `--tolerance-from <run>` judges by the tolerance of an earlier full run (a run with fewer than five calibration models has none of its own), `--res WxH` (default 1280x960), `--launch-when '<command>'` waits for a command before every launch (for a GPU that other work shares), `--previous <run>` names the reference pictures that differ from an earlier run's (every picture's SHA-256 is recorded; a model whose reference picture changes is marked `unsteady` in `bench/quality/models.ts`, and that engine is then launched three times for it). Output per model: three screenshots and three difference images in `bench/.shots/<name>-quality/<model>/`, more for an engine marked unsteady. The report lists the machine, adapter, browser, vendor versions and the models' commit.

## When to run what

| You changed | Run |
| --- | --- |
| A rendering or material feature | The quality suite for its models, before and after: `node tools/bench.ts --suite quality --models A,B --tolerance-from <run>`. |
| Culling, sorting, uploads, instancing, shadows or lights | `node tools/bench.ts --quick --suite render`, builds interleaved, on a quiet machine; the viewer's scenes with `tools/shot.ts` for the pixel-identical check. |
| Anything that could allocate per frame | `tools/shot.ts` heap growth over 300 frames, and the heap window of the render benchmark. |
| Packing or loading | The `load` scene. |
| The physics step | `npm test`; `node test/physics/pile-gate.ts --json` before and after, then `--compare`; `node tools/bench-physics.ts` for the work per step. The cross-engine suite for a claim about speed. |
