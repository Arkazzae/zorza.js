# Published benchmark results

## 0.7.0

The [performance review](070-qualification.md) covers the first 11 complete rows on h3 and lists seven more in a separate supplement. The full qualification schedule stopped early.

### Baselines and browsers

| Workload | Result |
| --- | --- |
| [0.6.0 renderer baselines](070-baseline.md) | Stock 2D and physics2d captures. The 0.7.0 timings use Linux h3. |
| [Linux baseline and browser checks](070-linux.md) | Strict 50-launch 3D baseline on R9700, dual-backend candidate fixtures and Firefox WebGL 2 smoke coverage. |
| [R9700 hardware checks](070-gpu-preflight.md) | Comparison with the 0.6.0 tag, corrected image fixtures and installed-package checks on h3. |
| [Reference images](070-quality-preflight.md) | All 51 Zorza images per backend matched 0.6.0. The comparison with three.js and Babylon.js records the remaining differences. |
| [Safari WebGL 2](070-safari.md) | Seven candidate smoke fixtures on macOS, including HDR bloom, targets, volumes and framing. |
| [Stock renderer parity against v0.6.0](070-stock-parity.md) · [After the direct shader move](070-stock-parity-post-direct.md) | The h3 frame-180 pairs matched decoded RGB byte for byte, before and after direct shader setup moved to scene creation. |
| [S5 soft particles on h3](070-stock-3d-performance-h3.md) | Four WebGPU engines on the shared particle scene. With the opaque colour resolve change, the candidate spent 9.6% less uncapped GPU busy time than the baseline and 4.7% less than three.js. |

### 2D

| Workload | Result |
| --- | --- |
| [Render targets and capture](070-2d-targets.md) | Asynchronous readback, concurrent captures, forced loss and diagnostic capture costs. |
| [Data textures and colour maps](070-2d-data.md) | All four GPU data formats checked against CPU output. |
| [2D cameras and anchors](070-2d-cameras.md) | Zoom and label accuracy at fractional DPR on both backends. |
| [Shape batches and blend modes](070-m3-shapes.md) · [Debug CPU diagnosis](070-m3-shapes/debug-h3/README.md) | Capture probes pass on both backends. Paired release timing is pending. The h3 diagnosis splits debug segment drawing into preparation and submission. |
| [2D timing comparisons](070-2d-features.md) · [Diagnostics](070-2d-feature-diagnostics.md) | Paired workloads, A/A controls, capture costs and comparison images. |
| [HDR and SDR bloom](070-m7-bloom.md) | Capture parity, pass and target counts, and timestamp samples on all three renderer paths. |
| [Chunked world surfaces](070-m9-surfaces.md) · [Upload transport trial](070-m9-surfaces/transport-trial.md) | Dirty upload counts, terrain page culling and fractional-zoom seam checks on both backends. The h3 trial compares chunked, full RG8 and Canvas2D uploads of a half-settled board. |
| [Fixed-rate stepping](070-m2-stepper.md) | Node and Chrome trace parity, including workers. Nine AC-powered Chrome pairs tied within a broad A/A margin. Machine-quiet verification is pending. |
| [Safe-area framing](070-m10-safe-area.md) | Perspective and orthographic crop parity on both backends. Paired release timing is pending. |
| [Sprite hooks](070-m6-sprite-hooks.md) | An installed contour hook against a PixiJS custom mesh and Canvas2D. Every lane matched the CPU image byte for byte on h3. |
| [Fallback in an opaque sandbox](070-2d-opaque-fallback.md) | The installed `zorzajs/2d` entry in an opaque-origin iframe without WebGPU. |
| [Installed examples](070-m13-installed-2d.md) | Twelve M5 launches checked sandbox, artillery, weather and renderer fixtures from the installed tarball across both GPU backends. |

### Allocations

| Workload | Result |
| --- | --- |
| [Warmed browser allocations](070-browser-allocations.md) | Heap sampling of a 2D bloom fixture and a 3D volume fixture on both backends on h3. |
| [3D WebGL 2 frame profiles](070-gl-frame.md) | Chrome heap samples for one and two views after 300 and 3,000 warm-up frames. |
| [Stepper and 2D camera allocations](070-m2-m8-allocations.md) | Warmed profiles of the 40 Hz stepper and the 500-anchor camera sweep on h3. |
| [Weather-map allocations](070-m13-weather-allocations/README.md) · [Picking follow-up](070-m13-weather-pick/README.md) | The installed weather-map app before and after its panel change, then the allocations under its pick path. |
| [Diffuse GI live updates](070-gi-allocations.md) | Direct-only, baked and live-updating rooms on both backends, before and after the uploader changes. |

### Diffuse GI

| Workload | Result |
| --- | --- |
| [Traversal on h3](070-gi-traversal.md) · [Root-slab rejection](070-gi-traversal-away.md) · [Scalar incident colour](070-gi-traversal-incident.md) | The 512-ray room against pmndrs DDGI at matched quality. Each follow-up cut the standalone room probe's median update time by about 8%. The M5 qualification is pending. |
| [First serviced frame](070-gi-first-frame/README.md) | First-frame and 300-frame service times for five state changes against pmndrs/gi, with stage attribution. The formal M5 gate stays open. |
| [Irradiance receiver checks](070-gi-receiver.md) | A correctness diagnostic of the installed receiver on h3 for clear, partial and blocked probes, with the 22 package checks. |

### Volumes and glass

| Workload | Result |
| --- | --- |
| [Volume pass](070-m11-volumes.md) · [Cloud timings](070-volume-diagnostics.md) | Depth, lighting, glass and transparent coverage checks. Initial M5 WebGPU timings favoured slices at both resolutions. |
| [Cloud march without a detail texture](070-m11-cloud-detail.md) | One shader patch to the cloud march on h3 WebGPU. The trial's median was below the native baseline's, and the matched slice stack stayed faster at both sizes. |
| [Occupancy bricks](070-m11-brick-skip/README.md) | Skipping empty bricks in the base cloud workload. The experiment rejects this implementation for M11. |
| [Cold load of the density grid](070-volume-cold-pack.md) | A streamed Zorza pack against a PNG slice sheet. The pack saved 24.9% of the body bytes in the h3 diagnostic. The M5 timing verdict is pending. |
| [Smoke updates](070-volume-smoke-updates.md) | Live native density writes against slice-atlas uploads. Every phase matched on its first frame on h3. |
| [Glass and volume composition](070-glass-volume/report.md) · [Depth-resolved transport](070-glass-volume/depth-moment.md) | Pane timing, shared-work accounting and image references. The first-moment prototype supplies diagnostic data only. |

## 0.6.0

| Workload | Result |
| --- | --- |
| [Pack loading with compressed textures](060-pack-loading.md) | The example pack loads its BC7 and BC5 variants, or its images on a device without BC, on WebGPU and WebGL 2. The variants keep the two textures at a third of their resident bytes. Every level matches the reference decoder, and scene builds take no longer. |
| [Browser and embed coverage](060-browser-coverage.md) | Chrome on Linux and macOS with each backend forced, the installed package and the opaque-origin embed, with the cases left unverified. |
| [WebGL 2 visual parity on Apple M5](060-gl-parity-m5.md) | WebGL 2 against forced WebGPU at matched settings. Every frame, mask and post check is within its limit. |
| [WebGL 2 S1 silhouettes](060-gl-silhouette-resolve.md) | The S1 shadows miss on h3 comes from silhouettes, not shadows. |
| [Linux baseline against v0.5.2](060-m1-baseline-h3.md) | Milestone 1 images and timing of the development branch against the pinned v0.5.2 WebGPU baseline on h3. |
| [Physics](060-physics.md) | No 3D regression since v0.5.2. The 2D pile slowed slightly and is still 1.06× faster than Rapier 2D. |
| [Render CPU on WebGPU](060-render-cpu.md) | Engine CPU per frame against three.js, Babylon.js, PlayCanvas and v0.5.2, with the static10k regression and its fix. |
| [Download sizes](060-size.md) | Under Vite, Zorza.js has the smallest minimal-app start of the four engines on both backends. |

## 0.5.0 on Apple M5

| Workload | Result |
| --- | --- |
| [Render comparisons](050-macos-render-parity.md) | Fog, 500 projected HTML labels and a live 1,000-box pile agree across all 45 candidate frames. Three.js WebGL also passes the 500-light scene. |
| [Ambient light and animation](050-s15-s2-look-parity.md) | 48 additional comparisons agree across WebGL and Babylon WebGPU FAST for the ambient and layered animation fixtures. |
| [glTF and lighting registry](g6-khronos-full-quality.json) | 47 of 51 cases agree. The reference renderers differ in three cases. Zorza omits the copper pot's clearcoat in one case. |
| [3D physics](050-physics-release.md) | Zorza and Jolt retained all 1,000 boxes in the container. Zorza had the shorter mean step in all nine pairs in each runtime. |
| [Native 2D](050-native-2d.md) | Pixel comparisons, upload sizes, and Node and Chrome replay. |
| [Dense 2D pile](050-2d-pile-gate.md) | Both solvers met the 5 mm limit. Rapier ran faster in every validated pair at both Zorza solver caps. |

### Rendering evidence

| Workload | Reports |
| --- | --- |
| Bundle sizes | [A/A calibration](release-050-r1-bundle.md) and [cross-engine sizes](release-050-r2-bundle.md) |
| Renderer smoke tests | [Two resolutions and cold load](release-050-final-smoke.md) and [720p low tier](release-050-s9-low.md). Both reports flag background load. |
| Particles | [Closed-form animation](050-s5-particle-parity.md) and [rendered-depth controls](050-s5-rendered-depth.md) |
| Lighting and fog | [Shadow masks and bias](050-shadow-look-parity.md), [terrain RGB](050-terrain-rgb.md), [Zorza fog](release-050-s7-look-parity.md) and [PlayCanvas fog](release-050-s7-playcanvas-look-parity.md) |
| Optics | [Native bloom and depth of field](050-s6-native-optics.md) and [glass preflight](050-g6-low-preflight.md) |
| Streaming | [Tile handover and cold-load comparisons](050-stream-look-parity.md) |

### Physics evidence

[Initial 3D comparison with Jolt](050-o92-physics.md) · [2D support-island trials and replay data](raw/050-pile-support-islands/README.md)

Each report identifies the revision, workload and conditions for its measurements. The raw captures behind these reports are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/`. To reproduce a suite, see the [benchmark commands](../README.md).
