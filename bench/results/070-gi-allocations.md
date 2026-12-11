# Diffuse GI live-update allocations

The h3 hardware fixture used Chrome 158.0.8127.107 and a forced WebGPU or WebGL 2 backend on RDNA 4. With timestamps off, it drew the same room in direct-only mode, with a baked irradiance grid, and with an eight-probe solve and upload on every frame. The grid contained 64 probes and each probe traced 64 directions. The live path invalidated the same point light each frame and reused the input light, upload descriptors and typed-array views. The two renderer snapshots were `cb7df3c` and `6f78958`, both with the visible receiver fixture at `400c433`.

| Workload | WebGPU sampled bytes | WebGL 2 sampled bytes |
| --- | ---: | ---: |
| Direct-only control | 702,040 | 586,232 |
| Baked grid, no updates | 690,648 | 604,856 |
| Live producer + upload, before | 15,818,656 | 15,795,624 |
| Live producer + upload, after | 1,554,480 | 1,483,408 |

Each profile warmed for 300 frames, then sampled a 200-frame request at a 512-byte mean interval. All eight launches detected the allocation control (1.46–1.58 MB sampled), included objects collected by minor and major GC, and reported zero GPU errors and late compiles. [Raw profile stacks](070-gi-allocations.json.gz)

The previous uploader walked the irradiance typed array with an iterator and constructed a range tuple. Indexed validation and a reusable range record remove those explicit hot-path allocations. Light updates now validate into scalars before modifying the copied light. Producer calls can supply reusable result storage, and the original `update(maxProbes)` still returns an independent snapshot. Reusable float64 ray and local-ray records also bypass the high-volume scalar call boundaries identified by the profiler while keeping traversal and arithmetic order. Together the changes reduced sampled live-update bytes by 90% on WebGPU and 91% on WebGL 2.

On both backends the live GI image matched static GI and differed from the direct-only control. The original and revised live screenshots matched byte for byte within each backend. Initial grid initialization uploaded 8,256 bytes, and later uploads added exactly 128 bytes per reported updated probe throughout each run. A separate point/directional light replay with a five-probe budget matched all irradiance, visibility, packed-buffer bytes, update records and ranges after every step. Its combined SHA-256 was `30b1b95d6e6227df7ffb041198f8cd314463bedabab56c3ef2a4ed96d13449ef`.

The largest remaining GI-attributed samples are in scalar packing validation and ray math. CDP records sizes and stacks and source inspection supplies the attribution. The sampled workload still has nonzero engine-attributed bytes and leaves an exhaustive zero-allocation criterion unproven. The test covers repeated point-light updates and steady range uploads. Explicit grid creation, changing grid geometry, resize, capture and other workload budgets are outside this sample.

Build `bench/gi/allocations` with `src`, `shaders` and `examples/lifecycle`, then use the warmed recorder. The controls use `mode=direct` and `mode=steady`.

```sh
node tools/shot.ts --root site --mode plain --size 256x192 \
  --page bench/gi/allocations/index.html --url-params 'backend=webgpu&mode=update' \
  --frames 200 --allocation-warmup 300 --heap-sampling 512
```
