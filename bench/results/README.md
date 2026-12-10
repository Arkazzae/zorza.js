# Published benchmark results

## 0.7.0 in progress

| Workload | Result |
| --- | --- |
| [0.6.0 renderer baselines](070-baseline.md) | Stock 2D, physics2d and packaged Demo captures. The Mac timing gates are pending. |
| [Linux baseline and browser checks](070-linux.md) | Strict 50-launch 3D baseline on R9700, dual-backend candidate fixtures and Firefox WebGL 2 smoke coverage. |
| [Safari WebGL 2](070-safari.md) | Seven candidate smoke fixtures on macOS, including HDR bloom, targets, volumes and framing. |
| [Render targets and capture](070-2d-targets.md) | Asynchronous readback, concurrent captures, forced loss and diagnostic capture costs. |
| [Data textures and colour maps](070-2d-data.md) | All four GPU data formats checked against CPU output. |
| [2D cameras and anchors](070-2d-cameras.md) | Zoom and label accuracy at fractional DPR on both backends. |
| [Shape batches and blend modes](070-m3-shapes.md) | Capture probes pass on both backends. Paired release timing is pending. |
| [Installed examples](070-m13-installed-2d.md) | Twelve M5 launches checked sandbox, artillery, weather and renderer fixtures from the installed tarball across both GPU backends. |
| [Demo pilot](070-demo-pilot.md) | A WebGL 2 guest edited the shared world in a WebGPU-hosted room. The candidate preserved the simulation hashes. |
| [2D timing comparisons](070-2d-features.md) · [Diagnostics](070-2d-feature-diagnostics.md) | Paired workloads, A/A controls, capture costs and comparison images. |
| [HDR and SDR bloom](070-m7-bloom.md) | Capture parity, pass and target counts, and timestamp samples on all three renderer paths. |
| [Chunked world surfaces](070-m9-surfaces.md) | Dirty upload counts, terrain page culling and fractional-zoom seam checks on both backends. |
| [Fixed-rate stepping](070-m2-stepper.md) | Node and Chrome trace parity, including workers. Nine AC-powered Chrome pairs tied within a broad A/A margin. Machine-quiet verification is pending. |
| [Safe-area framing](070-m10-safe-area.md) | Perspective and orthographic crop parity on both backends. Paired release timing is pending. |
| [Volume pass](070-m11-volumes.md) · [Cloud timings](070-volume-diagnostics.md) | Depth, lighting, glass and transparent coverage checks. Initial M5 WebGPU timings favoured slices at both resolutions. |

## 0.6.0 on Apple M5, in progress

| Workload | Result |
| --- | --- |
| [Pack loading with compressed textures](060-pack-loading.md) | The example pack loads its BC7 and BC5 variants, or its images on a device without BC, on WebGPU and WebGL 2. The variants keep the two textures at a third of their resident bytes. Every level matches the reference decoder, and scene builds take no longer. |

## 0.5.0 on Apple M5

| Workload | Result |
| --- | --- |
| [Render comparisons](050-macos-render-parity.md) | Fog, 500 projected HTML labels and a live 1,000-box pile agree across all 45 candidate frames. Three.js WebGL also passes the 500-light scene. |
| [Ambient light and animation](050-s15-s2-look-parity.md) | 48 additional comparisons agree across WebGL and Babylon WebGPU FAST for the ambient and layered animation fixtures. |
| [glTF and lighting registry](g6-khronos-full-quality.json) | 47 of 51 cases agree. The reference renderers differ in three cases. Zorza omits the copper pot's clearcoat in one case. |
| [3D physics](050-physics-release.md) | Zorza and Jolt retained all 1,000 boxes in the container. Zorza had the shorter mean step in all nine pairs in each runtime. |
| [Native 2D and Demo](050-native-2d.md) | Pixel comparisons, upload sizes, Node and Chrome replay, and Demo host and guest state. |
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

Each report identifies the revision, workload and conditions for its measurements. To reproduce a suite, see the [benchmark commands](../README.md).
