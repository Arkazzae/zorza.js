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
