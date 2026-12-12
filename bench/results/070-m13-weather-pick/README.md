# Weather-map picking allocation follow-up

The [earlier installed weather-map profile](../070-m13-weather-allocations/README.md) counted 501,960 WebGPU and 582,928 WebGL 2 sampled bytes underneath the application’s `selectAt` after the panel change. That scope includes ray construction and camera fitting. Within it, `pickMeshes` accounted for 461,556 and 528,900 bytes respectively, with 439,800 and 528,900 bytes beneath `testInstance`. These counts are JavaScript allocation samples from the same raw traces.

`createMeshHit` runs once before input starts. The reused record and its point, normal and UV arrays are filled in place. The picker builds mesh data, static placement data and BVHs when preparing the scene. The traversal uses existing typed-array scratch for local rays, slab output and the BVH stack. The weather call omits the optional mask. It therefore takes the all-visibility path and returns the instance set's existing visibility buffer without initializing a masked-view scratch. The sampled `testInstance` function directly performs scalar arithmetic, calls the slab test, updates the hit record and writes numeric values into existing arrays.

## Focused browser probe

Use the installed weather stage (`070-m13-weather-allocations/stage.mjs`) with package revision `4a826e1d` and weather revision `10d7b69`. Apply `instrument.mjs` to the staged `site/src/weather-map/main.js`. This replaces the scheduled application selection action with a ray cast against the same animated camera and the same glasshouse meshes, omitting the post-hit camera fit and cut. It uses the same ray and output record across calls and checks all submitted hits have a positive finite distance.

- Control builds the same projected ray every 60 frames. It skips submitting it to the scene.
- Sparse also submits that ray to the installed mesh picker every 60 frames.
- Preheated keeps the sparse measurement cadence and submits 32 extra real picks per frame through frame 119, before sampling starts.

All runs use the same headful Linux Chrome flags as the [previous profile](../070-m13-weather-allocations/README.md) on h3, the same package and cloud hashes, 300 normal scene warm-up frames, 600 requested measurement intervals and the existing 512-byte mean heap sampling interval, including collected JavaScript allocations and the recorder’s positive control. Example invocation follows.

```sh
node bench/results/070-m13-weather-pick/instrument.mjs /path/to/installed/site/src/weather-map/main.js
node tools/shot.ts --root /path/to/installed/site --headful --mode plain --size 960x600 \
  --page examples/weather-map/index.html --url-params 'backend=webgpu&allocations=motion&pickProbe=sparse' \
  --frames 600 --allocation-warmup 300 --heap-sampling 512 --out /path/to/reports/webgpu-sparse.png \
  > /path/to/reports/webgpu-sparse.json
node bench/results/070-m13-weather-pick/summarize.mjs /path/to/reports
```

Source attribution is based on stack membership, so scopes overlap. Branch totals include the full `profileRay` path to detect samples that move between inlined functions. A stack reported at a JavaScript function entry does not identify an object’s type or the individual instruction responsible.

## Results and decision

The WebGPU ray-only control recorded 11,012 sampled bytes under `profileRay`, with zero under mesh picking. The sparse run recorded 462,600 bytes in that branch and 421,152 bytes beneath `testInstance`. After 3,808 warm-up picks on the same scene, the sparse measurement recorded 516 bytes in the entire branch and zero beneath `testInstance`. Each launch passed its positive sampling control and returned the expected hits.

WebGL 2 followed the same pattern. The control recorded 13,464 sampled branch bytes. Sparse recorded 547,228 branch bytes and 532,524 beneath `testInstance`. The preheated launch recorded 1,032 branch bytes and zero beneath `testInstance`. Sparse and preheated returned identical summed hit distance across 16 scheduled queries. All eight captures passed with zero GPU errors and late compiles.

A second WebGPU sparse/preheated pair enabled Chrome `--js-flags=--trace-opt`, redirecting Chrome's stdout to capture V8 compiler messages. It reproduced 451,188 branch bytes and 413,892 under `testInstance` in sparse, with zero samples in either scope after preheating. Both launches completed 16 scheduled queries and returned identical summed hit distance, 41.57548204571965. The sparse launch compiled `enterBox` to Maglev and emitted no optimization message for `testInstance` or `pickMeshes`. The preheated launch completed TurboFan optimization of all three.

This reproduces the cost in a selection-only branch, isolates it from ray construction, camera fit and BVH preparation, and ties it to the browser’s optimization state. Temporary boxed numbers during scalar evaluation are consistent with the signal. The sampling protocol gives no object-type breakdown to distinguish those from other V8 allocation at these sites. The engine sources and normal frame work are unchanged. Extra picks in the probe are strictly diagnostic. The sparse user case still has measurable allocation samples, so this evidence does not close the zero-allocation criterion.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m13-weather-pick/`, including `instrument.mjs` and `summarize.mjs`. The staging script is `bench/results/070-m13-weather-allocations/stage.mjs` at the same commit.
