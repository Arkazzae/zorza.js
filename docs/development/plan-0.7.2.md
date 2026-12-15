# Zorza.js 0.7.2 rendering plan

[Implementation and checks](status-0.7.2.md) · [Baseline and limitations](status-0.7.1.md) · [Hardware testing](gpu-testing.md) · [Performance rules](plan-0.7.0.md#performance-gates)

The reference is [v0.7.1](https://github.com/Arkazzae/zorza.js/tree/v0.7.1). Development started from `38795c5f` on dev, which also includes three fixes to physics and the local server. All six work areas belong to this cycle, and [section 7](#7-added-during-the-cycle-packing-and-decoders) lists the scope added to it. An early implementation in a fixture is useful evidence. Promotion to a public renderer default requires the separate checks below.

## Delivery sequence

| Milestone | Work | Evidence needed to move on |
| --- | --- | --- |
| 1. Reproduce | Freeze cameras, original assets, lighting, colour transform, quality, seeds and disocclusion masks. Keep the 0.7.1 controls available. | A deterministic control and at least one failing case for each change. |
| 2. Shared inputs | Expose resolved view depth to opted-in screen effects. Define view identity, discontinuities, update budgets and resource ownership. | Reverse-Z, MSAA, orientation, subrect, resize and release tests on both backends. No new pass for an ordinary scene. |
| 3. Independent implementations | Work on GI, cluster LOD, water, weather, per-view temporal rendering and adaptive surfaces in parallel. Land focused tests beside each implementation. | A real rendered or numerical comparison, a fallback, and a documented limit per feature. |
| 4. Integrate | Run displaced ground, dynamic GI, water, a portal and two weather fronts together in one scene. Compare each switch individually, then the combined run. | Frame captures at both sides of each cut, matching timestamps, and a per-pass breakdown. |
| 5. Qualify | Check compatibility, steady state, peak residency, installed package, reference models, regressions and API docs. | Record what passed, what remains experimental and the exact code revisions in a separate verification record. |

Keep the existing package readable and the 0.7.1 default path stable. Choose effects per scene. Make unsupported configurations explicit and retain the previous rendering path. Allocate persistent resources on creation or resize, cap work and storage, and release them on destruction. Never make an asset from outside the repository a prerequisite of a public check.

## 1. Dynamic diffuse GI

**Problem.** A baked probe grid keeps old light after a wall moves: in the [GI room](../../bench/gi/README.md#diagnostic-results), closing an 8 cm partition left about 47 red codes on the opposite patch with a fixed bake. The [GI experiments](../../bench/gi/README.md) show why a static bake leaks light.

- Schedule updates from old and new occluder bounds and light changes. Bound per-frame probe work. Support a full invalidation when the producer cannot establish local influence.
- Track stale probes and reject invalid contributions while the update converges. Keep valid neighbouring samples and upload only changed ranges. Match full recomputation after movement stops.
- Compare a changing wall, a moving light, a camera crossing two grids, an empty cell and a stationary control. Measure first response, time to converge, direct-light leaks, CPU work, texture writes and number of rays. Check a 702-probe room at 72 probes per frame against a fresh bake after ten updates.
- Keep the atlas for unsupported receivers. Record limitations for deforming meshes and dynamic shadows. A rigid proxy update alone cannot establish whole-scene dynamic GI.
- Return a constant sky radiance for rays that leave the scene, add up to eight generations of light bounced off the previous field, a constant emission per mesh, and shadow segments that end at the scene box. Move probes out of closed geometry, or leave them out where they cannot move. A grid solved with a sky replaces the scene's ambient instead of adding to it.
- Trace the probes on a ray-tracing core of our own (`src/gi/trace`): a two-level bounding volume hierarchy with f32 records laid out for the WGSL traversal of the next release. Remove the old tracer only when the probe data of every GI test stays within 1e-4 relative of it. The room scene's warm bake may be no slower than before the change, and the first bake of a process at most 1.05 times as long.
- Dropped by measurement: a temporal blend of probe updates, because the solver has no noise between updates and a blend only delays real changes; and octahedral visibility maps, because the leak test passes without them.

## 2. Cluster LOD hierarchy and selection

**Problem.** In the benchmark's [diagnostic run](../../bench/cluster-lod/README.md#one-diagnostic-run) the cluster path drew 14,056 of the ridge's 18,432 terrain triangles in 5.62 ranges a frame against one, and in a scene of three textured placements 40,322 of 55,296 triangles in 8.65 draws a frame against one. Its timing differences gave no paired, matched-error win against object LOD, so they cannot justify enabling cluster LOD automatically. The benchmark's pilot builds a tree whose patch borders never collapse, reads its selection back from the GPU every frame, and pages indices while every vertex stays resident.

- Build a hierarchy of clusters of up to 128 triangles and groups of 8 to 32 adjacent clusters. Simplify each group to half its triangles with only its outer border locked, and find the borders again at every level. A group that cannot get below 85% of its triangles stops.
- Simplify with a quadric error simplifier of our own, with normal and UV terms and an error that bounds the two-sided distance to the source. At equal triangle counts on four fixtures and four ratios, against meshoptimizer's attribute-aware simplifier, its RMS two-sided distance to the source may be at most 1.15 times the baseline's, its mean normal deviation at most 1.15 times or within 0.05°, its mean UV deviation at most 1.15 times or within 1e-5, and its maximum distance at most 1.5 times. meshoptimizer is a benchmark reference only, never a dependency. The stated error of every fixed-error cut must be at least its measured distance to the source.
- Select per cluster: draw a cluster when the error of the group that made it projects to at most τ pixels and the error of the group it belongs to projects to more. The WGSL rule and the TypeScript selector must agree for 1,000 random cameras, except within 0.01% of τ.
- On WebGPU, cull in a compute pass and issue one indirect draw per bucket, with no map the frame waits for. On 100 instances of a one-million-triangle mesh the GPU time must be at most half that of the full mesh, and the cull at most 0.5 ms. Beating per-instance discrete levels needs shared vertices in the draw, a change of the draw scheme that moves to the next release.
- On WebGL 2, write fixed-error cuts of the hierarchy as ordinary meshes and draw them through the engine's discrete LOD (`src/scene/lod.ts`). Against the full mesh they must beat hand-made levels of equal triangle count with a lower mean difference and no more pixels over 8/255, at a frame time no more than an A/A margin above theirs.
- Convert a cut's error into the discrete LOD's thresholds so that τ holds in output pixels over the whole view, with the corner factor 1 + tan²(fov/2) · (1 + aspect²), and keep the conversion that holds τ on the view axis as a cheaper named mode. Rerun the WebGL 2 gate with the whole-view conversion and report its cost in triangles and frame time.
- Take one more fixed-error cut, its error a fraction of the mesh radius, as a mesh's default geometry for GI probe rays. Caller-authored proxies remain as an override. On the GI fixture, the probe field traced against that cut may differ from the field traced against the full mesh by at most half the solver's own sampling error, measured as the difference between two solves of the full mesh with different ray sets.
- Streaming moves to the next release. Index paging that keeps the full vertex buffer resident saves no geometry memory and is not reported as streaming.
- Keep everything in [`bench/cluster-lod`](../../bench/cluster-lod/README.md) for 0.7.2, outside the package and the renderer. A reduction in submitted triangles by itself is insufficient for a default.

## 3. Water, depth and reflections

**Problem.** Water built without the scene depth needs a texture for what it reflects, separate foam and animated refraction, and its screen sample assumes a known shoreline.

- Reuse the resolved opaque depth when available. Specify the visible render rectangle, top-left UVs, reverse-Z clear value, camera matrices and multisample rule. Never sample the attachment being written.
- Trace a reflected ray against that depth, refine a crossing and reject self-hits and offscreen hits. Retain the environment or planar view for misses. Compute water thickness from the underlying geometry, attenuate by optical path and use a separate shallow band for foam. Validate refraction against foreground objects.
- Exercise a sloping bed, submerged geometry, a red marker moving out of view, a foreground occluder, the horizon, grazing angles, camera cuts and a transparent foreground. Compare the [old controls](../../examples/weather-check/README.md) and an independent projection. Record hit error, failover coverage, bandwidth and timings at 1080p and 4K. Require no NaNs or edge streaks.
- Bounded planar water is the first target. Measure curved surfaces, multiple water layers, transparent ordering and rough reflection filtering separately before generalising.

## 4. Atmosphere, clouds and shafts

**Problem.** Mist, a storm front and a cloud deck drawn as independent layers move and light independently, so transitions and light sampling show through the camera. The [weather controls](../../examples/weather-check/README.md) measure the error of independent layers against shared ones.

- Share world-space wind, cloud base and top, evolving coverage, extinction and sun direction. Integrate front motion from absolute time. Blend advection and weather growth separately. Use the same state for fog, low cloud, upper deck and local illumination.
- Transport light through the density field with Beer–Lambert attenuation. Keep opaque occlusion for shafts, a shadowed spray volume for the near plane and separate support for brief local flashes. Preserve stable detail at rest.
- Sweep the camera below, inside and above the cloud layer, cross overlapping mist plumes, replay a wind reversal and seek backwards. Compare coverage and transmitted light with independent integration. Test a narrow moving point light and a no-light frame. Check for holes and residual brightness after the flash.
- Keep quality-dependent sampling bounded. Separate artistic lightning shapes, colour grade and the soundtrack from engine behaviour.

## 5. Temporal rendering and upscaling

**Problem.** The existing single-camera history cannot be shared between portal and canvas. A full-resolution history can cost more memory than the lower-resolution frame saves.

- Isolate histories by prepared view and sequence. Keep jitter, motion, depth rejection and history age independent. Explicit cuts, projection changes, camera replacement and incompatible resize must reset the relevant history. Release storage when a view goes away.
- Resolve a lower-resolution scene into the destination grid. Reproject previous samples, reject disocclusions, clamp neighbourhood history and reduce confidence for thin geometry. Preserve alpha and the unaffected view. Keep ordinary single-camera TAA and spatial scaling available.
- Compare isolated views with interleaved views, static high-frequency lines, fast motion, near/far occlusion, a portal cut and 50%, 75% and 100% render scales. Measure ghosting, temporal variance, edge contrast, target bytes and pass time. Verify clean teardown after repeated size and profile changes.
- Re-scoped after measurement: this release takes fixes only. Lengthen the jitter cycle below full scale, allow for a depth slope across one pixel, run depth screen hooks before the resolve, and share per-view programs. Single-sample temporal views stay out. Two fixes remain for the contrast loss: a Catmull-Rom reconstruction in the view upsample, and an unjittered lookup when an opaque material samples a view target under a temporal camera. Gate: the rail contrast of `flight-temporal` rises at 100%, 75% and 50% on both backends, and temporal variance is no higher at 100% and 75% and at most 2 higher at 50%. A new upscaler belongs to the next release.

## 6. Camera-adaptive displacement

**Problem.** Static tessellation stays equally dense after the camera leaves.

- Reuse the 0.7.1 edge splitter and height sampler. Determine detail from projected size, validate perspective and orthographic inputs, share decisions on coincident edges and preserve UV seams, material groups and winding.
- Bound subdivision rounds and triangle count. Prevent threshold chatter and rebuilds on unchanged views. Prepare changes outside the draw call, preserve the old surface until the new one is ready and reject out-of-order results. Keep a static fallback for constrained devices.
- Verify identical shared positions across chart boundaries, near-plane safety, forward and reverse flyovers, camera teleports and displacement bounds. Compare near and far cross-sections with a high-detail control. Measure build time, bytes uploaded, active triangles and frame-time spikes separately.
- Per-mesh adaptation does not imply crack-free changes across separately authored tiles. Require a common boundary policy and a moving-camera seam test before promising terrain-wide continuity.

## 7. Added during the cycle: packing and decoders

- Move the packer's core from `tools/pack/` to `src/pack/` and publish it as the experimental `zorzajs/pack` entry. It takes its codecs from the caller, and without them uses its own inflate and deflate, written from RFC 1950 and RFC 1951, and its own SHA-256. The CLI keeps Node's zlib and its packs keep their bytes. A browser page packs three GLB files with no codecs and matches the CLI's pack in content.
- Decode compressed GLB content with decoders of our own, written from the specifications: meshopt buffer views, Draco meshes and Basis Universal textures. Refuse broken streams with a message naming the file and the view, and bound the bytes each buffer view may decode.
- Add ASTC and ETC2/EAC texture variants beside BC, with their encoders in the CLI. A pack with variants opens in as many rounds as one without, and the block-format code loads only for content that has it.

## Release evidence

On 15 December 2026 the release owner moved these checks to 0.7.4: the five render workloads, cold load and 900-frame heap windows with the paired-run rule for speed claims, the temporal view comparison at 1920 × 804 and 3840 × 1608 with the gate in [section 5](#5-temporal-rendering-and-upscaling), the 702-probe room check and bake time limits in [section 1](#1-dynamic-diffuse-gi), and the combined-scene inspection of moving footage. They are no longer conditions of the 0.7.2 release, and 0.7.2 makes no speed claim. The bullets below keep their original text.

- Run Node tests with the skinned Fox fixture, type checking, architecture validation, the offline shader corpus, the package build and all installed-consumer checks. Compare minified and compressed startup bytes with the previous release. Explain every increase and keep optional code lazy.
- Measure startup bytes minified and as Brotli with every chunk hash zeroed, since start files name each other by content hash and a lazy chunk's change otherwise moves the served size. Compare both with `tools/start-ceiling.json` without slack. A lazily loaded module may not import from a module the start holds unless a build shows the start unchanged. Return the 3D starts to their size at `9af929b0`, 366,507 and 232,579 B minified and below 0.7.1, before release by moving what the render core gained into lazily loaded modules.
- Run the full GPU case list at 300 intervals on WebGPU and WebGL 2. Count the current manifest, including new cases. Capture unexpected errors, late compiles, backing stores and resource lifetimes. Compare all 51 reference models per backend with 0.7.1.
- Run the five render workloads, cold load and 900-frame heap windows. Repeat the temporal view comparison of `examples/flight-check` at 1920 × 804 and 3840 × 1608. Preserve noisy runs. Require nine clean paired runs with matched quality, eight wins and a median above the A/A noise floor for any speed claim.
- In the combined scene, inspect moving footage around every cut and compare each feature enabled and disabled on both backends.
- Review API stability, fallback behaviour and evidence with the release owner. Keep public package publication separate from implementation.
