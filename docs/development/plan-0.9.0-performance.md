# Performance tools for Zorza.js 0.9.0

[Release plan](plan-0.9.0.md) · [Engine statistics](../reference/stats.md) · [Profiler fixture](../../examples/profiler-check/README.md) · [Benchmark suites](../../bench/README.md)

**Draft.** The first milestone answers a practical question. If a camera turn misses its frame budget, can the developer find the slow frame, test one explanation and prevent the problem from returning? The package name, commands and example budgets below are proposals.

## P0. Record, reproduce and compare

### Timeline profiler

Start with the [existing trace collector](../../examples/profiler-check/profiler.ts) and [timestamp ring](../../src/gpu/timestamps.ts). Move collection into an optional `zorzajs/devtools` entry. The collector allocates a row per record, so reuse its attachment rules and write a preallocated ring. Prepared views run without GPU timers, and 3D WebGL 2 has none. Separate collection from the browser UI so a headless run can export the same data.

1. Keep a bounded, preallocated ring. Start with 240 submitted frames. Key a row by run, frame and view. Attach late GPU samples to the originating row and record arrival separately. Count expired, duplicate and dropped samples. Preserve skipped callbacks and distinguish them from submitted draws.
2. Show callback interval, caller time, engine CPU phases and GPU span on aligned tracks. Mark cuts, resolution changes, queue pressure, shader compilation, asset uploads and history resets. Support application spans for physics, animation, 2D and custom systems without importing those modules into the 3D runtime.
3. Show p50, p95, p99, worst frame, missed budget count and valid sample count. Keep nested CPU work and overlapping GPU passes separate. Never sum them to estimate total time. Show unavailable GPU timings as missing. A fence measures when work completes. Presentation latency requires a separate measurement. Take GPU pass timer names from a table, not from a fixed count of passes.
4. Pause on a spike and compare with a nearby ordinary frame. Export versioned JSON on demand with clock units, adapter, browser, backend, build, scene hash, camera track, viewport, scale, quality, warm-up, sample counts and active instrumentation. Exclude raw assets and frame images by default.

**First tests.** Replay the [synthetic trace](../../test/render/profiler-trace.json) and reproduce its interval p50/p95/p99 of 17/33/83 ms. Inject one delayed result, an out-of-order result, a stale view and a full ring. Run both backends and WebGPU with timers disabled. A missing measurement must never become a zero-cost pass.

### Reproducible A/B runner

Use the [benchmark runner](../../bench/README.md) for both the browser experiments and revision comparisons. Freeze inputs, clocks, random seeds, animation ticks, camera cuts, dynamic resolution and the initial temporal state. Restore the scene and warm each variant before timing. Measure startup and steady state separately.

- Establish repeat noise with identical A/A runs. Alternate A/B and B/A for at least five pairs. Retain raw runs, paired deltas in milliseconds and percentages, dispersion and p95. Report an inconclusive result when a change is within noise.
- Change a single variable per experiment. Compare CPU, GPU and frame intervals separately. Measure whole-frame impact with captures and overlays disabled. Collect images on a second replay at the same poses. Label deliberate quality reductions as diagnostic trials.
- Require a repeatable scene or an explicit application reset callback for automated reruns. If replay is unavailable, offer a trace and manual comparison. Restore settings after success, cancellation or error.

### Performance budgets in CI

Each project selects budgets by scene, device class, backend, resolution and quality. This illustrative 60 Hz profile requires GPU timers. It sets separate limits for CPU and GPU because their work can overlap.

```json
{
  "scene": "city100k",
  "backend": "webgpu",
  "resolution": [1920, 1080],
  "quality": "high",
  "limits": {
    "frameIntervalP95Ms": 16.67,
    "cpuP95Ms": 5,
    "gpuSpanP95Ms": 12,
    "peakTrackedGpuMiB": 512,
    "drawCallsMax": 1000,
    "lateCompiles": 0,
    "gpuErrors": 0
  },
  "relative": { "metric": "gpuSpanP95Ms", "maxIncrease": 0.03 }
}
```

Check absolute limits and changes against a pinned revision separately. Compare the same hardware, browser, scene and settings. Fail a confirmed breach. Mark a missing required timer, software adapter in a hardware run, unmatched input or insufficient samples as incomplete. A noisy result needs another run. Only a complete pass satisfies a required CI check. Include the failing metric, threshold, baseline, candidate and raw artifact paths in JSON and Markdown. Exercise the verdict logic with an injected slowdown and an unchanged build.

## P1. Inspect a frame and test a cause

### Frame debugger and memory inspector

Select one frame and view. Step through recorded passes and draws, linking each to the scene object or batch, material, pipeline variant, bindings, textures and output attachments. Show why adjacent draws could not batch. For a sealed render bundle, expose the record-time draw list where available. Mark unavailable details explicitly. Capture attachments only on request, with a byte cap.

Extend the [resource ledger](../../src/gpu/resources.ts) with opt-in owner labels and lifetime snapshots. Group textures, buffers, shadow atlases, histories and render targets by scene and view. Show current, peak and retained bytes, format, dimensions, sample count and last use. Count shared resources once. Distinguish tracked allocations from device-wide VRAM. Compare before load, after load and after release over repeated cycles. Verify that a deliberately retained texture appears with its owner and disappears after release.

### Diagnostic views

| Overlay | Question it answers | Check |
| --- | --- | --- |
| Overdraw, triangle density and light counts | Where do repeated layers, tiny triangles or local lights concentrate? | State what each diagnostic pass counts and whether it includes hidden fragments. |
| Shader complexity and sampled mip levels | Which materials or textures warrant a closer look? | Label static estimates and inferred mip levels. Confirm costs with a timed experiment. |
| Frustum, LOD, cluster bounds and Hi-Z | Why did an object disappear? | Freeze the original camera's decisions while moving an inspection camera. Show the rejected bound, reason and tested mip. |
| Motion vectors, reactive mask and history rejection | Why does a newly exposed edge leave a trail? | Inspect the first frame after a cut and the first visible frame through a doorway. |
| BVH traversal | Which rays visit the most nodes or triangles? | Count visits in a dedicated diagnostic shader. Exclude that shader from reference timings. |

### Performance Advisor and Analyze Scene

Start with a trace that exceeds a budget. Identify candidate costs from counters and run the smallest applicable experiments. For a slow camera turn, test shadow updates, then resolution, then a simplified material, each against the original. Other probes can isolate GI, post effects, batching, culling or animation frequency. Skip unsupported switches and explain why.

Rank repeatable findings by measured whole-frame savings. Show the affected frames, view, object or pass, the uncertainty, quality difference and a way to reproduce the experiment. Report unchanged results too. Lower resolution alone cannot identify a specific expensive shader. Never add savings from separate trials or silently apply settings. Retest any combination as a new variant.

**Acceptance test.** Plant a CPU update spike, a costly shadow refresh and a retained resource in separate fixtures. Require the report to identify the relevant frame or owner. A clean control must yield no confirmed recommendation. With timers disabled, preserve CPU evidence and flag GPU attribution as unavailable.

## P2. Replay, assets and regression dashboard

- **Frame capture and replay.** For deterministic scenes, save a bounded sequence of inputs, scene revisions, camera state and history warm-up. Replay from a known reset and compare selected frames. A trace alone supports inspection. Mark external video, unrecorded callbacks and other unreproducible inputs explicitly.
- **Shader inspector.** List variant keys, compilation and linking events, build time, first use and late compiles. Trace an unexpected variant back to its material and loading declaration. Check preparation coverage against the [startup rules](../../ARCHITECTURE.md).
- **Asset analyzer.** Extend [pack reports](../../src/pack/report.ts) for GLB and packed content. `zorzajs inspect` already reads packs; `analyze` adds GLB input and the estimates below. Attribute geometry, variants, texture dimensions, mip chains and estimated decoded bytes to assets. Flag duplicate resources and potential instancing groups. Confirm actual texture use and batch splits in a captured scene.
- **Regression dashboard.** Read local run artifacts. Compare revisions using matching profiles, graph p50/p95/p99, startup and peak bytes, and link outliers to traces and quality captures. Keep failed, incomplete and noisy rows visible.

The four proposed CLI commands share settings and report fields. Resolve the baseline to a commit hash and save it with each comparison.

```sh
npx zorzajs profile --scene city100k --out trace.json
npx zorzajs analyze scene.glb
npx zorzajs bench --compare main --scene city100k
npx zorzajs perf --budget performance.json
```

## Optimisation trials

Run these after P0 establishes a baseline. Each trial needs an isolated control, an image or behaviour check and a net benefit on its target workload. Preserve the ordinary path if the experiment fails.

| Trial | Control and measurement |
| --- | --- |
| Animation LOD and throttling | Keep existing [vertex skinning](../../shaders/forward.wgsl.ts). Compare reduced pose frequency and joint uploads against full-rate crowds. Verify root motion, events, attachments, shadows and motion vectors on return to view. |
| Texture streaming and asynchronous decoding | Compare coarse-first mip residency and bounded decode jobs against full loading. Track first usable frame, main-thread stalls, upload bursts and peak bytes. Exercise cancellation, eviction and missing data. |
| Resource pooling and frame graph | Record pass dependencies and first and last use. Reuse compatible targets with disjoint lifetimes. Exclude live histories and external views. Compare peak tracked bytes, CPU scheduling cost and output before adopting a broader frame graph. |
| Adaptive shadow budgets | Compare per-light refresh schedules and shadow LOD with current caching. Measure spikes, stale shadows and contact quality under moving lights and off-camera casters. |
| Pipeline preparation and instancing | Audit existing precompilation and batching first. Attribute late variants and batch breaks. Measure startup, draw count, upload cost and frame time before changing grouping or warm-up. |

## Release checks

- **Disabled.** Test installed 2D and 3D entries on both backends. No added startup transfer, static dependency on DevTools, per-frame allocation, GPU resource or extra pass when absent. Check the [package ceilings](../../tools/start-ceiling.json).
- **Recording.** Compare off, collection only, visible UI and capture separately. Target at most 2% median CPU overhead for collection alone on the agreed stress fixture, subject to the A/A noise check. Require bounded storage, no synchronous GPU wait and no retained resources after detaching twice.
- **Trust.** Recompute exported percentiles independently. Ensure a missing timer, wrong source frame or mismatched replay cannot produce a passing comparison. Confirm that overlays and captures never enter the timed control.
- **Delivery.** Publish a small example, trace format, budget schema, supported backend matrix and measured overhead. The first release requires P0 and P1. Qualify P2 features independently.
