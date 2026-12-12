# Warmed stepper and 2D camera allocation profiles

Four Chrome 158.0.8127.107 launches on h3 used revision `f8c32343fdefce8ae121a381203179f05527b7ea`. The two camera cases started the requested WebGPU and WebGL 2 backends on the Radeon AI Pro R9700. The stepper cases ran JavaScript without renderer work. All launches completed with zero GPU errors.

- **M8** executes the native workload from the existing 500-anchor camera timing harness. Each of the 60 updates zooms around the cursor, clamps the camera and projects all 500 world anchors into the reusable output. The first update of each sweep also fits the same 448 × 252 board to the portrait viewport at DPR 1.35. Both backends finished with the same sampled projected coordinate and 28 visible anchors. This profile covers the harness's unsnapped camera, with no DOM positioning or rendering in the sampled operation. [Shared camera workload](../../examples/2d-check/camera-timing.ts)
- **M2** executes 64 advances per animation frame using the public `Stepper` at 40 Hz, with a 16-step cap and a trace that includes a 500 ms stall. A caller-owned callback updates an existing byte array. Each advance copies it into an existing caller-owned snapshot and stores `steps`, `droppedTime` and `fraction` in a reused numeric buffer. The budgeted case uses a 2 ms budget and a caller clock that advances by 1 ms per tick. Both cases dropped time on 7,304 observed input frames. The cap-only case recorded 160,688 simulation ticks and the budgeted case 65,736, including warmup. [Workload](../allocations/controls.ts)

| Lane | Nominal measured operations | Bytes sampled on engine stacks | Bytes sampled on the positive control | Raw report |
| --- | ---: | ---: | ---: | --- |
| M8 WebGPU | 36,000 updates, 600 fits | 1,295,580 | 1,498,152 | `m8-webgpu.json` |
| M8 WebGL 2 | 36,000 updates, 600 fits | 1,358,268 | 1,546,616 | `m8-webgl2.json` |
| M2 step cap | 38,400 advances and snapshots | 18,648 | 1,578,176 | `m2-cap.json` |
| M2 step cap and budget | 38,400 advances and snapshots | 31,080 | 1,505,600 | `m2-budget.json` |

The heap sampler warmed each launch for at least 300 animation frames and requested 600 more. The page advanced 604–605 times during sampling and the recorder tail. The mean sampling interval was 512 bytes, with objects collected by both minor and major GC included. The named positive control allocated 8,192 temporary `Uint8Array(64)` instances and exceeded the recorder's 128 KiB acceptance floor in every profile. Under an exponential sampling model, about 1.5 KiB of cumulative allocation at a site gives a 95% chance of at least one sample. That is about 0.04 B per nominal update or advance for a recurring site, or 2.6 B per fit. These are statistical sensitivity estimates. Rare allocations can go unsampled. [Recorder](../../tools/shot.ts)

**Source attribution.** The M8 profiles attributed about 95% of sampled engine-stack bytes to `clampCamera`. The rest were on `fitCamera`, `constrainOrigin` and numeric `min`/`max` calls. Those paths perform scalar calculations, read dimensions and write numeric fields on the existing camera. The M2 samples were entirely on the numeric `fraction` getter. `advance` and the snapshot path reused their state. There were no samples whose stack indicated an engine-created per-update object, array, closure or buffer. The remaining samples are consistent with V8 boxing at numeric call sites. CDP reports estimated bytes and stacks without object types, so these captures leave the total V8 heap allocation above zero. [Camera helpers](../../src/2d/engine.ts#L371) · [Camera fields](../../src/2d/camera.ts#L47) · [Anchor projection](../../src/ui/anchors.ts#L227) · [Stepper](../../src/core/stepper.ts#L61)

To reproduce on h3, source the hardware Chrome environment and use scratch space on the storage volume. Run the build and capture under the host's benchmark lock.

```sh
node --input-type=module -e 'import { build } from "./tools/build.ts"; await build({ root: process.cwd(), outDir: process.argv[1], dirs: ["src", "shaders", "bench/allocations", "examples/2d-check", "examples/lifecycle"] })' "$work/site"
for params in backend=webgpu backend=webgl2 stepper=1 'stepper=1&budgeted=1'; do
  node tools/shot.ts --root "$work/site" --page bench/allocations/controls.html \
    --mode plain --size 391x739 --url-params "$params" --frames 600 \
    --allocation-warmup 300 --heap-sampling 512 --timeout 60
done
```

The focused Node suite passed 14/14 and both TypeScript projects passed at the same revision.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m2-m8-allocations/`.
