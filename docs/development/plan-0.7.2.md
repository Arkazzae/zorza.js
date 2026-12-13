# Zorza.js 0.7.2 rendering plan

[Implementation and checks](status-0.7.2.md) · [Baseline and limitations](status-0.7.1.md) · [Hardware testing](gpu-testing.md) · [Performance rules](plan-0.7.0.md#performance-gates)

The reference is [v0.7.1](https://github.com/Arkazzae/zorza.js/tree/v0.7.1). Development started from `38795c5f` on dev, which also includes three fixes to physics and the local server. All six work areas belong to this cycle. An early implementation in a fixture is useful evidence. Promotion to a public renderer default requires the separate checks below.

## Delivery sequence

| Milestone | Work | Evidence needed to move on |
| --- | --- | --- |
| 1. Reproduce | Freeze cameras, original assets, lighting, colour transform, quality, seeds and disocclusion masks. Keep the 0.7.1 controls available. | A deterministic control and at least one failing case for each change. |
| 2. Shared inputs | Expose resolved view depth to opted-in screen effects. Define view identity, discontinuities, update budgets and resource ownership. | Reverse-Z, MSAA, orientation, subrect, resize and release tests on both backends. No new pass for an ordinary scene. |
| 3. Independent implementations | Work on GI, cluster LOD, water, weather, per-view temporal rendering and adaptive surfaces in parallel. Land focused tests beside each implementation. | A real rendered or numerical comparison, a fallback, and a documented limit per feature. |
| 4. Integrate | Run the waterfall, portal and two weather fronts together. Compare each switch individually, then the combined run. | Frame captures at both sides of each cut, matching timestamps, and a per-pass breakdown. |
| 5. Qualify | Check compatibility, steady state, peak residency, installed package, reference models, regressions and API docs. | Record what passed, what remains experimental and the exact code revisions in a separate verification record. |

Keep the existing package readable and the 0.7.1 default path stable. Choose effects per scene. Make unsupported configurations explicit and retain the previous rendering path. Allocate persistent resources on creation or resize, cap work and storage, and release them on destruction. Never use a private Eclipse asset as a public CI prerequisite.

## 1. Dynamic diffuse GI

**Problem.** The canyon can receive probes, but moving a wall leaves old light behind. The forest uses an atlas made from simplified geometry. The [GI experiments](../../bench/gi/README.md) already show why a static bake leaks light.

- Schedule updates from old and new occluder bounds and light changes. Bound per-frame probe work. Support a full invalidation when the producer cannot establish local influence.
- Track stale probes and reject invalid contributions while the update converges. Keep valid neighbouring samples and upload only changed ranges. Match full recomputation after movement stops.
- Compare a changing wall, a moving light, a camera crossing two grids, an empty cell and a stationary control. Measure first response, time to converge, direct-light leaks, CPU work, texture writes and number of rays. Check a 702-probe room at 72 probes per frame against a fresh bake after ten updates.
- Keep the atlas for unsupported receivers. Record limitations for deforming meshes, multiple bounces and dynamic shadows. A rigid proxy update alone cannot establish whole-scene dynamic GI.

## 2. Cluster LOD selection and detail streaming

**Problem.** The original flight submitted 11.6% fewer terrain triangles but needed 52 extra draws. The old comparison used unequal silhouette errors. [Earlier measurements](status-0.7.1.md#cluster-lod-in-the-original-flight) cannot justify enabling cluster LOD automatically.

- Give WebGPU the hierarchy and projected error test. Compare the chosen cut with the CPU selector on WebGL 2, including ties, near-plane crossings and cameras inside a bound.
- Fetch an independently drawable base first. Demand-load detail pages under separate resident and per-update byte limits. Publish only complete cuts. Hold a valid parent during delays, failures and cancellation. Protect in-use pages from eviction and dispose resources on scene changes.
- Reproduce the [ridge and second scene](../../bench/cluster-lod/README.md). Compare full geometry, ordinary object LOD, CPU cluster LOD and GPU cluster LOD at the same projected error. Include transfer, readback, selection, submission, CPU and GPU cost, draw count and peak bytes. Test page loss, fast reversal and low memory.
- Keep the existing fallback until both silhouette and end-to-end cost pass. A reduction in submitted triangles by itself is insufficient.

## 3. Water, depth and reflections

**Problem.** The current river uses a texture for the canopy, separate foam and animated refraction. Its screen sample assumes a known shoreline.

- Reuse the resolved opaque depth when available. Specify the visible render rectangle, top-left UVs, reverse-Z clear value, camera matrices and multisample rule. Never sample the attachment being written.
- Trace a reflected ray against that depth, refine a crossing and reject self-hits and offscreen hits. Retain the environment or planar view for misses. Compute water thickness from the underlying geometry, attenuate by optical path and use a separate shallow band for foam. Validate refraction against foreground objects.
- Exercise a sloping bed, submerged geometry, a red marker moving out of view, a foreground occluder, the horizon, grazing angles, camera cuts and a transparent foreground. Compare the [old controls](../../examples/weather-check/README.md) and an independent projection. Record hit error, failover coverage, bandwidth and timings at 1080p and 4K. Require no NaNs or edge streaks.
- Bounded planar water is the first target. Measure curved surfaces, multiple water layers, transparent ordering and rough reflection filtering separately before generalising.

## 4. Atmosphere, clouds and shafts

**Problem.** Near mist, the storm front and the cloud deck used independent motion and lighting. Abrupt transitions and light sampling show through the camera.

- Share world-space wind, cloud base and top, evolving coverage, extinction and sun direction. Integrate front motion from absolute time. Blend advection and weather growth separately. Use the same state for fog, low cloud, upper deck and local illumination.
- Transport light through the density field with Beer–Lambert attenuation. Keep opaque occlusion for shafts, a shadowed spray volume for the near plane and separate support for brief local flashes. Preserve stable detail at rest.
- Sweep the camera below, inside and above the cloud layer, cross overlapping mist plumes, replay a wind reversal and seek backwards. Compare coverage and transmitted light with independent integration. Test a narrow moving point light and a no-light frame. Check for holes and residual brightness after the flash.
- Keep quality-dependent sampling bounded. Separate artistic lightning shapes, colour grade and the soundtrack from engine behaviour.

## 5. Temporal rendering and upscaling

**Problem.** The existing single-camera history cannot be shared between portal and canvas. A full-resolution history can cost more memory than the lower-resolution frame saves.

- Isolate histories by prepared view and sequence. Keep jitter, motion, depth rejection and history age independent. Explicit cuts, projection changes, camera replacement and incompatible resize must reset the relevant history. Release storage when a view goes away.
- Resolve a lower-resolution scene into the destination grid. Reproject previous samples, reject disocclusions, clamp neighbourhood history and reduce confidence for thin geometry. Preserve alpha and the unaffected view. Keep ordinary single-camera TAA and spatial scaling available.
- Compare isolated views with interleaved views, static high-frequency lines, fast motion, near/far occlusion, a portal cut and 50%, 75% and 100% render scales. Measure ghosting, temporal variance, edge contrast, target bytes and pass time. Verify clean teardown after repeated size and profile changes.

## 6. Camera-adaptive displacement

**Problem.** Static tessellation on the river bank, roots and rocks stays equally dense after the camera leaves.

- Reuse the 0.7.1 edge splitter and height sampler. Determine detail from projected size, validate perspective and orthographic inputs, share decisions on coincident edges and preserve UV seams, material groups and winding.
- Bound subdivision rounds and triangle count. Prevent threshold chatter and rebuilds on unchanged views. Prepare changes outside the draw call, preserve the old surface until the new one is ready and reject out-of-order results. Keep a static fallback for constrained devices.
- Verify identical shared positions across chart boundaries, near-plane safety, forward and reverse flyovers, camera teleports and displacement bounds. Compare near and far cross-sections with a high-detail control. Measure build time, bytes uploaded, active triangles and frame-time spikes separately.
- Per-mesh adaptation does not imply crack-free changes across separately authored tiles. Require a common boundary policy and a moving-camera seam test before promising terrain-wide continuity.

## Release evidence

- Run Node tests with the skinned Fox fixture, type checking, architecture validation, the offline shader corpus, the package build and all installed-consumer checks. Compare minified and compressed startup bytes with the previous release. Explain every increase and keep optional code lazy.
- Run the full GPU case list at 300 intervals on WebGPU and WebGL 2. Count the current manifest, including new cases. Capture unexpected errors, late compiles, backing stores and resource lifetimes. Compare all 51 reference models per backend with 0.7.1.
- Run the five render workloads, cold load and 900-frame heap windows. Repeat at 1920 × 804 and 3840 × 1608 for the flight. Preserve noisy runs. Require nine clean paired runs with matched quality, eight wins and a median above the A/A noise floor for any speed claim.
- Compare the private flight at 2, 7, 9.2, 11.5, 14, 24, 31, 38.2, 47.8, 67.5 and 84 seconds plus restart. Inspect moving footage around every cut. Compare enabled and disabled features separately on both backends.
- Review API stability, fallback behaviour and evidence with the release owner. Keep public package publication separate from implementation.
