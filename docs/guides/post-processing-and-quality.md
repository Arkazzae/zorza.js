# Post-processing and quality tiers

How to set the look of the final picture (tone mapping, bloom, grading, depth of field, exposure), how to hold a frame-time budget with dynamic resolution, and what the four quality tiers change. For someone tuning a game's picture and its performance on different machines.

## Settings

`engine.post` is a plain record (`PostSettings`). Write its fields at any time; the next frame applies them. Effects the tier does not allow are ignored.

```ts
import { generateLut } from '../../src/engine.ts';

const post = engine.post;
post.toneMapper = 'aces';
post.bloom = 0.04;                 // natural lens glare is 0.02 to 0.06
post.vignette = 0.2;
post.autoExposure = true;
post.dynamicResolution = true;     // hold targetGpuMs by scaling the internal resolution
engine.setColorLut(generateLut(32, (rgb) => {   // display-referred, in and out in [0, 1]
  rgb[0] = rgb[0] * 1.05;
  rgb[2] = rgb[2] * 0.92;
}));
```

| Field | Default | Effect |
| --- | --- | --- |
| `toneMapper` | `'neutral'` | `'neutral'` (Khronos PBR Neutral), `'aces'` (Hill's ACES fit, as published: darker midtones than Neutral), `'agx'` (AgX base, minimal polynomial fit) or `'none'` (no curve). |
| `bloom` | 0 | Energy-conserving mix towards the blurred scene: `output = mix(scene, blurred scene, bloom)`. 0 runs no bloom passes at all. |
| `bloomRadius` | 0.7 | Spread, 0 to 1: the share of each wider blur level. |
| `lutStrength` | 1 | Blend of the colour LUT. The LUT is neutral, and skipped, until `engine.setColorLut(lut)`. |
| `vignette` | 0 | Corner darkening, 0 to 1. |
| `grain`, `grainSeed` | 0, -1 | Monochrome midtone film grain amplitude in display units (0.03 to 0.08 is visible); `-1` advances the pattern every frame, a number fixes it. |
| `dither` | 1 | Triangular dither amplitude in 8-bit steps. Hides banding in dark gradients. 0 is off. |
| `autoExposure` | `false` | Meters the scene and adapts exposure over time. Multiplies `scene.exposure`. |
| `exposureCompensation` | 0 | Bias of the metered exposure, in stops. |
| `autoExposureMin`, `autoExposureMax` | -4, 4 | Range of the automatic multiplier, in stops. |
| `adaptBrighter`, `adaptDarker` | 3, 1 | Adaptation rates in 1/s towards a brighter and a darker scene. |
| `depthOfField` | `false` | Thin-lens depth of field. Needs a tier with the knob (`high` and `ultra`). |
| `focusDistance` | 5 | Distance in metres that is in focus. |
| `aperture` | 0.05 | Entrance-pupil diameter in metres. Blur grows with it and as the field of view narrows, as with a real lens. |
| `maxBlur` | 0.02 | Largest blur radius as a fraction of the image height. |
| `dynamicResolution` | `false` | Hold `targetGpuMs` by scaling the internal resolution between the tier's bounds. |
| `targetGpuMs` | 14 | The GPU frame time dynamic resolution aims to stay under, in ms. |
| `renderScale` | 1 | Internal resolution as a fraction of the canvas when `dynamicResolution` is off, capped by the tier. |
| `sharpen` | 0.5 | Contrast-adaptive sharpening while the scene is upscaled, 0 to 1. 0 is plain bilinear. |
| `debugRamp`, `passRepeat` | `false`, 1 | Test aids: draw HDR ramps in place of the scene, and encode the post passes N times so one execution's cost can be measured on a busy machine. Leave them alone in a game. |

`createPostSettings()` returns a record with these defaults. A scene's own brightness is `scene.exposure` (default 1); `scene.envIntensity` scales the environment lighting; `scene.clearColor` is the background where nothing is drawn.

### How it is built

- **Off means off.** Every effect is a flag in the post chain's own uniform, never a pipeline variant. A disabled effect runs no pass, and with every effect off the output is bit-identical to the plain output pass. Only tone mapping and dither are on by default.
- **Order of the output pass:** scene sample (plus sharpening when upscaled) → depth of field → bloom mix → vignette → exposure (manual × automatic) → tone map → sRGB → colour LUT → grain → dither. The LUT is therefore display-referred: grade it as you would an image.
- **Auto exposure** meters the smallest level of the bloom chain on a centre-weighted grid, as the mean of the log luminance, and adapts on the GPU with no readback. It uses that chain whether or not bloom is on.
- **Depth of field** runs at half canvas resolution and counts a sample only when its own disc covers the pixel, so blurred background does not smear over in-focus foreground.

### Colour grading

Make the LUT with code, or grade an image:

| Helper | Use |
| --- | --- |
| `generateLut(size, fn)` | Build from a function on display-encoded colour (load time). |
| `neutralStrip(size = 32)` | Returns `{ width, height, pixels }`: a neutral horizontal strip (RGBA8). Save it as a PNG, grade it in an image editor, load it back. |
| `lutFromImage(bitmap)` | Read a graded strip you decoded as an `ImageBitmap` (browser, load time). |
| `lutFromStrip(pixels, width, height)` | The same from pixels; horizontal and vertical strips are accepted. |
| `neutralLut(size = 32)` | The identity. |

Call `engine.setColorLut(lut)` at load or on a scene change, not every frame (it uploads); `setColorLut(null)` returns to neutral. Set `post.lutStrength` to blend.

## Dynamic resolution

The scene can be drawn at a fraction of the canvas and upscaled; the canvas, and any DOM interface over it, stay at native resolution. Two ways to set it:

- **Fixed:** `dynamicResolution = false` and `renderScale` (default 1, capped at the tier's maximum; the `low` tier renders at 85 % by design).
- **Adaptive:** `dynamicResolution = true`. With timestamp queries, the controller reads the GPU frame span, models cost as proportional to the scale squared, aims at 0.9 times `targetGpuMs`, and holds anywhere in 0.8 to 1 times the target. It steps by 0.025, downward after 3 consecutive over-budget samples and upward after 30 under-budget ones, and keeps a scale that was over budget blocked for a while. Without timestamps it watches the rate of missed display refreshes (a frame longer than 1.5 times the larger of the target and the refresh period, with the period assumed no slower than 60 Hz): it steps down by 0.1 on sustained misses and probes upward by 0.05 after 120 clean frames. The scale stays inside the tier's bounds.

Changing the scale allocates nothing, creates no pipeline and invalidates no bind group: the targets are allocated once at the largest scale and the scene is drawn into their top-left sub-rectangle. Read what happened in `stats.renderScale`, `renderWidth`, `renderHeight`, `renderScaleMin` and `renderScaleChanges`.

## Quality tiers

`createEngine(canvas, { tier })` picks one of `'low'`, `'medium'`, `'high'` (the default) or `'ultra'`. The engine does not choose for you: decide from your own knowledge of the device (screen size, a settings menu, a benchmark at start-up) and read the result in `engine.knobs`. Code reads knobs, never tier names. The tier is fixed for the engine's life.

| Knob | low | medium | high | ultra |
| --- | ---: | ---: | ---: | ---: |
| `msaa` (samples) | 1 | 4 | 4 | 4 |
| `shadowMapSize` (page side, texels) | none | 512 | 1024 | 2048 |
| `shadowCasters` (spot and point lights) | 0 | 2 | 4 | 4 |
| `shadowCascades` | 0 | 2 | 4 | 4 |
| `bloomMips` (blur levels) | 4 | 5 | 6 | 6 |
| `bloomDivisor` (first level at canvas / n) | 4 | 2 | 2 | 2 |
| `depthOfField` | no | no | yes | yes |
| `dofSamples` (largest gather) | 0 | 0 | 32 | 64 |
| `minRenderScale`, `maxRenderScale` | 0.6, 0.85 | 0.7, 1 | 0.75, 1 | 0.85, 1 |
| `textureMaxSize` (texels) | 1024 | 2048 | 2048 | 4096 |
| `anisotropy` | 1 | 4 | 8 | 16 |
| `maxDpr` (backing-store pixel ratio cap) | 1 | 1.5 | 2 | 2 |
| `opaqueColor` (how refraction reads what is behind it) | exact | exact | exact | exact |

Scene colour is `rg11b10ufloat` when the adapter can render to it and `rgba16float` otherwise, whatever the tier. Memory grows with the tier mainly through shadow pages ([lights and shadows](lights-and-shadows.md#shadows)), render targets and textures; read `stats.textureBytes`, `targetBytes`, `bufferBytes` and `shadowBytes`.

Try a tier without touching code: add `&tier=low` to a viewer URL, or to your own page if it reads the parameter.
