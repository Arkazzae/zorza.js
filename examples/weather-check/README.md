# Water, mist and weather controls

Run from the root of the engine checkout.

```sh
node tools/build.ts
node tools/gpu-pass.ts --only weather-check,volume-light-check,refraction-check,volume-glass --frames 3
```

Open [the page](index.html) after building to see the image comparisons. Pass `?backend=webgl2` for WebGL 2. The JSON reports include per-case checks, target and texture bytes and individual frame times including synchronous canvas readback. The page uses generated geometry and shaders and needs no other assets.

## Measured controls

Chrome 158.0.8127.36, Apple Metal 3, DPR 1, engine working tree based on `c3d5b112`, 12 December 2026. Both backends passed 26 checks each with no GPU errors or late compiles. The weather fixture uses 320 × 180 pixels, medium quality, an orthographic camera, no dithering, linear tone mapping and TAA off. The recorded time is the median wall time in ms for one frame **including readback** after one warm-up frame. These short runs do not establish GPU cost or a speed ranking.

| Control → candidate | Frames each | WebGPU ms | WebGL 2 ms | Change in target bytes, WebGPU / WebGL 2 |
| --- | ---: | ---: | ---: | ---: |
| Mist slices → shadowed density | 15 | 1.80 → 1.70 | 2.00 → 1.90 | +460,800 / +691,200 |
| Baked reflection → screen tap | 4 | 1.20 → 1.30 | 0.95 → 1.35 | 0 / 0 |
| Baked reflection → second camera | 4 | 1.20 → 0.65 | 0.95 → 1.40 | +2,649,602 / +4,147,200 |
| Three synchronised layers → single draw | 12 | 0.70 → 1.20 | 1.25 → 1.50 | 0 / 0 |

The target deltas use `stats.targetBytes`. Asset textures are separate. The second camera's change in `textureBytes` was +204,544 on WebGPU and −57,600 on WebGL 2. Compare resource counters within one backend. The two mist density grids add 2,048 texture bytes on each.

### Mist at the near plane

[Mist](mist.ts) moves two overlapping plumes in opposite directions and takes the camera's near plane from 2.45 to 0.70 m through the first plume. Compare 16 blended slices with the same extinction in two R8 fields. The slices have an authored canopy shadow. Rendering the fields again without shadows isolates the directional term. At the branch the unshadowed red channel of 144 / 145 fell to 0 / 0. Opaque depth stopped both techniques. Through tinted glass, the green-minus-red signal was 44 / 45 with volume transport, zero with the slices drawn after glass.

For six unobstructed rays, integrate transmission to the sun and toward the eye analytically. The temporal metric is the mean absolute change in signed error between consecutive frames, measured in 8-bit red steps. The slices scored 0.750 / 0.631 and the field 0.405 / 0.095. Peak absolute errors fell from 5 / 2 to 1 / 1. Mean projected coverage before opaque rejection was 15 screens of slices versus two half-resolution marches and two full composites (2.5 screen equivalents). This is a geometric estimate. It excludes MSAA, shader cost, depth rejection and auxiliary attachments.

**Decision.** Prefer shadowed fields for a camera entering spray or looking through glass. Keep slices for short, art-directed shafts and devices without cascade support. The test integrates boxes back to front. It does not solve multiple scattering or mutual shadowing between media. The coverage-based glass split remains approximate.

### Reflection at the top edge

[Reflections](reflections.ts) uses a flat river and a bank at known depth. A red square crosses the view twice and then moves above the visible frame. A static texture never reflects it. The screen hook mirrors the bank about its projected waterline in the existing output draw and fades at the top 4% of the source. It finds 270 red pixels on each visible frame and reproduces the fallback below the valid region exactly. A mirrored camera writes 160 × 90 pixels with the river excluded by a mask. It finds 220 red pixels in all four frames within 0.14 px of the predicted centroid on each backend.

**Decision.** A second view earns its memory cost when a moving offscreen subject must remain visible in a bounded flat mirror. Check `caps.viewTargetMaxSize` first. The screen tap has no depth trace and assumes a single known shoreline. Retain the baked approximation for irregular water and unavailable targets. Neither prototype handles arbitrary underwater geometry, curved surfaces or oblique clipping.

### Horizon and cloud handoff

[Atmosphere](atmosphere.ts) models three 100 m segments along the ray. The independent control deliberately varies wind speed and sun bearing by layer. The next control uses the same sun, advection, height profile and Beer–Lambert law in all three. The final variant integrates all 12 samples in one draw. A 192-step CPU integral with the common inputs gives the reference. These are synthetic flight cues at 39–46, 52, 54, 57 and 60 s.

Both backends reported the same mean absolute red-channel errors in the horizon and upper-deck regions. Independent layers scored 6.858 and 3.774, shared layers 0.096 and 0.059, and one draw 0.025 and 0.040. The latter two agree within one sRGB step over all channels and frames on RGBA16F. To match WebGL 2 precision, the atmosphere comparison requests a canvas with alpha on WebGPU and draws an opaque sky over it. The other comparisons use their normal formats.

**Decision.** Share weather inputs in the application. Retain separate draws where individual layers need depth, shadows or independent art direction. Defer replacing them with a new renderer pass. The compact WebGPU format is an open difference. With `?compact=1` the default RG11B10 target showed a maximum difference of **5**, failing the same two-step check. Repeated blending rounds intermediate colours. The example leaves that failure reproducible.

### Local lights and glass

The [moving-light control](../volume-light-check/main.ts) uses a 300 × 200 canvas and four positions. Here each cell gives mean absolute channel error against 64 midpoint samples, with the original tier cadence followed by 24 samples.

| March resolution | Point, WebGPU | Spot, WebGPU | Point, WebGL 2 | Spot, WebGL 2 |
| --- | ---: | ---: | ---: | ---: |
| Half | 21.46 → 0.16 | 25.77 → 2.96 | 21.49 → 0.17 | 25.91 → 2.96 |
| Quarter | 42.00 → 0.21 | 33.87 → 2.91 | 42.10 → 0.18 | 34.06 → 2.91 |

The 24-sample frame stayed within 9 steps of two independent 1,024-step CPU rays. WebGPU's clustered and flat images agreed exactly. WebGL 2 used flat lighting. After four TAA frames the first frame without the local lights had zero residual red or blue. Keep `localLightSteps` opt-in. The extra lighting evaluations use the same targets, and a narrow light can still fall between samples.

The [refraction control](../refraction-check/main.ts) preserves centre refraction and thickness while fading invalid screen exits. Animated normal UVs move the highlight and transmission together. Keep separately authored foam and film where their appearance or sorting requires them. This test does not derive thickness from scene depth or replace the application's water composition.

Fixture SHA-256 values for this run, using TypeScript files in alphabetical order.

```text
05e1ca5667d9923a78e5b633d0df75b798f6ef52e0b0fb06ded8fcde4a049d37  cat examples/weather-check/*.ts
aba6d2ae4fb1fbf40346d488b8ce20094f13ba8b43964273c6d5c4d63052880d  examples/volume-light-check/main.ts
```

### Two weather fronts

The [0.7.2 control](fronts.ts) uses `createAtmosphere` to move two banks together, reverse the wind and separate them again. An orthographic camera samples ground fog, the inside of the cloud and the clear region above it. A red wall measures transmission. The sun contributes green and a moving point contributes blue. TAA is off for the backward seek.

The motion check finds the centre of pixels brighter than half the blue peak at 1.5 and 2.5 seconds. At 40 pixels per metre the two centres should be (180, 90) and (220, 90), within three pixels per axis.

On a device with TAA, four lit frames build history as the point moves. The next frame switches off only that light, keeping the camera and density fixed. The same history must advance for eight more frames. With a black wall, blue must fall to at most one output step from the first dark frame. The red wall can leave a blue trail in the temporal resolve. Both runs record the last lit peak and all eight dark peaks in `stats.blackWallFlash` and `stats.redWallFlash`. The latter measures the trail without requiring it to vanish.

To repeat the comparison, run the page on both backends and inspect the two `trail` arrays. On Apple Metal 3 the red wall left peaks of 24, 17, 15, 14, 13, 12, 11 and 10 after a lit peak of 234 on both paths. The black wall left zero throughout.

```sh
node tools/build.ts
mkdir -p .shots
for backend in webgpu webgl2; do
  node tools/shot.ts --page examples/weather-check/index.html --url-params "backend=$backend" \
    --frames 3 --out ".shots/weather-$backend.png" > ".shots/weather-$backend.json"
done
```

Running `node tools/gpu-pass.ts --only weather-check --frames 3 --out .shots/weather-072` after the build on Apple Metal 3 produced a maximum red error of **1** output step against a separate 1,024-step integral on both WebGPU and WebGL 2. The check accepts up to 8 steps, and also requires the green channel to rise above 40 somewhere in the frames it reads. With TAA off, the flash peaked at 255 with zero blue after it ended. Backward seek restored the saved image exactly. Disabling the lights left no green or blue. Six updates submitted 497,664 bytes from a 48 × 36 × 48 field, then a repeated timestamp submitted zero bytes. This control disables procedural erosion for the analytical comparison. The Node tests separately check advection of world-space detail. Density generation and upload occur before the fixture's frame timer.
