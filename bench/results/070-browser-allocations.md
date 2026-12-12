# Warmed browser allocation sampling

Chrome 158.0.8127.107 ran on h3's Radeon AI Pro R9700 with WebGPU (RADV) and WebGL 2 (ANGLE on Vulkan). The baseline was `f532adf` with the allocation harness from `3d0a22a`. Both fixtures drew on their explicitly requested backend. The WebGL 2 bloom change was tested independently as `b3ecfe9`.

The 2D fixture drew the active bloom chain, retained sprites, an emissive palette, and a circle rebuilt from a reused style. It uploaded the same byte to its data texture each frame. The 3D fixture drew an emissive volume behind an opaque pillar with a shifted safe area, then rewrote the volume using a reused 105-byte density buffer every frame. Fixture readbacks and target switches happened before profiling.

| Frame workload | Backend | Engine-attributed sampled bytes | Positive control sampled bytes |
| --- | --- | ---: | ---: |
| 2D bloom, baseline | WebGPU | 569,212 | 1,531,300 |
| 2D bloom, baseline | WebGL 2 | 245,576 | 1,507,416 |
| 2D bloom, after cache-hit change | WebGL 2 | 203,580 | 1,464,980 |
| 3D volume and safe area | WebGPU | 2,168,584 | 1,542,192 |
| 3D volume and safe area | WebGL 2 | 1,515,280 | 1,524,344 |

The recorder warmed each page for at least 120 frames and requested 600 more frame intervals while sampling. The renderer advanced 604–605 frames during each recorded interval and its polling and control tail. The Chrome heap profiler used a 512-byte mean sampling interval and included objects collected by minor and major GC. It observed a separate named control that allocated 8,192 temporary typed arrays. An engine-attributed stack contains a frame served under `/src/` or `/shaders/`. This includes browser allocations initiated by engine calls, such as WebGPU command wrappers, and timer readback work where enabled. These are estimated JS heap samples. The interval and control establish detection of frequent allocations in these runs. Small or rare allocation sites can go unsampled.

On WebGL 2, the warm 2D bloom lookup had 54,944 sampled bytes on its `frame` stack. It declared two functions for target creation before checking an existing cached target. Moving the allocation work into a helper called only on a miss removed samples attributed to that stack in the repeat. The two screenshots were byte identical (SHA-256 `465853c54ebf970053e07dd4ca39856d05773f5bd382944038f56445e6e9a62c`), and the fixture's bloom and capture checks still passed. All five profiles reported zero engine GPU errors or late compiles. Other engine-attributed allocations remain. These cases do not establish exhaustive zero-allocation behavior for the browser or for features outside the fixture workload.

To reproduce, build the fixtures with `tools/build.ts` and run the warmed recorder. Repeat for `backend=webgpu` and for `examples/volume-check/index.html`.

```sh
node tools/shot.ts --root dist --mode plain --size 448x336 \
  --page examples/2d-bloom-check/index.html --url-params 'backend=webgl2&allocations=1' \
  --frames 600 --allocation-warmup 120 --heap-sampling 512
```

## Stock controls and timer-disabled follow-up

Chrome repeated the profiles with GPU timestamps disabled on h3. Each launch warmed for at least 300 frames and requested 300 sampled intervals at the same 512-byte mean interval. The stock page was built from the same fixture source against `v0.6.0` (`ec9611e`) and the candidate `75a8661`. It draws the eight sprites from the 2D fixture without bloom, shapes or a colour map and draws the same 3D pillar without the shifted projection or volume. The enabled fixtures retain the additional work described above. All four tag/candidate stock screenshot pairs match byte for byte on the same backend.

| Workload | WebGPU sampled bytes | WebGL 2 sampled bytes |
| --- | ---: | ---: |
| 2D stock at v0.6.0 | 84,036 | 60,096 |
| 2D stock at 75a8661 | 77,848 | 56,472 |
| 2D bloom, rebuilt circle and palette upload, timers disabled | 186,224 | 70,980 |
| 3D stock at v0.6.0 | 830,104 | 707,100 |
| 3D stock at 75a8661 | 829,020 | 711,276 |
| 3D volume, shifted projection and density upload, timers disabled | 846,140 | 699,404 |

All 12 follow-up runs detected the positive control and reported zero GPU errors. None sampled a timer stack. In the timer-enabled run, the WebGPU timestamp callback constructs a `Uint32Array` around mapped query results. The mapping and promise work sit outside the renderer's default timer-disabled lane. [Timestamp readback](../../src/gpu/timestamps.ts)

The 3D stock controls already contain the leading camera, culling, lighting and stats stacks. For example, WebGPU attributed 194,256 and 198,408 bytes to `lookAt` on the tag and candidate respectively. That function does scalar arithmetic and writes into its caller's existing matrix. The volume-specific scissor and uniform writers likewise write to reused arrays. The samples are consistent with V8 numeric boxing at those sites. CDP supplies sizes and stacks, so the object classification comes from source inspection. [Camera matrix](../../src/core/math/mat4.ts) · [Volume uniforms](../../src/render/volume-parameters.ts)

In the timer-disabled WebGPU bloom lane, `encode` attributed 87,196 bytes. The bloom pass descriptors and binding groups are prepared on target creation. The frame acquires WebGPU render-pass wrappers while recording commands. In WebGL 2, the repeat still showed no samples on the repaired bloom cache lookup. The remaining large stacks did not identify another candidate per-frame array, descriptor or closure in the inspected paths. [WebGPU bloom encoding](../../src/2d/bloom-webgpu.ts) · [WebGL 2 bloom lookup](../../src/2d/bloom-gl.ts)

The follow-up covers the two fixture paths and their stock controls. It leaves allocation behavior during explicit captures, resizing, GI updates and other feature combinations open. The profiles are diagnostic estimates from individual launches, and the totals do not establish an allocation regression threshold.

Build `bench/allocations` with each renderer revision, then use `bench/allocations/index.html` in the recorder. Add `3d=1` for the pillar or use `no-timers=1` with `allocations=1` on the enabled fixtures.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-browser-allocation-controls.json.gz` and `bench/results/070-browser-allocations.json`.
