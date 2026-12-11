# Warmed browser allocation sampling

Chrome 158.0.8127.107 ran on h3's Radeon AI Pro R9700 with WebGPU (RADV) and WebGL 2 (ANGLE on Vulkan). The baseline was `62c1cd4` with the allocation harness from `f614c8c`. Both fixtures drew on their explicitly requested backend. The WebGL 2 bloom change was tested independently as `ca59931`.

The 2D fixture drew the active bloom chain, retained sprites, an emissive palette, and a circle rebuilt from a reused style. It uploaded the same byte to its data texture each frame. The 3D fixture drew an emissive volume behind an opaque pillar with a shifted safe area, then rewrote the volume using a reused 105-byte density buffer every frame. Fixture readbacks and target switches happened before profiling.

| Frame workload | Backend | Engine-attributed sampled bytes | Positive control sampled bytes |
| --- | --- | ---: | ---: |
| 2D bloom, baseline | WebGPU | 569,212 | 1,531,300 |
| 2D bloom, baseline | WebGL 2 | 245,576 | 1,507,416 |
| 2D bloom, after cache-hit change | WebGL 2 | 203,580 | 1,464,980 |
| 3D volume and safe area | WebGPU | 2,168,584 | 1,542,192 |
| 3D volume and safe area | WebGL 2 | 1,515,280 | 1,524,344 |

The recorder warmed each page for at least 120 frames and requested 600 more frame intervals while sampling. The renderer advanced 604–605 frames during each recorded interval and its polling and control tail. The Chrome heap profiler used a 512-byte mean sampling interval and included objects collected by minor and major GC. It observed a separate named control that allocated 8,192 temporary typed arrays. An engine-attributed stack contains a frame served under `/src/` or `/shaders/`. This includes browser allocations initiated by engine calls, such as WebGPU command wrappers, and timer readback work where enabled. These are estimated JS heap samples. The interval and control establish detection of frequent allocations in these runs. Small or rare allocation sites can go unsampled. [Allocation stacks and capture settings](070-browser-allocations.json)

On WebGL 2, the warm 2D bloom lookup had 54,944 sampled bytes on its `frame` stack. It declared two functions for target creation before checking an existing cached target. Moving the allocation work into a helper called only on a miss removed samples attributed to that stack in the repeat. The two screenshots were byte identical (SHA-256 `465853c54ebf970053e07dd4ca39856d05773f5bd382944038f56445e6e9a62c`), and the fixture's bloom and capture checks still passed. All five profiles reported zero engine GPU errors or late compiles. Other engine-attributed allocations remain. These cases do not establish exhaustive zero-allocation behavior for the browser or for features outside the fixture workload.

To reproduce, build the fixtures with `tools/build.ts` and run the warmed recorder. Repeat for `backend=webgpu` and for `examples/volume-check/index.html`.

```sh
node tools/shot.ts --root dist --mode plain --size 448x336 \
  --page examples/2d-bloom-check/index.html --url-params 'backend=webgl2&allocations=1' \
  --frames 600 --allocation-warmup 120 --heap-sampling 512
```
