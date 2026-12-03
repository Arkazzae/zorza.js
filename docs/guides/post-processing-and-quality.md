# Post-processing and quality tiers

Post-processing settings live on `engine.post`. Change any field whenever you like and the next frame picks it up with zero allocations. Effects you leave off don't run a pass and leave the image bit-identical to the plain output pass.

## `engine.post` settings

```ts
import { generateLut } from 'zorzajs';

const { post } = engine;
post.toneMapper = 'aces';
post.bloom = 0.04;          // subtle lens glare is usually 0.02 to 0.06
post.vignette = 0.2;
post.autoExposure = true;
post.dynamicResolution = true;

engine.setColorLut(
  generateLut(32, (rgb) => {
    rgb[0] *= 1.05;
    rgb[2] *= 0.92;
  }),
);
```

| Field | Default | What it does |
| --- | --- | --- |
| `toneMapper` | `'neutral'` | `'neutral'` (Khronos PBR Neutral), `'aces'` (ACES SDR fit), `'agx'` (AgX base), or `'none'` |
| `bloom`, `bloomRadius` | `0`, `0.7` | Energy-conserving mix `mix(scene, blur, bloom)` (`0` skips bloom completely); `bloomRadius` in `[0, 1]` |
| `lutStrength` | `1` | Blend strength for the LUT uploaded via `engine.setColorLut(lut)` |
| `vignette` | `0` | Corner darkening (`0` to `1`) |
| `grain`, `grainSeed` | `0`, `-1` | Monochrome midtone film grain (`0.03–0.08` is visible); `-1` animates per frame, ≥ 0 fixes the seed |
| `dither` | `1` | Triangular 8-bit dither amplitude (`0` turns it off) |
| `autoExposure` | `false` | GPU log-luminance metering multiplying `scene.exposure` (zero CPU readback) |
| `exposureCompensation`, `autoExposureMin`, `autoExposureMax` | `0`, `-4`, `4` | Metering bias and clamp bounds in EV stops |
| `adaptBrighter`, `adaptDarker` | `3`, `1` | Adaptation speed (`1/s`) |
| `depthOfField`, `focusDistance`, `aperture`, `maxBlur` | `false`, `5`, `0.05`, `0.02` | Thin-lens DoF (`high` and `ultra` tiers only): focus and entrance pupil in meters, max blur as a fraction of height |
| `dynamicResolution`, `targetGpuMs` | `false`, `14` | Adaptive internal resolution targeting `targetGpuMs` |
| `renderScale`, `sharpen` | `1`, `0.5` | Fixed internal resolution scale (when `dynamicResolution` is off) and CAS upscaling sharpness (`0–1`) |

The output pass runs in this order: scene sample (with CAS sharpen when upscaled), DoF composite, bloom mix, vignette, exposure (`scene.exposure × auto`), tone mapping, sRGB conversion, 3D LUT, grain, and dither.

Version 0.5.1 updates the ACES and AgX fits. Across a 2,744-colour linear RGB grid from black to 32, the largest changes from 0.5.0 were 1.38 and 1.67 sRGB levels respectively on a 0–255 scale.

## Color grading LUTs

Because the LUT applies after sRGB conversion, you grade it just like a normal image:

- `generateLut(size, fn)` builds a LUT in code from a callback operating on `[0, 1]` RGB.
- `neutralStrip(size = 32)` returns a neutral RGBA8 strip you can save as PNG, grade in an image editor, and load back with `lutFromImage(bitmap)` or `lutFromStrip(pixels, width, height)` (horizontal or vertical strips).
- `engine.setColorLut(null)` or `neutralLut(size = 32)` resets to identity.

> [!WARNING]
> Call `engine.setColorLut()` at load time or on scene changes, not every frame — it uploads a new 3D texture to the GPU.

## Dynamic resolution

Zorza can render the 3D scene at a lower internal scale and upscale to the canvas while keeping HTML overlays at native resolution. Targets allocate once at the tier's `maxRenderScale` and render into their top-left sub-rectangle, so changing scale allocates nothing and triggers no pipeline rebuilds.

Leave `dynamicResolution = false` and write `post.renderScale` for a fixed scale, or enable `dynamicResolution = true` with `targetGpuMs` to adapt automatically (stepping by `0.025` with `timestamp-query`, or watching missed display refreshes without it). Track what it's doing via `stats.renderScale`, `renderWidth`, `renderHeight`, `renderScaleMin`, and `renderScaleChanges`.

## Quality tiers

Pass `tier` to `createEngine(canvas, { tier })` (`'low'`, `'medium'`, `'high'` default, or `'ultra'`). The tier is fixed for the engine's lifetime; inspect the active values on `engine.knobs`:

| Knob | `low` | `medium` | `high` | `ultra` |
| --- | ---: | ---: | ---: | ---: |
| `msaa` | 1 | 4 | 4 | 4 |
| `shadowMapSize` (texels) | 0 | 512 | 1024 | 2048 |
| `shadowCasters` (spot/point) | 0 | 2 | 4 | 4 |
| `shadowCascades` | 0 | 2 | 4 | 4 |
| `bloomMips` / `bloomDivisor` | 4 / 4 | 5 / 2 | 6 / 2 | 6 / 2 |
| `depthOfField` / `dofSamples` | no / 0 | no / 0 | yes / 32 | yes / 64 |
| `minRenderScale` / `maxRenderScale` | 0.60 / 0.85 | 0.70 / 1.00 | 0.75 / 1.00 | 0.85 / 1.00 |
| `textureMaxSize` (texels) | 1024 | 2048 | 2048 | 4096 |
| `anisotropy` | 1 | 4 | 8 | 16 |
| `maxDpr` | 1 | 1.5 | 2 | 2 |

Try tiers in the viewer with `?scene=post&tier=low` or `?scene=dynres`.
