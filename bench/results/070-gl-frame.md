# WebGL 2 frame allocation evidence for R3

Chrome 158.0.8127.107 ran on h3's Radeon AI Pro R9700 with WebGL 2 through ANGLE on Vulkan. The 320 × 200 high-tier [fixture](../../examples/gl-frame-alloc/scene.ts) moves eight instances every frame, uses display-space fog and casts directional and spot shadows. The one-view run uses a perspective camera. The two-view run draws the same scene through perspective and orthographic cameras side by side. GPU timestamps were disabled. Each case checked for forward and shadow draws and rejected GPU errors or late compiles.

The initial profiles used `6ed8917d`. The 300-frame follow-up measured the optimization in `cbbcea4c`. The 3,000-frame follow-up used `38e18926`, which includes that optimization. The renderer and fixture were unchanged. The additional recorder option for opaque iframe tests was off.

## Method and results

The recorder requested 300 frame intervals after either 300 or 3,000 warm-up frames. CDP sampled the JS heap at a mean interval of 512 bytes and included objects collected by minor and major GC. It counted a sample as engine-attributed when any frame on its stack came from `src/` or `shaders/`. The sampling window also includes the polling and control tail, so the rate uses the observed page-frame count. A separate positive control allocated 8,192 temporary typed arrays and was detected in every run. JS heap and ArrayBuffer backing-store growth were measured separately, after explicit GC at each endpoint.

| Revision | Views | Warm-up frames | Page frames | Engine-attributed sampled bytes | Sampled B/frame | Control sampled bytes | Heap growth after GC |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `6ed8917d` | One | 300 | 303 | 915,852 | 3,023 | 1,480,820 | 121,808 B |
| `6ed8917d` | Two | 300 | 302 | 908,592 | 3,009 | 1,519,876 | 39,428 B |
| `cbbcea4c` | One | 300 | 303 | 716,424 | 2,364 | 1,503,712 | 117,692 B |
| `cbbcea4c` | Two | 300 | 303 | 555,484 | 1,833 | 1,533,812 | 29,096 B |
| `38e18926` | One | 3,000 | 302 | 51,816 | 172 | 1,512,260 | 1,352 B |
| `38e18926` | Two | 3,000 | 303 | 83,916 | 277 | 1,512,584 | 872 B |

ArrayBuffer backing-store growth was 24 B in every run. The median `requestAnimationFrame` interval was 16.7 ms and p99 was 16.8 ms in all six runs. Those intervals show that the workload kept pace with refresh during these captures. They do not measure render time or GC pause cost.

## R3 assessment

At 300 warm-up frames, the optimization reduced sampled bytes per frame by about 22% for one view and 39% for two. The repeat no longer sampled the former `checkFloats`, `fitCascade` or `orthoBoxDepths` stacks. At 3,000 warm-up frames, the same revision sampled about 93% and 85% less again. The longer profiles no longer show the prominent `lookAt`, `updateAmbient` or `updateLocalPose` stacks. For two views, `updateCascades` accounts for 58,020 of the remaining 83,916 sampled bytes. It manipulates scalar numbers and reused storage. The profile does not identify a per-frame container allocation or an accumulating leak to fix there.

The [Node regression](../../test/render/gl-frame-alloc.test.ts) separates the engine loop from WebIDL and clock allocation by warming the fake context, measuring against a plain object with no-op draw calls, and replacing `performance.now` with a constant. It measured 0.64 and 0.33 B/frame with normal V8 optimization. Disabling Sparkplug, Maglev and TurboFan in the isolated diagnostic increased the estimate to about 78,257 and 175,457 B/frame even with those controls. That establishes sensitivity to optimization in the JS path. Chromium's warm-up pattern is consistent with that sensitivity. The CDP stacks alone cannot establish Chromium's optimization tier, sampler-induced deoptimization, or how much of a mixed stack belongs to WebIDL.

The isolated steady-state regression and real-browser profiles support R3 for this WebGL 2 workload. Chromium still samples allocations after warm-up, and the result does not establish a browser-wide zero-allocation guarantee. No further runtime change is supported by these captures. If a residual stack becomes significant, compare the same Chrome build and workload with real WebGL, a plain no-op context, and the clock stub separately. Collect optimization and deoptimization logs with and without heap sampling. Measure CPU time and GC pauses separately from the sampled bytes.

## Reproduction

Build the fixture with `node tools/build.ts` in a checkout configured for the same Chrome and hardware backend. Repeat with `backend=webgl2&views=1` for two views and with a 300-frame warm-up for the shorter control.

```sh
node tools/shot.ts --root dist --mode plain --size 320x200 \
  --page examples/gl-frame-alloc/index.html --url-params 'backend=webgl2' \
  --frames 300 --allocation-warmup 3000 --heap-sampling 512 --timeout 120
```
