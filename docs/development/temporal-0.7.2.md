# Temporal camera views in 0.7.2

An experimental opt-in gives each prepared view its own TAA resolve on WebGPU and WebGL 2. A portal can rasterize at 50–100% on each axis and reconstruct the full destination rectangle before a later camera samples it. A canvas view keeps its usual post scale. Omitting `temporalScale` keeps a view unjittered, even when single-camera TAA is enabled.

## Using it

Assume a [scene with one texture target](../reference/api/engine-and-scene.md#camera-views-and-portals). Mask 1 excludes the surface sampling that target. Mask 2 includes the surface and foreground. Check the target size against `engine.caps.viewTargetMaxSize` before creating the scene. WebGL 2 needs `EXT_color_buffer_float` for texture views and TAA.

```ts
const list = await engine.prepareViews(scene, [
  { camera: portal, destination: 0, mask: 1, temporalScale: 0.75 },
  { camera: main, mask: 2, temporalScale: 1 },
]);

// In the frame loop
if (portalShotChanged) list.cut(0);
engine.frameViews(scene, list, now);
const sample = list.temporal(0);
if (sample) showAgeAndWidth(sample.historyFrames, sample.renderWidth);

// When retiring the shot
list.release();
```

Check `engine.caps.taa` before requesting TAA. On unsupported devices use ordinary canvas views or a single-camera shot. Prepare a new list for a different scale or camera. A failed preparation leaves the previous list available. Release the old list after switching. Each live list owns all its targets.

The live record from `list.temporal(i)` is null for an unjittered view. On the first resolved frame `historyFrames` is zero. Jitter and raster dimensions are in input pixels. The separate `list.framesSince(i)` counter includes the just-drawn frame and tracks explicit cuts and rectangle changes. Single-camera `engine.stats.taa` stays parked while views draw. Call `engine.cut()` before returning to a discontinuous single-camera shot.

## Rendering and lifetime

- [WebGPU](../../src/render/views-webgpu.ts) and [WebGL 2](../../src/render/gl/views-gl.ts) load TAA dynamically during preparation. Each slot snapshots the previous transforms, joints and morph data before the first camera uploads this frame's poses. Each also owns projection state, motion vectors, a copy of previous reverse-Z depth and two RGBA16F colour histories.
- A cut, another camera, a changed projection matrix, an incompatible raster or rectangle, and resuming a list after missed frames all invalidate history. Continuous camera motion uses reprojection. Cutting one slot leaves the others running. A lens animation that changes the projection each frame continually resets that slot.
- The jitter follows Halton (2, 3). A view below full scale cycles through ceil(8 × (destination width / raster width)²) points before repeating ([`taaJitterLength`](../../src/render/taa-math.ts)): 15 at 75% and 32 at 50%, so each output pixel still sees about eight phases. Every other resolve, single-camera TAA included, keeps the 8-point cycle. A longer cycle starts with the same eight points.
- [WGSL](../../shaders/taa.wgsl.ts) and [GLSL](../../shaders/gl/taa.glsl.ts) map output centres into the jittered input and convert input motion to output pixels. Below full scale they reconstruct the current frame with Catmull-Rom in nine bilinear taps, each held to the active raster's texel centres. The result is then clamped to the range of the four texels around the point, so the filter's negative lobes cannot ring beside a highlight or push scene-linear colour below zero. The taps need a filterable current colour: rgba16float or rg11b10ufloat on WebGPU, and RGBA16F (SRGB8_ALPHA8 without `EXT_color_buffer_float`) through the resolve's LINEAR sampler on WebGL 2. Neither needs an extension. An exact 16-load form measured within 0.06 contrast and 0.4 variance of the nine-tap form. History outside the previous frame or at inconsistent reprojected depth is discarded. The test allows 1% relative reverse-Z difference with a floor of 0.000001. Last frame's jitter sampled the surface up to a pixel away, so on each axis where depth runs through the centre pixel the test also allows the smaller depth step to a neighbour. A ridge or a silhouette gets no such allowance. Where the 3 × 3 depth range exceeds that slope's own span by 1%, at least 35% of the weight goes to the current colour before luminance weighting. The existing neighbourhood clip operates in YCoCg and limits alpha to the local range.
- The previous lens reprojects depth, while dynamic motion vectors supply previous XY. Motion along Z can therefore discard still-valid samples. The shader does not know a moving texture's internal velocities when another camera samples it. A portal cut can still affect pixels near a silhouette in the receiving camera.
- Raster scale reduces the shaded viewport. The full history and attachments stay allocated at destination size. The two colour histories, velocity and previous depth alone occupy 24 bytes per allocated pixel. Resolved depth, draw targets, transform copies and driver memory cost more. The WebGPU depth copy spans the full allocation. Do not select this mode to reduce peak memory.

## Changes during the cycle

- A temporal canvas view of a scene with display-space fog resolved from a depth texture that could not be copied, and WebGPU reported 8 GPU errors. The view now draws into its own targets in the scene's format (`743de1ea`), and `views-check` covers the case (`59200f8b`).
- Views below full scale cycle through more jitter points (`e43c61a5`), and the depth test allows for a slope across one pixel (`92f53da0`), both as described above.
- Screen hooks that read depth, water among them, run before the temporal resolve, so the resolve accumulates them with the scene (`3e17d079`).
- Two WebGPU temporal views allocate 50 B a frame, against 47 B for the same views without the resolve and 464 B before the change (`112ad34c`). On WebGL 2 the TAA programs are linked once per renderer and shared, so two views link four programs instead of eight (`3c95bbcf`).
- `flight-temporal` passed 18 of 18 checks at `bb72e234`.

**Not met.** The thin-rail contrast in the table below has not risen at 100%, 75% or 50% scale: the slope allowance left it unchanged, and so did the longer jitter cycle. The release requires it to rise at all three scales on both backends, with temporal variance no higher at 100% and 75% and at most 2 higher at 50%. Two fixes are arriving before the release: a Catmull-Rom reconstruction in the view upsample, and an unjittered lookup when an opaque material samples a view target under a temporal camera. Single-sample temporal views are not part of this release.

## Reproducing the comparison

```sh
node tools/build.ts
mkdir -p .shots
for backend in webgpu webgl2; do
  for width in 1920 3840; do
    node tools/shot.ts --page examples/flight-check/index.html --mode plain --frames 3 \
      --url-params "native=1&backend=$backend&width=$width" \
      --out ".shots/native-$backend-$width.png" > ".shots/native-$backend-$width.json"
  done
done
```

The [perspective probe](../../examples/flight-check/isolation.ts) draws eight transparent frames into a 256 × 144 rectangle. It repeats after another camera has updated shared transforms, cutting that other camera during the sequence. Every RGBA byte matched, including partial alpha. History ages ended at 7 and 2. Releasing both lists left exactly the same tracked bytes as releasing the first.

The [portal probe](../../examples/flight-check/history.ts) compares unjittered output with three temporal source scales at medium quality. The foreground stays at 100%. Over 24 frames, a red object passes behind a nearer green one, and then the destination cuts. No red or green trail appeared on the exposed blue centre line outside the five-pixel filter footprint. The cut reset the source from age 20 to 0 as the foreground reached 22. Flat pixels after the cut differed from the fresh shot by at most zero display steps on WebGPU and one on WebGL 2. A two-pixel vertical overscan keeps the portal silhouette outside the jittered projection while retaining its UV mapping.

The [bright-edge probe](../../examples/flight-check/ringing.ts) resolves a target at 50% with an edge 80 times brighter than the grey beside it. Without the range clamp, the grey beside the edge went to 0 on both backends. With it, the grey stays within one display step.

The [horizon probe](../../examples/flight-check/horizon.ts) looks along a striped ground from a still camera at 640 × 360. Under the horizon one pixel spans more than 1% of depth between two jitters. A plain 1% test discarded history on about 21,900 pixels a frame there, and the band under the horizon changed by a mean of 44.9 (WebGPU) and 45.5 (WebGL 2) levels a frame. With the slope allowance it changes by 10.0 and 7.3, and the check requires less than 20. On the portal probe's flat rails the depth test discarded no pixel at any scale, and the allowance left the rail contrast below unchanged. That loss has other causes. The source view still resolves 4× MSAA and then jitters, which filters a thin line twice. The receiving camera samples the portal texture at jittered positions. Below full scale the current frame is upsampled bilinearly. With the receiving view unjittered, the source alone kept 72.92 / 64.12 / 49.49 on WebGPU and 74.85 / 64.51 / 36.55 on WebGL 2. With the source unjittered, the receiving view alone gave 71.46 and 70.41.

### The rail gate

The portal probe checks a gate for each scale below full size, on each backend, at width 1920. Rail contrast must exceed the figure before the Catmull-Rom upsample by 1. Variance must not exceed that figure, plus 2 at 50%. A sharper resolve therefore cannot pass by aliasing. WebGPU's figures are the bilinear upsample's with the rg11b10ufloat fix described below, which changed them, measured with its first allowance of 2⁻⁶ before the rebase on 1417913b; the figures with 2⁻⁷ on that base are in its section. At 75% the variance half is not checked yet, because the upsample alone raises it on both backends (3.20 against 3.04 on WebGPU, 4.28 against 3.32 on WebGL 2). Stage D measured 1.9 there on both with the portal lookup without jitter added, so that half is switched on with it. Clamping to the range of the 3 × 3 neighbourhood instead of the four texels around the point moved no figure by more than 0.05 (WebGL 2 at 75%: 58.39 / 4.30), so the resolve keeps the four texels it already loads. The figures below come from one build on Chrome 158.0.8127.108, Apple Metal 3, on 14 December 2026, before Catmull-Rom and with it. Each entry is contrast / variance. Point-sampling the current frame instead of filtering it raised WebGPU's contrast at 50% to 49.53, but variance rose to 30.56, so the gate failed. On WebGL 2 point-sampling gave 39.73 / 3.31, which the gate passes, but the bright-edge probe's horizontal edge then swung by 20 levels, and that check failed on both backends.

| Backend | 75% before | 75% Catmull-Rom | 50% before | 50% Catmull-Rom |
| --- | --- | --- | --- | --- |
| WebGPU | 55.81 / 4.54 | 58.03 / 4.45 | 36.67 / 13.76 | 41.16 / 13.93 |
| WebGPU, with the rg11b10ufloat fix at 2⁻⁶ | 55.68 / 3.04 | 58.11 / 3.20 | 36.22 / 6.35 | 40.49 / 7.90 |
| WebGL 2 | 56.21 / 3.32 | 58.39 / 4.28 | 27.94 / 2.08 | 36.46 / 2.24 |

At 50% WebGL 2's contrast sits below WebGPU's because of rasterization, not the resolve. Both backends give the same jitter on every frame. The gap already appears on the first frame after a cut, before any history exists. With 4× MSAA off, contrast is 22.61 against 22.95, though variance still differs (108.6 against 88.2).

A probe that covered strips of one pixel showed which samples each backend uses. In the engine's top-down image, WebGPU covers the standard pattern (0.375, 0.125), (0.875, 0.375), (0.125, 0.625), (0.625, 0.875). WebGL 2 covers the same pattern mirrored vertically: (0.375, 0.875), (0.875, 0.625), (0.125, 0.375), (0.625, 0.125). Its rows count from the bottom, and the hardware places the samples in its own row order.

The rails are 0.6 raster pixels wide at 50% and run 24.6 pixels across per pixel down. Each sample row therefore meets the rails at its own phase, and mirroring those rows changes the coverage pattern. Mirroring the rails moved WebGPU close to WebGL 2's figures: at 50% its contrast fell to 35.83 and its variance to 2.67. The swap is not exact, since WebGL 2 with mirrored rails gave 38.97 / 2.5, not WebGPU's 41.16 / 13.93. The jitter was not mirrored with the rails, which may explain the rest, but that was not tested.

The [bright-edge probe](../../examples/flight-check/ringing.ts) also has a horizontal edge, where both backends cover the same samples. It showed a second difference, which came from the scene colour format.

- The two backends gave the same current frame at every jitter, and the same first frame after a cut.
- Once history was blended, WebGPU's edge row took the current colour alone on the frames where that colour was grey, and WebGL 2 kept the history. Over the last four frames WebGPU's edge row swung by 115 levels and WebGL 2's by 6.
- On such a frame both resolves read the same history luma and the same box luma, but WebGPU's clip factor was 0.001 against WebGL 2's 1.

WebGPU keeps the scene colour in rg11b10ufloat, with 6 mantissa bits for red and green and 5 for blue. A grey it stores once keeps red equal to green, but blue may differ, giving a Co of up to 2⁻⁷ of its luma, so a partly covered edge texel between grey and bright carries a little chroma. History blended from such texels keeps it. Over a neighbourhood of exact greys the YCoCg box has no chroma width, so the clip cut that history away. With the scene colour forced to rgba16float, WebGPU's edge matched WebGL 2's row for row, and its variance at 50% fell from 13.93 to 7.47.

The rg11b10ufloat resolve now handles this rounding before the box test. Rounding blue alone moves chroma along Co = 2 · Cg. The resolve takes back up to 2⁻⁷ of the history's luma along that line (`TAA_RG11B10_CHROMA`). That is the most one store gives, whether the GPU rounds to nearest or toward zero; `taa-math.ts` derives it. A tint along the same line past it, blue against yellow, is clipped, as is a tint off the line, red against green. WebGL 2 and an rgba16float scene colour run the unchanged resolve.

Some texels go past the bound and are clipped like any colour. These are an MSAA pixel whose samples differ (stored once per sample and again by the resolve: about 2⁻⁶ rounding to nearest, under 3 · 2⁻⁷ toward zero), Catmull-Rom's negative lobes, and the history's own rgba16float steps. The probe runs with 4× MSAA, and its edge row holds still within 7 levels on WebGPU and 6 on WebGL 2. With the take-back off, the check fails at 115 on WebGPU.

Against integration's head (1417913b), the WebGPU rail figures with the Catmull-Rom upsample and this take-back are:

| | Contrast before | Contrast after | Variance before | Variance after |
| --- | --- | --- | --- | --- |
| 100% | 63.07 | 63.07 | 13.39 | 13.00 |
| 75% | 55.81 | 58.06 | 4.54 | 3.21 |
| 50% | 36.67 | 40.41 | 13.76 | 6.86 |

taa-check, gi-receiver and gi-response give the same measured values and screenshots. views-check and screen-hook-check record no measured values and give the same screenshots. On WebGPU the horizon probe's band changes by 9.61 levels a frame, against 9.96. confluence-check, which has a temporal view at 75%, gives the same measured values; its screenshot changes in 4,781 pixels on WebGPU (by up to 42 levels) and in 778 on WebGL 2 (by up to 4). water-check's temporal case changes on WebGPU alone:

| Scale | Change before | Change after | Off before | Off after |
| --- | --- | --- | --- | --- |
| 1 | 0.0827 | 0.0851 | 0.350 | 0.358 |
| 0.5 | 0.2028 | 0.2035 | 0.704 | 0.715 |

Its limits are a change of 0.4 / scale² and an off of 3 / scale.

The take-back measures the history's chroma against the box before the box's 10⁻⁶ margin, so a grey it takes back lands inside the box and keeps its whole history.

The remaining gap at 50% comes from the mirrored sample pattern, so the 50% gate keeps each backend's own figures.

Chrome 158.0.8127.36, Apple Metal 3, DPR 1, 13 December 2026. Each run passed the 17 checks the page had then, with zero GPU errors and late compiles. The entries in each group follow the order **unjittered / 100% / 75% / 50%**. The resolutions are 1920 × 804 and 3840 × 1608.

| Backend and width | Target MB | Rail variance | Rail contrast | Wall ms with probes | GL draw ms |
| --- | --- | --- | --- | --- | --- |
| WebGPU 1920 | 117.3 / 203.8 / 203.8 / 203.8 | 0 / 13.39 / 4.53 / 13.54 | 84.78 / 63.07 / 55.82 / 36.66 | 5.10 / 14.80 / 11.70 / 14.75 | — |
| WebGPU 3840 | 469.3 / 815.1 / 815.1 / 815.1 | 0 / 12.39 / 7.12 / 4.92 | 84.89 / 62.77 / 55.84 / 31.64 | 6.30 / 18.90 / 16.50 / 20.05 | — |
| WebGL 2 1920 | 185.2 / 271.9 / 271.9 / 271.9 | 0 / 8.23 / 3.31 / 2.08 | 84.78 / 64.38 / 56.23 / 27.94 | 6.95 / 8.55 / 8.40 / 8.50 | 4.29 / 9.19 / 8.76 / 7.82 |
| WebGL 2 3840 | 741.0 / 1087 / 1087 / 1087 | 0 / 8.12 / 5.41 / 2.76 | 84.89 / 64.13 / 56.24 / 31.11 | 13.90 / 21.80 / 16.70 / 16.75 | 10.21 / 28.06 / 20.22 / 17.72 |

These figures were taken with the 8-point jitter cycle at every scale, before the longer cycles above. Target MB are decimal `stats.targetBytes`. For the thin stationary rails, variance averages per-pixel red-channel variance over five frames. Contrast averages absolute differences between adjacent pixels of their time average. Half-scale lost a substantial amount of line contrast. Test 75% first if detail matters, and keep the unjittered option available.

Timings are single-run medians under shared machine load. Wall time includes two row readbacks and canvas composition for frames 2–23. GL draw times cover both views using disjoint timer queries for available samples tagged above frame 3. WebGPU camera lists currently lack per-slot timestamps. The resolve alone has no isolated timing here. These synthetic probes cannot establish a frame-rate gain for a full scene.
