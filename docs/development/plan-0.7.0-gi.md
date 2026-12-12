# Dynamic diffuse global illumination for 0.7.0

The candidate adds an opt-in world-space irradiance grid for indirect diffuse light. A surface facing away from a lamp can receive light reflected by a coloured wall, even when the wall is outside the camera view. The first implementation covers a bounded scene, opaque diffuse bounce geometry and one indirect bounce. The reference scene, update budget and receiver are shared across WebGPU and WebGL 2. This work has its own release decision.

## What the linked projects contribute

**pmndrs/gi** separates a WebGPU platform, DDGI and a screen-probe radiance cache. DDGI stores directional lighting and distance information at probes; the distance term addresses light crossing walls during interpolation. The implementation separates probe scheduling, changes to moving objects, history reset and stored fields. For Zorza the useful starting point is world-space DDGI: a bounded grid can be tested with the camera fixed or turned away from the source. A screen-space cache brings different memory, visibility and temporal requirements. [Technique comparison](https://github.com/pmndrs/gi/blob/fd25b5a5f33990a3d883a68f2299e880760134a0/docs/guides/ddgi-or-radiance-cache.md) · [DDGI implementation](https://github.com/pmndrs/gi/tree/fd25b5a5f33990a3d883a68f2299e880760134a0/packages/ddgi/src)

**norio/speedball-gi** is a showcase using the separate Speedball GI library. Its coloured court exposes colour transfer, while the ball pool exercises moving geometry and a moving light. Its settings expose rays per probe, grid density and history weighting; Sponza also combines reflections and post-processing. For a useful comparison in Zorza, isolate indirect diffuse light before enabling any reflections, AO, temporal AA or bloom. These example projects use WebGPU; Zorza's own receiver needs a verified WebGL 2 path. [Showcase and library link](https://github.com/norio/speedball-gi/tree/8fdacb41cf1d97c45ec941f807df70b6c1529f7d) · [Shared settings](https://github.com/norio/speedball-gi/blob/8fdacb41cf1d97c45ec941f807df70b6c1529f7d/src/gi_settings.js)

## Engine, producer and receiver

1. **Transport.** Trace visibility against the supported opaque scene geometry and evaluate outgoing diffuse light at lit hits. Define linear colour space, energy normalization, supported emitters and invalidation on motion. Cap work per update. Keep a deterministic high-sample reference independent of the runtime receiver. Report the cost and latency of both an initial solve and an incremental update.
2. **Receiver.** Supply bounded world-space probes with directional irradiance and visibility data. Interpolate irradiance for the surface normal with wall-aware weights. Add the indirect term once to diffuse shading. Verify metallic and unlit surfaces, the region outside the grid, and the expression used when the receiver already has a baked lightmap. Preserve the existing direct lights, environment response and material exposure. Document input layout, ownership, updates and resource disposal.
3. **Backend and off state.** Both backends must draw the same input grid and agree within the existing visual tolerance. Check behaviour on hardware with limited texture units or storage capacity and report it through the capability contract. A scene without GI must preserve its 0.6.0 image, pass count and steady-state resources. Keep the public engine free of a Three.js runtime dependency.

## Release evidence

| Fixture | What must be visible or measured |
| --- | --- |
| Diffuse transfer | A coloured wall tints a neutral receiver outside the footprint of direct light. Direct-only and neutral-wall controls separate the bounce from exposure and ambient colour. Rotate the camera until the source wall is off-screen. |
| Thin partition and motion | Measure light received on both sides of an opaque partition against the reference. Move the light or a rigid occluder, measure frames and time to converge, then inspect stale illumination and leaks. |
| Material and lifecycle | Inspect unlit, metallic, baked-lightmap and outside-grid controls. Repeat scene creation, grid updates and teardown. Capture both backends from an installed tarball. |
| Cost at matched quality | Record grid dimensions, rays, updated probes, error against reference, cold build time, CPU update and submission, GPU frame time, uploaded and resident bytes and p99. Keep camera, resolution, materials and exposure fixed. Compare off state to the stock path. For dynamic GI compare against a supported reference implementation at matched quality, with direct renderer costs reported separately. |

Correctness, the supported dynamic response and qualified performance on the M5 determine release eligibility. Record any unsupported scene or unavailable matched-quality comparison explicitly. Specular GI, environment reflections, screen radiance caches and multiple bounces are separate future decisions.

The installed hardware acceptance fixture and separate pinned DDGI quality and telemetry check are described in the [GI benchmark guide](../../bench/gi/README.md). These are separate from the stock M5 queue.

## Receiver-side quality trial

The red-open receiver is a quarter of the way from the front probe layer to a dark layer behind the receiving slab. Distance moments average over an angular lobe, so those dark probes can retain weight even though they are across the slab. The receiver now fades probes on the far side of the unperturbed surface normal. The fade spans one tenth of the shortest grid spacing and is applied independently of the distance moments. The producer's fixed 128-ray integration also under-samples the visible part of the narrow red relay. Increasing the ray count reduces that remaining error at additional CPU cost.

Single-launch h3 diagnostics used Chrome 158, AMD RDNA4 hardware and the same 702 probes, 72-probe update cap, independent Lambert reference and room states. The corrected captures passed the 13 room checks on both backends. Direct-only hashes matched the prior hardware captures, and the shutter and the opposite receiver behind the partition remained at zero.

A separate white slab passed all 10 controlled receiver checks on both backends. Far-side dark probes preserved the front colour, the reversed view of the slab stayed black, and a single credible front probe retained the constant field. Fully occluded corners stayed black. The neutral near-tangent test predicted 42.66 sRGB codes for all three channels and measured [43, 43, 42] on WebGPU and [43, 43, 43] on WebGL 2, within one code of the analytical result.

| Receiver and primary rays per probe | Backend | Red open RMS | Red partition RMS | Blue partition RMS | Blue open RMS | Cold producer (ms) | Slowest CPU update (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Distance moments, 128 | WebGPU | 0.014256 | 0.013446 | 0.003944 | 0.005919 | 36.9 | 5.6 |
| Distance moments, 512 | WebGPU | 0.006428 | 0.006028 | 0.007908 | 0.008088 | 113.9 | 15.5 |
| Front-side fade, 128 | WebGPU | 0.010794 | 0.010064 | 0.002705 | 0.004392 | 34.5 | 5.0 |
| Front-side fade, 128 | WebGL 2 | 0.010639 | 0.009905 | 0.002970 | 0.004538 | 32.8 | 4.8 |
| Front-side fade, 256 | WebGPU | 0.003227 | 0.001044 | 0.001536 | 0.004401 | 64.1 | 9.1 |
| Front-side fade, 256 | WebGL 2 | 0.003186 | 0.000910 | 0.001737 | 0.004592 | 58.6 | 8.8 |

Red restored reproduced red open and red shutter stayed at zero. At 256 rays, all three red-state RMS gaps were within 0.005 of the archived pinned DDGI results. The blue partition still exceeded that absolute difference because the candidate was closer to the independent reference by 0.007009 on WebGPU. The independent reference, default 128-ray settings and pinned absolute tolerance remain in force. Release qualification still needs an eligible matched-quality pair and clean M5 timing.

### M5 comparison at 512 rays

On 11 December 2026, Chrome 158.0.8127.36 ran the installed candidate at `e2fe20c6` and pmndrs/DDGI at `fd25b5a5` on the AC-powered Apple M5. Both engines met the image checks in all six room states and in the timed motion observations. The separate strict collection rejected three candidate launches for background CPU use and accepted zero pairs. The table records one additional diagnostic pair in candidate-first order.

| Five transitions over 300 frames | Zorza | pmndrs/DDGI |
| --- | ---: | ---: |
| Total update and draw service through GPU completion | 1174.5 ms | 1652.3 ms |
| Slowest first serviced frame after a transition | 21.5 ms | 6.9 ms |
| Frame interval p99 | 33.3 ms | 16.8 ms |
| CPU cores used by other processes | 0.66 | 0.71 |

Both timings exceeded the 0.5-core background limit. The spread between total service and first-frame cost identifies transition latency as a target for profiling. The M5 timing verdict remains open.

The raw files behind this page are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-gi-room/`.
