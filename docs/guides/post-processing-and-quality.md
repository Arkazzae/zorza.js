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
| `depthOfField`, `focusDistance`, `aperture`, `maxBlur` | `false`, `5`, `0.05`, `0.02` | Thin-lens DoF (`high` and `ultra` tiers only): focus and entrance pupil in meters, max blur as a fraction of height. Skipped under an orthographic camera |
| `taa`, `taaBlend` | `false`, `0.1` | Temporal antialiasing (WebGPU, and WebGL 2 with float colour targets; check `engine.caps.taa`). `taaBlend` sets the current frame's weight; see [Temporal antialiasing](#temporal-antialiasing) below |
| `dynamicResolution`, `targetGpuMs` | `false`, `14` | Adaptive internal resolution targeting `targetGpuMs` |
| `renderScale`, `sharpen` | `1`, `0.5` | Fixed internal resolution scale (when `dynamicResolution` is off) and CAS upscaling sharpness (`0–1`) |
| `directOutput` | `false` | `true` draws straight into the canvas when nothing needs the HDR scene color (see below); `false` always uses the HDR target and output pass |

The output pass samples the scene (with CAS sharpening when upscaled), composites depth of field and bloom, then applies vignette, exposure (`scene.exposure × auto`), tone mapping, sRGB conversion, the 3D LUT, grain and dither.

```text
  Forward Pass (HDR)
        │
        ▼  [optional: depth screen hook / createWaterScreen]
        ▼  [optional: TAA resolve]
        ▼  [optional: Depth of Field & Bloom]
        ▼  Output Pass:
           CAS Upscale ─► Vignette ─► Exposure ─► Tone Map ─► sRGB ─► 3D LUT ─► Grain/Dither
        │
        ▼  [optional: display screen hook]
     Canvas
```

On WebGPU and WebGL 2, a [screen hook](../reference/api/shaders-and-hooks.md#screen-hooks) can move the input samples, grade the HDR mix and adjust the display color after the LUT. It runs once per canvas view inside the output draw. Views rendered to textures skip this pass.

### Temporal antialiasing

With `engine.post.taa = true` (when `engine.caps.taa` is `true`), the projection jitters by a sub-pixel offset each frame and a resolve pass blends the current frame with reprojected history before depth of field and bloom. Reprojection uses camera motion and each moving instance's previous transform, per-axis scale, and skinning pose (morph targets use current-frame weights and take the current sample where weights changed).

- **On-demand loading & cuts.** TAA code loads the first time it is enabled. Turning it on after a scene loads compiles moving-instance motion programs between frames. Call `engine.cut()` on camera teleports to reset history (resizes, render-scale changes, and scene/camera switches also reset history).
- **Per-view TAA.** Prepared views (`engine.prepareViews`) draw unjittered by default; set `temporalScale` on a `CameraView` for independent per-view TAA or texture-target upscaling ([Camera views, portals, and temporal rendering](views-portals-and-temporal.md)).
- **Known limits.** Custom vertex hooks fall back to the current sample (on WebGPU, a moving static vertex hook can still trail). Moving alpha-masked cut-outs reproject with camera motion only and can trail. Uncovering thin high-contrast geometry (such as railings) can leave a faint one-frame trace (up to 13/255). Inspect `engine.stats.taa` for jitter and history age.

### Drawing straight into the canvas (WebGPU)

Direct output is off by default. Set `engine.post.directOutput = true` to use it. It can save GPU time on simple opaque scenes, but can be significantly slower on alpha-tested foliage on tile-based GPUs, so measure it on your own content first.

When a frame needs nothing from the HDR scene color, its solids apply exposure, the tone mapper, sRGB and the dither in their own fragments and draw straight into the canvas (multisampled, resolved into the swap-chain texture). The frame then has no HDR target and no output pass. Away from edges the picture matches an HDR path with an `rgba16float` target to 1 step. Against the compact `rg11b10ufloat` target, used where the GPU can render to it, the two differ by up to 3 steps: that target rounds the radiance to 6- and 5-bit mantissas before tone mapping, so here the direct path is the more accurate one. Antialiased edges differ more, because the direct path tone-maps each sample before the resolve averages them, as engines that tone-map in the material do. `stats.direct` shows which path the last frame took.

The engine switches to the HDR path for any frame where one of these is on, and switches back when it is off, compiling nothing per frame. The pipelines for both paths compile when the scene loads. Each path makes its color targets on its first frame (and on resize) and keeps them, and the two share one depth target once the HDR path's exists at the canvas's size. At 1920×1080 with 4× MSAA that is about 66 MB for a game that only draws straight in, 75 MB for one that only uses the HDR path, and 108 MB once it has used both.

- Settings: `bloom`, `depthOfField`, `autoExposure`, `vignette`, `grain`, a color LUT at `lutStrength > 0`, `dynamicResolution`, a `renderScale` below 1, the debug ramp, or `directOutput = false`. The `low` tier, which renders below full size, never draws straight in.
- Scene: a screen hook, particles, `SceneOptions.lines`, `SceneOptions.editable`, display-space fog (`fog.space: 'srgb'`), any blended, additive, glass, impostor or display-color material, a rung-2 material shader definition, or a light hook that declares one of the direct path's function names.
- Frame: camera views and view targets (`frameViews`), the glass split, or a transparent canvas (`EngineOptions.transparent`).

WebGL 2 always draws through the HDR target and output pass.

## Color grading LUTs

Because the LUT applies after sRGB conversion, you grade it just like a normal image:

- `generateLut(size, fn)` builds a LUT in code from a callback operating on `[0, 1]` RGB.
- `neutralStrip(size = 32)` returns a neutral RGBA8 strip you can save as PNG, grade in an image editor, and load back with `lutFromImage(bitmap)` or `lutFromStrip(pixels, width, height)` (horizontal or vertical strips).
- `engine.setColorLut(null)` or `neutralLut(size = 32)` resets to identity.

> [!WARNING]
> Call `engine.setColorLut()` at load time or on scene changes, not every frame. Each call uploads a new 3D texture to the GPU.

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
| `environmentSize` (texels) | 64 | 128 | 256 | 256 |
| `anisotropy` | 1 | 4 | 8 | 16 |
| `maxDpr` | 1 | 1.5 | 2 | 2 |
| `opaqueColor` (refraction read) | `'exact'` | `'exact'` | `'exact'` | `'exact'` |

Try tiers in the viewer with `?scene=post&tier=low` or `?scene=dynres`.
