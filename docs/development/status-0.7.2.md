# 0.7.2 rendering implementation and checks

[Rendering plan](plan-0.7.2.md) · [0.7.1 baseline](status-0.7.1.md) · [Hardware procedure](gpu-testing.md)

**13 December 2026. Development snapshot.** The renderer and exported APIs are at `03035ab2`, the combined scene at `1274963a` and the water timing harness at `b1327fa3`. Work started from `38795c5f` on dev. All features are opt-in. The local package still has the 0.7.1 version field. No release tag or public package was created.

## What can be used today

| Area | Entry point | Evidence and remaining boundary |
| --- | --- | --- |
| Dynamic GI | [`createDynamicDiffuseGi`](../reference/api/gi.md) from `zorzajs/gi` | On both backends the 702-probe wall and 684-probe shutter converged to a fresh bake in ten updates with a budget of 72. [Probe measurements](../../bench/gi/README.md) include 47,438 and 31,153 ray queries. A moving wall can invalidate an entire grid. Suppressing stale irradiance can temporarily darken the room and needs extra uploads. The caller supplies rigid proxy geometry. |
| Cluster | [`bench/cluster-lod`](cluster-lod-0.7.2.md), `mode=paged` | GPU and CPU agreed on 1,152 selections and 24 projection probes. Prototype only. The original source stays resident, submission waits on GPU readback and 49 of 120 ridge frames fell back to the original in the serial run. Keep this out of the default runtime until the cut can be submitted without that wait and the storage and image gates pass. |
| Water | [`createWaterScreen`](../reference/api/engine-and-scene.md#water-over-an-opaque-bed) from `zorzajs` | Depth-tested planar surface with screen-space reflections, foreground-aware refraction, absorption and a foam band. The two orthographic marker centres landed within 0.36 px on WebGPU and 0.73 px on WebGL 2 at 320 × 180. Perspective, source loss, two view rectangles and a resize passed. One depth layer cannot reconstruct hidden geometry or a waterfall sheet. |
| Atmosphere | [`createAtmosphere`](../reference/api/engine-and-scene.md#volumetric-media) from `zorzajs` | Absolute-time advection and two fronts drive fog and cloud density. [Weather controls](../../examples/weather-check/README.md) measured at most one red code of transmission error and zero residual flash or backward-seek error. The optical control disables noise. A changed R8 field uploads in full. |
| Per-view temporal rendering | [`CameraView.temporalScale` and `ViewList.temporal`](temporal-0.7.2.md) | 50%, 75% and 100% portal raster sizes, with an independent canvas history. All 17 checks passed at each of two resolutions on each backend. At 3840 × 1608 two views consumed 815.1 MB of targets on WebGPU and 1,087 MB on WebGL 2. A smaller source raster retains full history storage. Thin-line contrast fell at 50%. |
| Adaptive displacement | [`createTessellationController`](../reference/api/content-and-geometry.md) from `zorzajs/geometry` | The [ridge control](../../examples/tessellation-check/main.ts) used 1,152 triangles near and 72 far. Maximum profile errors at 32 columns were 0 and 2 pixels against 2,048 triangles. Small camera motion reused the surface. CPU subdivision runs before asynchronous preparation. Independently authored neighbouring tiles need a common boundary policy. |

## Interaction and compatibility

The [combined control](../../examples/confluence-check/README.md) uses five features in one scene. Cluster LOD has a separate submission path. Both renderers reused the 361-triangle displaced bed, solved 80 dirty probes of 96, uploaded 9,216 density bytes as the fronts met and showed the portal plus its reflection changing from amber to blue. A 120 × 72 input produced the portal's 160 × 96 output. At the cut only its history age returned to zero. The main view advanced from two to three. Resource counters returned to zero after teardown.

The private Eclipse control used clean flight revision `84b09d0` with its existing settings and two isolated installs. The candidate passed the flight's asset, cue and cluster LOD checks. Chrome 158.0.8127.36 on Apple Metal 3 rendered Ultra at 1920 × 804, DPR 1, without labels or lightning. Capture mode disables TAA. The 15 held samples were 2, 6, 9, 9.5, 11.5, 14, 24, 31, 37, 42, 50, 59, 71, 82 and 88 seconds.

- WebGL 2 matched all 15 baseline RGBA hashes. WebGPU matched 13 on the first attempt. Only 9 and 11.5 seconds differed. A repeat matched all 15, with two matching baseline repeats. The first discrepancies remain unexplained.
- A separate playback check at 31 seconds used the existing single-camera TAA. Both backends reported zero GPU errors and late compiles.
- These checks exercise compatibility with the flight as shipped. The combined control exercises the new options. Enabling them in the private art build, judging motion around each cut and measuring the full flight at both sizes remain open.

## Water resolution probe

Use `profile=1` on [water-check](../../examples/water-check/main.ts). Both draws use the same material, depth resolve, medium profile and perspective view. Moving the bounds out of frame skips the optical work. Each cell reports the upper median of 24 whole-frame GPU time samples in milliseconds. Target bytes stayed constant between dry and wet. Compare only within a backend. WebGPU uses engine timestamps and WebGL 2 uses disjoint timer queries around the draw. Concurrent work limits the conclusions.

| Backend | Output | Out of frame | Water visible | Target MB |
| --- | --- | ---: | ---: | ---: |
| WebGPU | 1920 × 1080 | 2.10 | 6.62 | 82.94 |
| WebGPU | 3840 × 2160 | 6.36 | 13.50 | 331.78 |
| WebGL 2 | 1920 × 1080 | 3.87 | 3.81 | 124.42 |
| WebGL 2 | 3840 × 2160 | 3.96 | 8.71 | 497.66 |

The small reversal at 1080p on WebGL 2 illustrates run-to-run uncertainty. No speed claim follows from these samples. Further work should compare reduced reflection step counts against the marker error and thin shoreline tests.

## Verification scope

- The full Node suite passed 2,393 tests with no skips, including the Fox animation fixture. The first run exposed a stale export index and an incorrect expected edge count for a vertex at the eye. Both were corrected before the full rerun.
- TypeScript, the cluster LOD project, architecture, error docs and runtime exports passed. Naga validated 16 WGSL modules and glslang linked 16 GLSL ES programs, including the composed water shaders.
- The local installed package passed all 24 checks. The Vite 8.4.0 start measured 366,507 bytes minified and 114,973 Brotli on WebGPU, 232,579 and 77,994 on WebGL 2. The existing thresholds, including the 0.2% compression tolerance, were preserved.
- Hardware checks covered 24 of 145 manifest runs across both backends, with 421 passing assertions at eight harness intervals. The first batch ran on the implementation before it was committed and its report records the plan commit. The second used `1274963a`. The timer extraction was followed by both water profiles and a fresh temporal pair. The cluster LOD comparisons, larger temporal profile and private flight were separate.

```sh
node tools/build.ts
node tools/gpu-pass.ts --only screen-hook-check,screen-stack-check,water-check,tessellation-check,weather-check,views-check,taa-check,flight-temporal,gi-response,confluence-check,volume-taa,volume-glass --frames 8 --out .shots/check-072
for backend in webgpu webgl2; do
  node tools/shot.ts --page examples/water-check/index.html --url-params "backend=$backend&profile=1" \
    --frames 3 --timeout 120 --out ".shots/profile-water-$backend.png" > ".shots/profile-water-$backend.json"
done
```

## Remaining release work

Run the full manifest at 300 intervals, all 51 reference models per backend, cold load, heap windows and paired performance controls from the [release criteria](plan-0.7.2.md#release-evidence). Investigate the two WebGPU discrepancies under repeated capture. Validate the new switches against moving Eclipse footage, including the missing shot times and a restart. Keep cluster LOD experimental until detailed geometry can be selected and submitted within the comparison budget.
