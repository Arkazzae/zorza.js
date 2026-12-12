# Installed weather-map allocation checks

The [earlier warmed browser profile](../070-browser-allocations.md) measured a small volume-and-pillar fixture. The [installed M5 weather report](../070-m13-installed-2d.md#exercised-worlds-and-weather-on-apple-m5) exercised the panel and pick. This measurement joins those two checks on the actual installed weather-map app.

Both versions used the same `zorzajs@0.7.0-dev` tarball built at `4a826e1d`. The app loaded the public exports from `node_modules/zorzajs/dist`, plus the cloud pack from the example. The before example is `9333161e`. The after example is `10d7b69`. It reuses the viewport object passed to `frameBounds` and skips the panel CSS assignment if the exact offset and the orientation are unchanged. The change retains the original interpolation and the transform assignment whenever either input changes. Both variants use identical renderer and density upload code.

The h3 Linux runs used headful Chrome 158.0.8127.107 under Xvfb on Ryzen 9 9900X and AMD RDNA 4 with `--enable-unsafe-webgpu --enable-features=Vulkan --use-angle=vulkan --ignore-gpu-blocklist`. The 960 × 600 profiles used 300 warm-up frames and 600 requested measurement intervals, with the existing Chrome heap sampler at a 512-byte mean interval and minor/major collection enabled. GPU timestamps were disabled. The steady control used the same glasshouse focus, anchor count and live 16³ R8 smoke writes as the motion workload. The latter toggled the real panel state every 60 frames and called the same selection handler as a canvas click at frame 12 of each cycle, while the panel was still moving. The separate public `exercise=1` runs checked the default whole-map camera, panel and glasshouse pick.

The staging script serves only the application module at `/src/weather-map/main.js` so the existing sampler retains its stacks. The installed engine retains its package URLs. The summary attributes each retained stack to its deepest recognized application or installed-engine frame. It keeps bytes outside either set separate. This residual includes recorder and runtime work without a recognized source. Browser allocations initiated by a recognized call can appear on that app or engine stack. The reports describe estimated sampled JS sizes and source attribution. They cannot identify every native object or prove exhaustive absence of allocation.

To reproduce, build one candidate tarball and run `node bench/results/070-m13-weather-allocations/stage.mjs /path/to/candidate.tgz /path/to/new-stage` once per source variant from its repository root. Run the recorder against each installed site. Use both backends and repeat with `allocations=motion`. For the functional checks use `exercise=1` in place of `allocations=steady` and omit the three sampling options. Save each report as `<before|after>-<webgpu|webgl2>-<steady|motion|exercise>.json` and pass their directory to the summary script.

```sh
node tools/shot.ts --root /path/to/installed/site --mode plain --size 960x600 \
  --page examples/weather-map/index.html --url-params 'backend=webgpu&allocations=steady' \
  --frames 600 --allocation-warmup 300 --heap-sampling 512
```

## Results

Sampled bytes are totals over the indicated measurement interval. App, installed engine and outside source scopes are mutually exclusive. The positive sampling controls are listed separately in the machine-readable summary. Each row represents one independent browser launch.

| Backend | Workload | Variant | Measured frames | App bytes | Engine bytes | Outside bytes | Panel CSS writes |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU | Steady | Before | 605 | 142,228 | 1,715,816 | 89,232 | 912 |
| WebGPU | Steady | After | 605 | 111,900 | 1,704,928 | 101,604 | 1 |
| WebGPU | Motion | Before | 605 | 160,984 | 2,308,200 | 81,448 | 912 |
| WebGPU | Motion | After | 605 | 168,636 | 2,323,960 | 89,112 | 911 |
| WebGL 2 | Steady | Before | 605 | 139,556 | 1,762,292 | 82,052 | 915 |
| WebGL 2 | Steady | After | 605 | 115,008 | 1,787,512 | 87,708 | 1 |
| WebGL 2 | Motion | Before | 606 | 169,752 | 2,111,580 | 79,844 | 916 |
| WebGL 2 | Motion | After | 605 | 166,552 | 2,157,604 | 78,284 | 915 |

The exact CSS-write counters include warm-up and a few frames used by the recorder. Each motion launch changed the panel state 16 times and completed 15–16 picks through the real selection path. Each launch wrote one 4,096-byte R8 source per update, for 911–916 smoke writes through startup and sampling. The renderer's aggregate upload counters also include other traffic. All four public exercises passed and all twelve launches reported zero GPU errors and late compiles. Maximum safe-area projection error across the eight profiles was 0.000114 CSS pixels.

The steady panel saved 911 WebGPU and 914 WebGL 2 style assignments. While the panel moves, the example still formats each changing transform. Samples directly attributed to `fit` were 1,064 bytes on WebGPU and 1,584 bytes on WebGL 2 before reuse, and zero on both afterward. Total app sampling in motion changed in opposite directions between backends, so the trace establishes the removal of one options-object construction per fit and the steady style writes, with no measured net allocation reduction in motion.

After the change, engine stacks reached from selection accounted for 501,960 bytes on WebGPU and 582,928 bytes on WebGL 2 in motion, with `testInstance` the largest individual stack on both. The moving anchor DOM adapter accounted for 44,316 and 44,300 bytes respectively. Stacks reached from `writeVolume` recorded 10,384 bytes on WebGPU and no samples on WebGL 2 in motion. This size is the sampled JavaScript allocation estimate and does not measure video memory or native upload allocation. The steady renderer also produced samples at `lookAt` on WebGPU and `pointAttributes` on WebGL 2. Source attribution identifies the call stack, with limited visibility into V8 and browser internals. The zero-allocation criterion for the installed workload remains open. [Focused follow-up on sparse picking and V8 optimization](../070-m13-weather-pick/README.md)

The tarball SHA-256 was `73cbff85842c8d0e58163d81c67fe5d52337e91201f96808364a4f46a30ef6a6`. Both installed sites used the same cloud pack, SHA-256 `93fb64aae48fc1901d09a124bbea8aab54951bba31eb137ff074f00f00f81743`.

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-m13-weather-allocations/`, including `stage.mjs` and `summarize.mjs`.
