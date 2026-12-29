# Temporal camera views in 0.7.2

An experimental opt-in gives each prepared view its own TAA resolve on WebGPU and WebGL 2. A portal can rasterize at 50–100% on each axis and reconstruct the full destination rectangle before a later camera samples it. A canvas view keeps its usual post scale. Omitting `temporalScale` keeps a view unjittered, even when single-camera TAA is enabled.

## Using it

Assume a [scene with one texture target](../reference/api/camera-and-views.md#camera-views-and-portals). Mask 1 excludes the surface sampling that target. Mask 2 includes the surface and foreground. Check the target size against `engine.caps.viewTargetMaxSize` before creating the scene. WebGL 2 needs `EXT_color_buffer_float` for texture views and TAA.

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

At 1920 × 804, the clamped Catmull-Rom upsample, the rg11b10ufloat take-back and the [unjittered lookup](#the-portal-lookup-without-jitter) increased contrast and reduced variance at all three scales on both backends in the Apple Metal 3 runs below. The in-page rail checks use that host's figures at width 1920. On 15 December 2026 the release owner moved the comparison of both widths against the baseline on the same host to [0.8.0](plan-0.8.0.md#11-checks-carried-from-072). Single-sample temporal views are outside this release.

## Reproducing the comparison

Use separate checkouts for `1417913b` and the candidate. Keep the hardware, browser, launch flags and device pixel ratio the same. From each checkout set `out` to an absolute directory for that revision's results. Set `harness` to the absolute path of the candidate's `tools/shot.ts` in both checkouts.

```sh
node tools/build.ts
mkdir -p "$out"
for backend in webgpu webgl2; do
  for width in 1920 3840; do
    node "$harness" --root "$PWD/dist" --page examples/flight-check/index.html --mode plain --frames 3 \
      --url-params "native=1&backend=$backend&width=$width" \
      --out "$out/native-$backend-$width.png" > "$out/native-$backend-$width.json" || exit 1
  done
done
```

From the candidate checkout, compare the two directories of four JSON reports each.

```sh
node test/render/flight-rail-compare.ts --baseline "$baseline" --candidate "$candidate" > rail-comparison.json
```

The criteria set for the long form of the check, which 0.8.0 [does not run](plan-0.8.0.md#11-checks-carried-from-072), require higher contrast in all 12 combinations. Variance may rise by up to 2 at 50% and must hold or fall at 75% and 100%. The comparator reads the baseline measurements from the reports and writes the deltas and both results for each combination. Exit status 0 means every combination passes, 1 means a measured regression, and 2 means incomplete or incompatible evidence. The in-page check total covers the checks that ran in that shot. Keep the comparison JSON with the eight reports and the host and adapter details.

### Checking portal trails

Run the [persistence probe](../../examples/flight-trail-check/main.ts) on each backend for both revisions when changing history acceptance or blending. It settles 64 frames, then draws a moving occluder or switches a light off while the wall, cameras and histories stay in place. The portal source and the two-history output are measured separately against a neutral sequence from the same revision, at the same jitter phase.

Use the same probe and shot runner for both builds. Set `target` to the built site directory and `report` to the JSON output path for the revision and backend being captured. For a revision that predates the probe, copy the candidate build's `dist/examples/flight-trail-check/` directory into the baseline site after building it.

```sh
node "$harness" --root "$target" --page examples/flight-trail-check/index.html \
  --mode plain --frames 3 --size 1280x720 --url-params "backend=$backend" \
  --out "${report%.json}.png" > "$report"
node test/render/flight-trail-compare.ts --baseline "$before" --candidate "$after"
```

The comparator verifies the captured jitter, raster sizes and neutral repeat. The delayed shutter must match the ordinary shutter in the captures through frame 71 and make a larger RGB difference at frame 72. Compare the total and last-frame absolute RGB error and the largest channel difference over the eight frames after the change; each case is also reported over the pixels the stimulus reached, by band of the wall (fine stripes, wide stripes, flat). The tool returns 1 for an increase and 2 for incomplete or incompatible captures. Keep the accompanying rail comparison to check static detail as well.

The rule that keeps a still silhouette's history in a temporal view moved the reference. Before it, the depth test dropped the history of an edge in half of the frames, so a still crate's edges flickered: 655 flickering pixels against 25 with `Engine.frame` in a canvas view on WebGPU, and 51 with the rule. What a shutter leaves behind over the eight frames is 2.6 to 3.6 % more with the rule, and the comparator reports an increase. Take a baseline from a build that has the rule.

The [motion probe](../../examples/flight-check/motion.ts) only measures. It settles the portal probe's rails for 64 frames and then reveals them in one frame, crosses them with an occluder at 0.3, 1 and 3 pixels a frame, or pans the source camera at 0.1, 0.3 and 0.6, at each scale. Capture it with the portal probe's command and `--url-params "native=1&motion=1&backend=$backend&width=$width"` (or `motion=upscale50` for one scale) for both revisions, and compare the recorded rail rows with each other offline.

The [perspective probe](../../examples/flight-check/isolation.ts) draws eight transparent frames into a 256 × 144 rectangle. It repeats after another camera has updated shared transforms, cutting that other camera during the sequence. Every RGBA byte matched, including partial alpha. History ages ended at 7 and 2. Releasing both lists left exactly the same tracked bytes as releasing the first.

The [portal probe](../../examples/flight-check/history.ts) compares unjittered output with three temporal source scales at medium quality. The foreground stays at 100%. Over 24 frames, a red object passes behind a nearer green one, and then the destination cuts. No red or green trail appeared on the exposed blue centre line outside the five-pixel filter footprint. The cut reset the source from age 20 to 0 as the foreground reached 22. Flat pixels after the cut differed from the fresh shot by at most zero display steps on WebGPU and one on WebGL 2. A two-pixel vertical overscan keeps the portal silhouette outside the jittered projection while retaining its UV mapping.

The [bright-edge probe](../../examples/flight-check/ringing.ts) resolves a target at 50% with an edge 80 times brighter than the grey beside it. Without the range clamp, the grey beside the edge went to 0 on both backends. With it, the grey stays within one display step.

The [horizon probe](../../examples/flight-check/horizon.ts) looks along a striped ground from a still camera at 640 × 360. Under the horizon one pixel spans more than 1% of depth between two jitters. A plain 1% test discarded history on about 21,900 pixels a frame there, and the band under the horizon changed by a mean of 44.9 (WebGPU) and 45.5 (WebGL 2) levels a frame. With the slope allowance it changes by 10.0 and 7.3, and the check requires less than 20. On the portal probe's flat rails the depth test discarded no pixel at any scale, and the allowance left the rail contrast below unchanged. That loss had other causes. The source view resolves 4× MSAA and then jitters, which filters a thin line twice. The receiving camera sampled the portal texture at jittered positions, and below full scale the current frame was upsampled bilinearly; the portal lookup and the Catmull-Rom upsample below replace both. With the receiving view unjittered, the source alone kept 72.92 / 64.12 / 49.49 on WebGPU and 74.85 / 64.51 / 36.55 on WebGL 2. With the source unjittered, the receiving view alone gave 71.46 and 70.41.

### The portal lookup without jitter

A temporal view draws through a jittered projection. A surface that shows a view target therefore read the target's texels a fraction of a pixel off on each frame, and the resolve blurred a portal its source view had already resolved a second time. When a list has a temporal view, `prepareViews` now draws every opaque material whose base colour is a view target with the engine's own hook ([view-unjitter.ts](../../src/render/view-unjitter.ts)). The hook changes one line of the stock text: the base colour is sampled at uv + dpdx(uv) · jx + dpdy(uv) · jy, where (jx, jy) is the resolve's jitter for that frame in raster pixels. GLSL subtracts the dFdy term, because its rows count from the bottom. The jitter is in the frame block's `jitter` slot, which the resolve writes when it begins a frame and sets back to 0 once the frame's uniform is uploaded ([taa-frame.ts](../../src/render/taa-frame.ts), [gl/taa.ts](../../src/render/gl/taa.ts)). A view without a resolve, a view drawn into a target and a single-camera frame without TAA all read 0, and at 0 the hook samples the texels the stock text samples.

The material keeps its own description and gains no user hook. Only the material set's hook table names the engine's hook, and spawns, `setMaterial`, mirrors, per-axis scale and scene edits pick the custom variant from that table, as they do for a user's hook. An edit builds the materials it adds from their descriptions, and the slots it does not touch keep the set's entry ([edit-webgpu.ts](../../src/render/edit-webgpu.ts), [gl/edit-gl.ts](../../src/render/gl/edit-gl.ts)). An edit cannot add a material or a static that samples a view target ([view-edits.ts](../../src/render/view-edits.ts)), so it never adds one the re-key misses.

Masked, blended, additive, glass and impostor materials, and a target in the emissive slot, are left as they were. A mesh with morph targets or a secondary UV set keeps the plain variant, because a hooked pipeline takes neither yet, so it still samples the target jittered. `prepareViews` refuses a material whose base colour is a view target when it also names a hook, animates its base colour placement or reads a secondary UV set. The development build names the material; production gives the code.

The portal probe's rails, against integration's head (1417913b) and with the portal lookup, the Catmull-Rom upsample and the rg11b10ufloat take-back. Each entry is contrast / variance.

| Backend | 100% before | 100% after | 75% before | 75% after | 50% before | 50% after |
| --- | --- | --- | --- | --- | --- | --- |
| WebGPU | 63.07 / 13.39 | 72.39 / 10.40 | 55.81 / 4.54 | 64.51 / 1.21 | 36.67 / 13.76 | 56.14 / 8.42 |
| WebGL 2 | 64.38 / 8.23 | 74.45 / 6.08 | 56.21 / 3.32 | 64.12 / 1.52 | 27.94 / 2.08 | 47.31 / 1.06 |

The [lookup probe](../../examples/flight-check/unjitter.ts) runs with the portal probe on both backends.

- A temporal canvas view shows a static portal, a spawned one and a moving one within 2 levels of a view without jitter in the same frame (1 on WebGL 2). Without the re-key they differ by up to 89 levels.
- A view without a resolve and a view drawn into a target, in the same frames, match a list without any temporal view exactly. With the jitter left in the frame block after the upload, they differ by up to 90 and 49 levels.
- At a jitter of 0 the re-keyed material draws bit for bit as the plain one, the direct way and the HDR way, and it still casts and receives a shadow. The target shows a band of single texels there, so a lookup offset by half a pixel at 0 differs by 54 levels and fails the check.
- After an edit that adds a material and a mesh drawn with the portal's material and replaces the portal static's mesh, the static and a spawn of the new mesh stay within 2 levels.

On the other pages that resolve TAA, the lookup changes confluence-check alone. Its portal is drawn by a temporal view at 75%. Its screenshot changes in 3,862 pixels on WebGPU (by up to 9 levels) and 4,485 on WebGL 2 (by up to 8), and the count of pixels the ranged GI writes relight moves from 18,254 to 18,253 and from 18,599 to 18,602.

The lookup costs no start byte: the hook's text edits, the re-key and the variants it compiles load with the views, in chunks of their own.

### The rail gate

The portal probe checks a gate for each temporal scale, 100%, 75% and 50%, on each backend, at width 1920. Rail contrast must rise above integration's figure at 1417913b, and variance must not rise above it, with 2 to spare at 50%. A sharper resolve therefore cannot pass by aliasing. The figures are Apple Metal 3's on Chrome 158; another GPU or browser rasterises the rails otherwise and measures other figures. Before the portal lookup, the upsample alone raised the variance at 75% on both backends (3.20 against 3.04 on WebGPU, 4.28 against 3.32 on WebGL 2), so that half could not be checked; with the lookup it falls to 1.21 and 1.52. Clamping to the range of the 3 × 3 neighbourhood instead of the four texels around the point moved no figure by more than 0.05 (WebGL 2 at 75%: 58.39 / 4.30), so the resolve keeps the four texels it already loads. The figures below come from one build on Chrome 158.0.8127.108, Apple Metal 3, on 14 December 2026, before Catmull-Rom and with it. Each entry is contrast / variance. Point-sampling the current frame instead of filtering it raised WebGPU's contrast at 50% to 49.53, but variance rose to 30.56, so the gate failed. On WebGL 2 point-sampling gave 39.73 / 3.31, which the gate passes, but the bright-edge probe's horizontal edge then swung by 20 levels, and that check failed on both backends.

| Backend | 75% before | 75% Catmull-Rom | 50% before | 50% Catmull-Rom |
| --- | --- | --- | --- | --- |
| WebGPU | 55.81 / 4.54 | 58.03 / 4.45 | 36.67 / 13.76 | 41.16 / 13.93 |
| WebGPU, with the rg11b10ufloat fix at 2⁻⁶ | 55.68 / 3.04 | 58.11 / 3.20 | 36.22 / 6.35 | 40.49 / 7.90 |
| WebGL 2 | 56.21 / 3.32 | 58.39 / 4.28 | 27.94 / 2.08 | 36.46 / 2.24 |

At 50% WebGL 2's contrast sits below WebGPU's because of rasterization, not the resolve. Both backends give the same jitter on every frame. The gap already appears on the first frame after a cut, before any history exists. With 4× MSAA off, contrast is 22.61 against 22.95, though variance still differs (108.6 against 88.2).

A probe that covered strips of one pixel showed which samples each backend uses. In the engine's top-down image, WebGPU covers the standard pattern (0.375, 0.125), (0.875, 0.375), (0.125, 0.625), (0.625, 0.875). WebGL 2 covers the same pattern mirrored vertically: (0.375, 0.875), (0.875, 0.625), (0.125, 0.375), (0.625, 0.125). Its rows count from the bottom, and the hardware places the samples in its own row order.

The rails are 0.6 raster pixels wide at 50% and run 24.6 pixels across per pixel down. Each sample row therefore meets the rails at its own phase, and mirroring those rows changes the coverage pattern. Mirroring the rails moved WebGPU close to WebGL 2's figures: at 50% its contrast fell to 35.83 and its variance to 2.67. The swap is not exact, since WebGL 2 with mirrored rails gave 38.97 / 2.5, not WebGPU's 41.16 / 13.93.

Mirroring the jitter's y on WebGL 2 as well does not close the rest. With the portal lookup, the rails mirrored on WebGL 2 alone and then together with its jitter's y gave the figures below, each against the unmirrored WebGPU of the same build. Mirroring the jitter moved WebGL 2's variance further from WebGPU's at every scale, and its contrast at 100% and 75%, so it does not ship, and the rest stays unexplained.

| WebGL 2 | 100% | 75% | 50% |
| --- | --- | --- | --- |
| As drawn | 74.45 / 6.08 | 64.12 / 1.52 | 47.31 / 1.06 |
| Rails mirrored | 71.93 / 16.30 | 64.18 / 1.38 | 58.22 / 5.95 |
| Rails and jitter y mirrored | 71.57 / 21.34 | 62.98 / 2.86 | 57.63 / 1.55 |
| WebGPU, unmirrored | 72.39 / 10.40 | 64.51 / 1.21 | 56.14 / 8.42 |

The [bright-edge probe](../../examples/flight-check/ringing.ts) also has a horizontal edge, where both backends cover the same samples. It showed a second difference, which came from the scene colour format.

- The two backends gave the same current frame at every jitter, and the same first frame after a cut.
- Once history was blended, WebGPU's edge row took the current colour alone on the frames where that colour was grey, and WebGL 2 kept the history. Over the last four frames WebGPU's edge row swung by 115 levels and WebGL 2's by 6.
- On such a frame both resolves read the same history luma and the same box luma, but WebGPU's clip factor was 0.001 against WebGL 2's 1.

WebGPU keeps the scene colour in rg11b10ufloat, with 6 mantissa bits for red and green and 5 for blue. A grey it stores once keeps red equal to green, but blue may differ, giving a Co of up to 2⁻⁷ of its luma, so a partly covered edge texel between grey and bright carries a little chroma. History blended from such texels keeps it. Over a neighbourhood of exact greys the YCoCg box has no chroma width, so the clip cut that history away. With the scene colour forced to rgba16float, WebGPU's edge matched WebGL 2's row for row, and its variance at 50% fell from 13.93 to 7.47.

The rg11b10ufloat resolve now handles this rounding before the box test. Rounding blue alone moves chroma along Co = 2 · Cg. The resolve takes back up to 2⁻⁷ of the history's luma along that line (`TAA_RG11B10_CHROMA`). That is the most one store gives, whether the GPU rounds to nearest or toward zero; `taa-math.ts` derives it. A tint along the same line past it, blue against yellow, is clipped, as is a tint off the line, red against green. WebGL 2 and an rgba16float scene colour run the unchanged resolve.

Some texels go past the bound and are clipped like any colour. These are an MSAA pixel whose samples differ (stored once per sample and again by the resolve: about 2⁻⁶ rounding to nearest, more toward zero), Catmull-Rom's negative lobes, and the history's own rgba16float steps. The probe runs with 4× MSAA, and its edge row holds still within 7 levels on WebGPU and 6 on WebGL 2. With the take-back off, the check fails at 115 on WebGPU.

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

Part of the gap at 50% comes from the mirrored sample pattern and the rest is unexplained, so the 50% gate keeps each backend's own figures.

Chrome 158.0.8127.36, Apple Metal 3, DPR 1, 13 December 2026. Each run passed the 17 checks the page had then, with zero GPU errors and late compiles. The entries in each group follow the order **unjittered / 100% / 75% / 50%**. The resolutions are 1920 × 804 and 3840 × 1608.

| Backend and width | Target MB | Rail variance | Rail contrast | Wall ms with probes | GL draw ms |
| --- | --- | --- | --- | --- | --- |
| WebGPU 1920 | 117.3 / 203.8 / 203.8 / 203.8 | 0 / 13.39 / 4.53 / 13.54 | 84.78 / 63.07 / 55.82 / 36.66 | 5.10 / 14.80 / 11.70 / 14.75 | — |
| WebGPU 3840 | 469.3 / 815.1 / 815.1 / 815.1 | 0 / 12.39 / 7.12 / 4.92 | 84.89 / 62.77 / 55.84 / 31.64 | 6.30 / 18.90 / 16.50 / 20.05 | — |
| WebGL 2 1920 | 185.2 / 271.9 / 271.9 / 271.9 | 0 / 8.23 / 3.31 / 2.08 | 84.78 / 64.38 / 56.23 / 27.94 | 6.95 / 8.55 / 8.40 / 8.50 | 4.29 / 9.19 / 8.76 / 7.82 |
| WebGL 2 3840 | 741.0 / 1087 / 1087 / 1087 | 0 / 8.12 / 5.41 / 2.76 | 84.89 / 64.13 / 56.24 / 31.11 | 13.90 / 21.80 / 16.70 / 16.75 | 10.21 / 28.06 / 20.22 / 17.72 |

These figures were taken with the 8-point jitter cycle at every scale, before the longer cycles above. Target MB are decimal `stats.targetBytes`. For the thin stationary rails, variance averages per-pixel red-channel variance over five frames. Contrast averages absolute differences between adjacent pixels of their time average. Half-scale lost a substantial amount of line contrast. Test 75% first if detail matters, and keep the unjittered option available.

Timings are single-run medians under shared machine load. Wall time includes two row readbacks and canvas composition for frames 2–23. GL draw times cover both views using disjoint timer queries for available samples tagged above frame 3. WebGPU camera lists currently lack per-slot timestamps. The resolve alone has no isolated timing here. These synthetic probes cannot establish a frame-rate gain for a full scene.
