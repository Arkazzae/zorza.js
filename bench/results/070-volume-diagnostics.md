# Volume workload diagnostics

Chrome 158.0.8127.36 on Apple M5 hardware, on battery. Each timing column shows the median of 24 frame samples inside one launch. Three native launches show the variance of this diagnostic. The timing gate requires nine clean AC groups with validated native controls.

| Workload | RGB RMSE, volume / slices | Density RGB RMSE | Silhouette RGB RMSE | Native A / B / C ms | Slices | Slice ms | Backdrop ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 1920 × 1080 cloud, WebGPU | 0.515 / 0.464 | 0.299 / 0.588 | 0.626 / 0.534 | 5.112 / 7.012 / 6.128 | 10 | 3.146 | 0.983 |
| 2560 × 1664 cloud, WebGPU | 0.563 / 0.624 | 0.672 / 0.757 | 6.402 / 2.467 | 11.829 / 13.500 / 10.912 | 8 | 4.129 | 2.032 |
| 1920 × 1080 cloud, WebGL 2 | 0.637 / 0.464 | 0.300 / 0.588 | 0.626 / 0.534 | 6.579 / 5.770 / 4.333 | 10 | 5.569 | 3.335 |

The slice count met the independent error tolerance for the full frame, dense pixels and the silhouette of the building that clips the volume. The WebGPU volume lanes took longer than slices at both sizes. At 2560 × 1664, slices also produced a lower error around the building silhouette. WebGL 2 overlapped the control range. The full GPU measurement includes forward A, volume integration, compositing, forward B and final output. No first-frame compile or GPU error was observed.

[1080 WebGPU](070-volume-diagnostics/cloud1080-mac-webgpu.json) · [1664 WebGPU](070-volume-diagnostics/cloud1664-mac-webgpu.json) · [1080 WebGL 2](070-volume-diagnostics/cloud1080-mac-webgl2.json)

| Corridor smoke, WebGPU | Clustered A / B / C ms | Flat ms |
| --- | ---: | ---: |
| 4 point and spot lights | 7.143 / 4.882 / 4.817 | 4.882 |
| 16 point and spot lights | 5.210 / 5.702 / 4.981 | 6.685 |
| 64 point and spot lights | 5.276 / 5.833 / 5.439 | 12.091 |

Both lanes upload 32,768 R8 bytes per frame and verify which light list rendered. The 4-light launches overlap. The 16- and 64-light controls show lower GPU busy time for the clustered path in these diagnostics. [4 lights](070-volume-diagnostics/lights4-mac-webgpu.json) · [16 lights](070-volume-diagnostics/lights16-mac-webgpu.json) · [64 lights](070-volume-diagnostics/lights64-mac-webgpu.json)

The cold 128³ test loaded the compressed, unpredicted density pack in 29.9–32.2 ms across native launches, compared with 39.3 ms for the 289,042-byte grayscale PNG. The 573,576-byte pack failed the payload-size criterion. Both decoded the same SHA-256 and displayed the same sampled RGBA pixel. The initial benchmark used default zlib with the smaller of unfiltered and Up-filtered encodings. Level 9 with the Up filter produces 286,387 bytes, versus 322,881 for adaptive filtering, 495,981 unfiltered, and 329,474 from Pillow 11.3.0 with optimization enabled. [Unpredicted pack diagnostic](070-volume-diagnostics/pack-mac-webgpu.json)

## Ground mist and Godrays

Three.js 0.187.0 GodraysNode with upstream depth-aware blending rendered the same perspective scene and building shadow casters. The calibration tested 44 combinations of density, sample count, render resolution and distance falloff. The best setting by whole-frame error used density 0.5, 80 steps and full resolution with falloff 2.

| RGB error vs ultra shadow reference | Medium Zorza | Closest Godrays |
| --- | ---: | ---: |
| Full frame RMSE | 1.128 | 18.850 |
| 487,042 shadow-shaft pixels RMSE | 1.996 | 10.436 |
| 1,308,239 pixels outside the mist signal RMSE | 0.444 | 22.424 |
| Mean red gain inside visibly lit mist | 28.959 | 25.733 |

The closest setting approached the reference gain of 29.199 in the mist region and lit much of the surrounding terrain. Godrays accumulates light through the shadow-camera frustum with a uniform density and does not sample the bounded 3D density field. The runner declined the matched comparison. Timings for the native shadowed A/B/C launches were 12.091 / 8.880 / 6.586 ms versus 8.389 ms for native unshadowed mist. This battery diagnostic leaves the extension gate open. [All Godrays settings and native timings](070-volume-diagnostics/shadows-godrays-mac-webgpu.json)

## Dynamic smoke and Linux supplement

Apple M5 corridor smoke at 1920 × 1080 matched an eight-slice stack on all four density phases. Worst-phase display RGB RMSE was 0.784 / 0.512 overall, 0.360 / 0.662 in visible density and 0.370 / 0.532 around the building silhouette. Native timings were 4.948 / 4.850 / 6.717 ms against 2.687 ms for slices and 0.983 ms for the backdrop. Every native frame uploaded 32,768 R8 bytes and the first frame reported zero late compiles. The comparator switched among four prebuilt slice atlases. GPU busy samples cover render and compute passes. [Apple M5 smoke](070-volume-diagnostics/smoke-mac-webgpu.json)

The WebGPU samples leave texture transfer outside the measured GPU busy intervals. A separate probe rewrites an eight-slice atlas during the frame sequence and compares its uploads and pixels with the resident control. [Smoke upload parity and measurement scope](070-volume-smoke-updates.md)

In the supplementary h3 cloud diagnostic, eight slices matched all three error probes at 1920 × 1080. The RDNA 4 WebGPU native controls measured 0.288 / 0.283 / 0.288 ms, with 0.238 ms for slices and 0.119 ms for the backdrop. [h3 cloud](070-volume-diagnostics/cloud1080-h3-webgpu.json)

## Glass and volumes

| 1920 × 1080 Apple M5, WebGPU | Combined A / B / C ms | Volume-only ms | Glass-only ms | Combined target bytes |
| --- | ---: | ---: | ---: | ---: |
| Panes at three smoke depths | 5.145 / 7.012 / 7.078 | 6.750 | 3.539 | 154,827,641 |
| Glasshouse in mist | 5.177 / 5.374 / 5.702 | 6.881 | 4.293 | 154,827,641 |

Combined frame costs stayed within the sum of the two separate frames in each diagnostic group, with zero late compiles. [Panes](070-volume-diagnostics/glass-mac-webgpu.json) · [Glasshouse](070-volume-diagnostics/glasshouse-mac-webgpu.json)

## Predicted density pack

At clean revision `7179410`, the cold 128³ asset benchmark used the production CLI's adjacent-slice predictor. The complete pack was 215,117 bytes against 286,387 bytes for the smallest tested PNG. All four launches reproduced the density hash and RGBA sample, with zero late compiles. Pack time was 45.7 / 54.6 / 52.6 ms and the PNG took 45.5 ms. The payload constraint passed for this fixture. The time-to-visible win remains open after this single battery group. [Predicted pack](070-volume-diagnostics/pack-predicted-mac-webgpu.json)

## Native ray optimization

On h3, three independent interleaved Chrome launches measured the emissive-only integral in `d5034b9` against `142b7bd`. Each launch reports its median of 24 GPU frames. The shader accumulates the same jittered density samples and applies Beer–Lambert attenuation once for the emissive ray. Lit media, engine fog and the small nonzero extinction approximation use the general loop.

| h3 scene | Before GPU ms | After GPU ms | RGB output RMSE | Maximum code difference |
| --- | ---: | ---: | ---: | ---: |
| 2560 × 1664 WebGPU cloud | 0.571 | 0.537 | 0.0030 | 1 |
| 1920 × 1080 WebGPU dynamic smoke | 0.266 | 0.251 | 0.0034 | 1 |
| 1920 × 1080 WebGL 2 cloud | 0.289 | 0.268 | 0.0032 | 1 |

The dynamic smoke path still transfers 32,768 R8 bytes per frame. The timing comparisons isolate the shader change and leave the matched-slice release verdict open. [Samples and RGB checksums](070-volume-diagnostics/native-ray-optimization-h3.json)

## Cold density reader on Linux

On Ryzen 9 9900X and hardware Radeon WebGPU, reconstructing the predictor in the private inflate buffer cut the cold density-decode median from 6.9 ms to 4.7 ms. The candidate kept the same 214,705-byte pack, 25% smaller than the 285,898-byte Up-filtered grayscale PNG on this host. Every browser launch matched the original density SHA-256 and displayed the same RGBA sample, with zero late compiles and GPU errors.

| Path | Median fetch-to-display | Density or sheet operation |
|---|---:|---:|
| Original buffered pack | 53.0 ms | 6.9 ms density decode |
| Candidate buffered pack | 49.8 ms | 4.7 ms density decode |
| PNG in candidate session | 58.8 ms | 14.5 ms bitmap, sheet read and slice extraction |

The primary native lane and the PNG lane each supply a median across three launches. The other native controls saw 6.8–6.9 ms density decode before the change and 4.7 ms afterward. Scene creation took roughly 37 ms on all paths. An isolated Node 26 decode replay alternated readers for 72 measured pairs, using the same compressed bytes and checking output equality. Median density decode fell from 4.00 ms to 2.78 ms. These Linux diagnostics leave the matched Mac release gate pending. [Cold browser and decoder data](070-volume-diagnostics/pack-cold-linux.json)

The separate compositor trial shared the depth penalty across equal-depth taps and skipped zero-radiance neighborhoods without temporal history. RGB captures were exact. Median GPU time changed from 0.571 to 0.575 ms for WebGPU cloud, 0.265 to 0.267 ms for WebGPU smoke, and 0.289 to 0.289 ms for WebGL 2 cloud. The renderer keeps the existing upsampling shader.

A later h3 WebGPU trial at `cb7df3c` resolved the opaque cloud's MSAA colour in the final volume composite and removed the empty forward B pass. Three interleaved before/after launches at each size measured median GPU busy time of 0.25210 → 0.25106 ms at 1920 × 1080 and 0.52776 → 0.52744 ms at 2560 × 1664. In the first 1080p pair, the 0.02744 ms forward B pass disappeared and the composite went from 0.03336 to 0.05992 ms. The resolve's cost moved to the composite on this adapter.

RGBA captures and all three reference-error metrics matched exactly at both sizes, including a separate warmed 1080p temporal capture. Both versions passed the same 29 combined shadow, local-light, glass, particle fade and temporal checks with identical probe readings. The animated screenshots were captured on different frame numbers. The trial leaves the renderer unchanged. These RDNA 4 timings do not establish the cost of the same pass structure on Apple M5.

The WebGPU ray-march scissor in `044f4df` reduced medians from 0.573 to 0.558 ms for large cloud and from 0.266 to 0.261 ms for dynamic smoke. RGB captures matched exactly. The rectangle includes every tent-filter and temporal neighborhood tap around the composite bounds. Clearing the march attachments keeps skipped texels empty in the history and in glass and particle coverage. The separate WebGL 2 scissor trial moved 0.290 to 0.289 ms and stayed out of the renderer.

The combined candidate passed all 29 browser fixture checks on each h3 backend, including shadow shafts, clustered local lights, glass, particle fade and temporal history. The odd-sized viewport test checks half- and quarter-resolution filter footprints. [Scissor timings and correctness probes](070-volume-diagnostics/native-ray-optimization-h3.json)

The weather-style streaming load also passed all four pack launches against the same PNG digest and display sample. Streaming reached the display in 50.5–51.3 ms, with 4.1–4.2 ms from parsed TOC to completed density. The PNG launch took 59.8 ms. The stream retains the predicted section for ordinary section readers and reconstructs each volume directly into a separate result. [Streaming diagnostic](070-volume-diagnostics/pack-cold-linux.json)
