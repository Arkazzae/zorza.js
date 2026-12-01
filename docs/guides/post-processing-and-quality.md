# Post-processing and quality tiers

Configure tone mapping, bloom, color grading LUTs, depth of field, auto exposure, dynamic resolution, and the four quality tiers.

## Post settings (`engine.post`)

`engine.post` is a mutable `PostSettings` record applied on the next frame with zero allocations. Disabled effects run zero passes and leave output bit-identical to the plain output pass.

```ts
import { generateLut } from 'zorzajs';

const { post } = engine;
post.toneMapper = 'aces';
post.bloom = 0.04;          // subtle lens glare: 0.02–0.06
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

| Field | Default | Effect |
| --- | --- | --- |
| `toneMapper` | `'neutral'` | `'neutral'` (Khronos PBR Neutral), `'aces'` (Hill ACES fit), `'agx'` (AgX base), or `'none'` |
| `bloom`, `bloomRadius` | `0`, `0.7` | Energy-conserving mix `mix(scene, blur, bloom)` (`0` runs no bloom pass); `bloomRadius` in `[0, 1]` |
| `lutStrength` | `1` | Blend factor for the active LUT set via `engine.setColorLut(lut)` |
| `vignette` | `0` | Corner darkening (`0`–`1`) |
| `grain`, `grainSeed` | `0`, `-1` | Monochrome midtone film grain (`0.03`–`0.08` visible); `-1` animates per frame, ≥ 0 fixes seed |
| `dither` | `1` | Triangular 8-bit dither amplitude (`0` disables) |
| `autoExposure` | `false` | GPU log-luminance metering multiplying `scene.exposure` (no CPU readback) |
| `exposureCompensation`, `autoExposureMin`, `autoExposureMax` | `0`, `-4`, `4` | Metering bias and clamp range in EV stops |
| `adaptBrighter`, `adaptDarker` | `3`, `1` | Adaptation speeds (`1/s`) |
| `depthOfField`, `focusDistance`, `aperture`, `maxBlur` | `false`, `5`, `0.05`, `0.02` | Thin-lens DoF (`high`/`ultra` tiers only): focus in meters, entrance pupil in meters, max blur fraction of height |
| `dynamicResolution`, `targetGpuMs` | `false`, `14` | Adaptive internal resolution scaling toward `targetGpuMs` |
| `renderScale`, `sharpen` | `1`, `0.5` | Fixed internal resolution scale (when `dynamicResolution` is off) and CAS upscaling sharpness (`0`–`1`) |

**Output pass pipeline order:**
`scene sample (+ CAS sharpen if upscaled) → DoF composite → bloom mix → vignette → exposure (scene.exposure × auto) → tone map → sRGB → 3D LUT → grain → dither`

## Color grading LUTs

Because the LUT runs after sRGB conversion, grade it like a normal display image:

- `generateLut(size, fn)` — build procedurally from a callback operating on `[0, 1]` RGB.
- `neutralStrip(size = 32)` — generate a neutral RGBA8 strip to save as PNG and grade in an image editor.
- `lutFromImage(bitmap)` / `lutFromStrip(pixels, width, height)` — load horizontal or vertical graded strips.
- `neutralLut(size = 32)` / `engine.setColorLut(null)` — reset to identity.

Call `engine.setColorLut()` at load or scene transitions, not per frame (it uploads to the GPU).

## Dynamic resolution

Draws the 3D scene into the top-left sub-rectangle of fixed max-scale targets and upscales to native canvas resolution (keeping HTML overlays razor sharp), with zero reallocation or pipeline changes:

- **Fixed:** leave `dynamicResolution = false` and set `post.renderScale` (clamped to the tier's `[minRenderScale, maxRenderScale]`).
- **Adaptive:** set `dynamicResolution = true` and `targetGpuMs`. With `timestamp-query`, scales by `0.025` steps (down after 3 over-budget frames, up after 30 under-budget). Without timestamps, monitors missed display refreshes.
- Monitor `stats.renderScale`, `renderWidth`, `renderHeight`, `renderScaleMin`, and `renderScaleChanges`.

## Quality tiers

Choose a tier at startup (`createEngine(canvas, { tier })`, default `'high'`). Tiers stay fixed for the engine's lifetime; inspect active settings on `engine.knobs`:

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

Test tiers quickly in the viewer with `?scene=post&tier=low` or `?scene=dynres`.
