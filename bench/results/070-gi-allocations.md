# Diffuse GI live-update allocations

The h3 hardware fixture used Chrome 158.0.8127.107 and a forced WebGPU or WebGL 2 backend on RDNA 4. With timestamps off, it drew the same room in direct-only mode, with a baked irradiance grid, and with an eight-probe solve and upload on every frame. The grid contained 64 probes and each probe traced 64 directions. The live path invalidated the same point light each frame and reused the input light, upload descriptors and typed-array views. The two renderer snapshots were `38bf140` and `eb9a7f2`, both with the visible receiver fixture at `c4b6281`.

| Workload | WebGPU sampled bytes | WebGL 2 sampled bytes |
| --- | ---: | ---: |
| Direct-only control | 702,040 | 586,232 |
| Baked grid, no updates | 690,648 | 604,856 |
| Live producer + upload, before | 15,818,656 | 15,795,624 |
| Live producer + upload, after | 1,554,480 | 1,483,408 |

Each profile warmed for 300 frames, then sampled a 200-frame request at a 512-byte mean interval. All eight launches detected the allocation control (1.46–1.58 MB sampled), included objects collected by minor and major GC, and reported zero GPU errors and late compiles.

The previous uploader walked the irradiance typed array with an iterator and constructed a range tuple. Indexed validation and a reusable range record remove those explicit hot-path allocations. Light updates now validate into scalars before modifying the copied light. Producer calls can supply reusable result storage, and the original `update(maxProbes)` still returns an independent snapshot. Reusable float64 ray and local-ray records also bypass the high-volume scalar call boundaries identified by the profiler while keeping traversal and arithmetic order. Together the changes reduced sampled live-update bytes by 90% on WebGPU and 91% on WebGL 2.

On both backends the live GI image matched static GI and differed from the direct-only control. The original and revised live screenshots matched byte for byte within each backend. Initial grid initialization uploaded 8,256 bytes, and later uploads added exactly 128 bytes per reported updated probe throughout each run. A separate point/directional light replay with a five-probe budget matched all irradiance, visibility, packed-buffer bytes, update records and ranges after every step. Its combined SHA-256 was `30b1b95d6e6227df7ffb041198f8cd314463bedabab56c3ef2a4ed96d13449ef`.

The largest remaining GI-attributed samples are in scalar packing validation and ray math. CDP records sizes and stacks and source inspection supplies the attribution. The sampled workload still has nonzero engine-attributed bytes and leaves an exhaustive zero-allocation criterion unproven. The test covers repeated point-light updates and steady range uploads. Explicit grid creation, changing grid geometry, resize, capture and other workload budgets are outside this sample.

Build `bench/gi/allocations` with `src`, `shaders` and `examples/lifecycle`, then use the warmed recorder. The controls use `mode=direct` and `mode=steady`.

```sh
node tools/shot.ts --root site --mode plain --size 256x192 \
  --page bench/gi/allocations/index.html --url-params 'backend=webgpu&mode=update' \
  --frames 200 --allocation-warmup 300 --heap-sampling 512
```

## Installed 0.7.0-dev follow-up

The h3 follow-up installed a production tarball of `07e7f046` in a clean consumer directory. Chrome 158.0.8127.107 ran with Vulkan on the RDNA 4 host, forcing WebGPU or WebGL 2 for each launch. The fixture imports the package's emitted modules. A distinct Chrome process warmed each mode for at least 300 frames. Heap sampling then covered exactly 200 rendered frames, one seed frame and 199 recorded intervals. The fixture pauses rendering while the recorder is installed and after those 200 frames, so the positive control and screenshot add zero workload frames to the denominator. The first order runs the table top to bottom on WebGPU and bottom to top on WebGL 2. The second order reverses each backend's mode order.

| Mode | Baked receiver | CPU solve | Range upload |
| --- | --- | --- | --- |
| Direct | Off | Off | Off |
| Steady | On | Off | Off |
| Producer | On | 8 probes/frame | Off |
| Receiver | On | Off | 8 probes/frame |
| Update | On | 8 probes/frame | 8 probes/frame |

The comparison uses the same fixed light, camera and two-mesh fixture as the preceding allocation check. Each producer window traced 102,400 primary rays and 12,725 shadow rays for 1,600 updated probes. Each upload window submitted 200 ranges of eight probes and recorded 204,800 uploaded bytes from the receiver's byte counter. The update fixture provides caller-owned output and reuses the upload descriptors and typed-array views. The default `update(maxProbes)` returns a new result snapshot. Moving an occluder with `setMeshTransform` copies a validated position tuple. This fixed-light fixture covers the caller-owned live path. [Producer API](../../src/gi/index.ts#L182) · [Mesh transform](../../src/gi/geometry.ts#L58)

| Mode | WebGPU sampled engine B/frame | WebGL 2 sampled engine B/frame |
| --- | ---: | ---: |
| Direct | 3,523–3,575 | 2,968–3,126 |
| Steady | 3,495–3,505 | 2,989–3,053 |
| Producer | 18,836–19,295 | 18,547–18,874 |
| Receiver | 6,085–6,258 | 5,672–5,817 |
| Update | 21,778–22,045 | 21,200–21,446 |

The combined workload added approximately 18,100–18,600 sampled engine bytes per frame over its steady counterpart in the same launch order, about 2,270–2,320 B per updated probe. Stacks attributed 15,445–15,867 B/frame to the producer in the producer-only and combined lanes. That is about 1,931–1,983 B per solved probe or 26.8–27.6 B per ray including shadow rays. The largest stacks end in `DiffuseRayQuery.trace` and `bounce`, in pure JavaScript. Their stack sites are the function entries and the profile does not identify a particular operation or object type. Numeric boxing at scalar boundaries is consistent with the results. The difference from the preceding profile is descriptive because that run served source modules and used a workload window with a polling and control tail. [Traversal](../../src/gi/geometry.ts#L110) · [Bounce](../../src/gi/index.ts#L113)

The pure JavaScript grid writer added 2,717–2,867 sampled B/frame, or roughly 340–358 B per uploaded probe, in the receiver-only and live-update lanes. The backend upload wrapper accounted for 21–29 sampled B/frame on WebGPU and had no samples on WebGL 2. The baked receiver used the same leading frame stacks as direct-only, including shared camera and render work. These profiles leave the zero-allocation criterion open, and the diagnostic changes are confined to benchmark code. [Grid writer](../../src/render/irradiance-grid.ts#L83) · [WebGPU upload](../../src/render/irradiance-grid-webgpu.ts#L28) · [WebGL 2 upload](../../src/render/gl/irradiance-grid.ts#L36)

All 20 launches sampled the positive control at 1,478,304–1,576,792 B, reported zero GPU errors and late compiles, and fetched zero additional resources during collection. On each backend, all GI PNGs matched byte for byte across modes and orders, while direct-only produced a different PNG. Typecheck passed on h3. The archive contains the per-launch stack summaries, PNGs, validation script, and exact package tarball digest. These are h3 allocation diagnostics for the 64-ray fixed-light workload. The 512-ray moving room uses a separate timing protocol for M5 qualification.

The profiler estimates bytes on Chrome's sampled page JavaScript heap at a 512 B mean interval and includes objects collected by minor and major GC. It reports the call stack, while the JavaScript source identifies the stage. The grid packer runs in pure JavaScript before the backend upload call. The upload wrapper can include browser bindings. The profiler measures page heap allocations and leaves native driver and compiler memory outside its scope. Rare allocations can escape sampling. The positive control allocates 8,192 small typed arrays after the workload and retains only eight through the forced GC. Its signal verifies the profiler detects transient allocations at that scale. The table gives the observed range of two launches per cell. Those ranges describe repeatability and carry no statistical confidence level.

Prepare the installed fixture on h3 with Node 26 and the benchmark Chrome flags. Put the workspace, temporary directory and caches under `/srv/storage`. Acquire the shared lock for each group of Chrome launches.

```sh
node tools/build-package.ts --out "$work/package"
tarball=$(npm pack "$work/package" --pack-destination "$work" --quiet)
npm install --prefix "$work/site" --ignore-scripts --no-save "$work/$tarball"
node bench/gi/install-fixture.ts "$work/site"

export CHROME="$PWD/tools/chrome-xvfb.sh" CHROME_HEADLESS=0
export CHROME_FLAGS="--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist"
flock --close "$HOME/zorza-bench/bench.lock" \
  node tools/shot.ts --root "$work/site" --mode plain --size 256x192 \
    --page bench/gi/allocations/index.html \
    --url-params 'backend=webgpu&mode=update&measure=exact' \
    --frames 199 --allocation-warmup 300 --heap-sampling 512 --out "$work/update.png"
```

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-gi-allocations-installed-h3.tar.gz` and `bench/results/070-gi-allocations.json.gz`.
