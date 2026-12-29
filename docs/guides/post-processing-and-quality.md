# Post-processing and quality tiers

Post-processing settings are fields of `engine.post`. A change applies on the next frame and allocates nothing. An effect at its off value, such as `bloom = 0` or `vignette = 0`, is skipped.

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

Every field, with its default and range, is in the [Post-processing API](../reference/api/post-processing.md#enginepost-fields).

## Change the look

| To get | Set | What you see |
| --- | --- | --- |
| A different tone curve | `post.toneMapper = 'agx'` | Scene light maps to screen color through `'neutral'` (default), `'aces'`, `'agx'` or `'none'` |
| Glow around bright lights | `post.bloom = 0.04` | A soft halo around highlights. `bloomRadius` (default 0.7) widens it |
| Dark corners | `post.vignette = 0.3` | The corners darken; `1` is the strongest |
| Film grain | `post.grain = 0.05` | Grain in the midtones; 0.03 to 0.08 is visible. Set `grainSeed = 0` for a still pattern |
| No banding in dark gradients | `post.dither = 1` (default) | The dither hides banding in dark gradients; `0` turns it off |

## Fix an image that is too dark or too bright

`scene.exposure` multiplies the scene's light before tone mapping. Raise it to brighten every frame:

```ts
scene.exposure = 1.5;

// Or let the engine meter each frame:
engine.post.autoExposure = true;
engine.post.exposureCompensation = 0.5; // half a stop brighter than the metered value
```

With `autoExposure` on, the image adapts over time: toward brighter at `adaptBrighter` (3 per second) and toward darker at `adaptDarker` (1 per second). `autoExposureMin` and `autoExposureMax` (−4 and 4 stops) bound how far it moves from `scene.exposure`.

Two options of [`zorzajs/tone`](../reference/api/tone.md) change how auto exposure corrects. `strength` below 1 keeps some of the difference between a dark room and a bright one. `centerWeight` meters the middle of the picture more than the edges.

```ts
import { createExposureMeter, createFilmCurve } from 'zorzajs/tone';

await createExposureMeter(scene, { strength: 0.3, centerWeight: 0.5 });
```

The same entry draws through a tone curve of your own: see [`createFilmCurve`](../reference/api/tone.md#createfilmcurvescene-options).

## Focus on an object

Depth of field draws on the `high` and `ultra` tiers. Set the focus distance each frame from the camera to the point you want sharp:

```ts
engine.post.depthOfField = true;
engine.post.aperture = 0.08; // metres; wider blurs more

// Per frame, with `target` the point to keep sharp:
const p = camera.position;
engine.post.focusDistance = Math.hypot(target[0] - p[0], target[1] - p[1], target[2] - p[2]);
```

Objects nearer or farther than `focusDistance` blur. `maxBlur` (default 0.02 of the image height) caps the blur. An orthographic camera draws no depth of field.

## Effects in the first picture (WebGPU)

Bloom, auto exposure and depth of field have shader pipelines of their own. If the first picture must show an effect, turn it on before `engine.createScene`.

- **On before `createScene`.** The scene waits for the effect's pipelines, so its first frame draws with the effect.
- **On later.** The effect shows after a few frames. Its pipelines compile from the first frame on, in the background, and until they are ready the frames draw without it. Nothing stalls and nothing compiles inside a frame.

WebGL 2 compiles its programs when a frame first needs them.

## Change the image after tone mapping

The color LUT applies after tone mapping and sRGB conversion, so you grade it as an ordinary image (see [Color grading LUTs](#color-grading-luts)).

A [screen hook](../reference/api/shaders-and-hooks.md#screen-hooks) can move the input samples, grade the HDR mix before tone mapping, and change the display color after the LUT. It works on WebGPU and WebGL 2, and runs once per canvas view inside the output draw. Views rendered to textures skip it. The full order of the passes is in [Rendering pipeline internals](../architecture/rendering-pipeline.md#post-processing-and-dynamic-resolution).

From 0.9.0 `SceneOptions.screen` also takes a list of passes that read each other, keep the last frame or run after tone mapping. See [screen pass lists](../reference/api/shaders-and-hooks.md#screen-pass-lists).

## Temporal antialiasing

```ts
if (engine.caps.taa) engine.post.taa = true;

// When the camera jumps to another place:
engine.cut();
```

TAA smooths edges by blending each frame with the previous ones. It draws on WebGPU, and on WebGL 2 with float color targets; `engine.caps.taa` says which. `taaBlend` (default 0.1) is the weight of the current frame: higher follows motion faster.

Call `engine.cut()` after a camera teleport, or the old view smears into the next one. With a view list, call `list.cut(i)` for the view that jumped. Resizes, render-scale changes and scene or camera switches reset the history on their own. TAA's code loads the first time you turn it on.

With a view list (`engine.prepareViews`), `engine.post.taa` does not apply: each view's `temporalScale` turns its TAA on ([Per-view temporal antialiasing](views-portals-and-temporal.md#per-view-temporal-antialiasing-and-upscaling)).

> [!NOTE]
> Moving alpha-masked cut-outs, and meshes with custom vertex hooks, can leave a trail. Uncovered thin high-contrast edges, such as railings, can show a faint trace for one frame. `engine.stats.taa` shows the jitter and the history age.

How TAA reprojects each kind of mesh is in [Rendering pipeline internals](../architecture/rendering-pipeline.md#temporal-antialiasing).

## Smooth edges without TAA, and motion blur

```ts
import { antialias, motionBlur } from 'zorzajs/screen-effects';

await engine.createScene(content, { screen: [...antialias({ method: 'smaa' })] }); // without TAA

engine.post.taa = true;
await engine.createScene(content, { screen: [...motionBlur({ shutter: 0.5 })] }); // needs TAA
```

`antialias` smooths the finished picture with FXAA or SMAA. `motionBlur` smears what moves along TAA's velocity. See [screen effects](../reference/api/screen-effects.md).

## Ambient occlusion and reflections (WebGPU)

From 0.9.0, `ambientOcclusion` darkens corners and contacts, and `screenReflections` mirrors what is on screen in smooth surfaces.

```ts
import { ambientOcclusion, screenReflections } from 'zorzajs/screen-effects';

await engine.createScene(content, { screen: [...ambientOcclusion(), ...screenReflections()] });
```

Occlusion changes only ambient light, so a scene lit mostly by direct light shows little of it. Reflections need an environment or probe to fall back to where a ray leaves the screen. See [screen effects](../reference/api/screen-effects.md).

## Temporal upscaling (WebGPU)

From 0.9.0, temporal upscaling draws the scene below the canvas's size and rebuilds the detail from earlier frames. Create the engine without multisampling, then give the scene an upscaler.

```ts
import { createUpscaler } from 'zorzajs/upscale';

const engine = await createEngine(canvas, { msaa: 1 });
const scene = await engine.createScene(content);
const upscaler = await createUpscaler(scene);
engine.post.renderScale = 2 / 3;
```

`renderScale` is the fraction of the canvas per axis, for example 0.5, 2/3, 0.75 or 1. At scale 1 the upscaler only antialiases. `sharpen` sharpens the result below scale 1.

Passes of `screen` after the temporal resolve run at the canvas's size. `motionBlur` needs `engine.post.taa = true` before the scene loads, also under upscaling.

Canvas views of `engine.frameViews` are upscaled too, each with a history of its own; see [Camera views](../reference/api/upscale.md#camera-views).

Lines and points keep their width in drawn pixels, so they look wider at a lower scale, as with `renderScale` alone. Thin geometry, under about a drawn pixel wide, keeps less contrast than in the full-size picture.

Upscaling pays where shading a pixel is expensive: heavy lighting and many lamps. It has a cost of its own, about 0.3 ms more than TAA at 3840×2160 on an RTX 4070 SUPER, and takes more target memory. A scene that is cheap to shade at full size draws no faster, and can draw slower. Measure your own.

Read `upscaler.reason` to learn why it does not draw, for example on WebGL 2. See the [Upscaling API](../reference/api/upscale.md).

## Drawing straight into the canvas (WebGPU)

```ts
engine.post.directOutput = true; // WebGPU only; default false
```

A scene created with `directOutput` on can draw its first frame that way. Turned on later, it takes effect after a few frames, while the engine prepares in the background.

With `directOutput` on, a frame that needs nothing from the HDR scene color draws straight into the canvas. That frame skips the HDR target and the output pass. `engine.stats.direct` shows which way the last frame went.

To see whether it helps your game, compare `engine.stats.gpuMsMean` with it on and off. That figure needs `stats.timestampQuery`. Alpha-tested foliage on tile-based GPUs is the case to check first.

Away from edges the image matches the HDR path to within 3 steps of 255 ([direct-check](../development/gpu-testing.md)). Antialiased edges differ more, because each sample is tone-mapped before the resolve averages them.

A frame goes the HDR way when any of the following is on:

- Settings: `bloom`, `depthOfField`, `autoExposure`, `taa`, `vignette`, `grain`, a color LUT at `lutStrength > 0`, `dynamicResolution`, a `renderScale` below 1, the debug ramp, or `directOutput = false`. The `low` tier, which renders below full size, never draws straight in.
- Scene: a screen hook, particles, `SceneOptions.lines` or `SceneOptions.editable`. Also display-space fog (`fog.space: 'srgb'`), and any blended, additive, glass, impostor or display-color material.
- Scene shaders: a rung-2 material shader definition, or a light hook that declares one of the direct path's function names.
- Frame: camera views and view targets (`frameViews`), the glass split, or a transparent canvas (`EngineOptions.transparent`).

The engine switches back when the setting is off, and compiles nothing per frame. WebGL 2 always draws through the HDR target and output pass. Precision and memory of both paths are in [Rendering pipeline internals](../architecture/rendering-pipeline.md#drawing-straight-into-the-canvas).

## Color grading LUTs

To build a grade in code, change the display color in place, each channel 0 to 1:

```ts
engine.setColorLut(generateLut(32, (rgb) => { rgb[1] *= 0.95; }));
```

To grade in an image editor:

1. Save `neutralStrip(32)` as a PNG.
2. Grade the PNG in the editor.
3. Load it with `lutFromImage(bitmap)`, or pass its pixels to `lutFromStrip(pixels, width, height)`. Horizontal and vertical strips both work.

`engine.setColorLut(null)` or `neutralLut(32)` resets the grade to identity. `post.lutStrength` (0 to 1) blends the grade with the ungraded image.

> [!WARNING]
> Call `engine.setColorLut()` at load time or on scene changes, not every frame. Each call uploads a 3D texture to the GPU.

## Dynamic resolution

```ts
// Hold 12 ms of GPU time by lowering the 3D resolution when needed:
engine.post.dynamicResolution = true;
engine.post.targetGpuMs = 12;

// Or a fixed 75 % resolution:
engine.post.dynamicResolution = false;
engine.post.renderScale = 0.75;
```

Only the 3D scene changes resolution; HTML over the canvas stays sharp. The dynamic scale stays within the tier's `minRenderScale` and `maxRenderScale` (see [Quality tiers](#quality-tiers)). Changing the scale allocates nothing and rebuilds no pipeline. An [upscaler](#temporal-upscaling-webgpu) keeps its history across the change; temporal antialiasing without one starts it again.

`stats.renderScale`, `renderWidth` and `renderHeight` show the current values. `stats.renderScaleMin` is the lowest scale used so far, and `renderScaleChanges` counts the changes. How the controller steps is in [Rendering pipeline internals](../architecture/rendering-pipeline.md#post-processing-and-dynamic-resolution).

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

### Single settings of a tier

From 0.9.0, `knobs` changes single values of the tier. The merged record is `engine.knobs`. A weak machine can keep `low` and still get the shadow of the sun:

```ts
const engine = await createEngine(canvas, { tier: 'low', knobs: { shadowMapSize: 512, shadowCascades: 1 } });
```

`createEngine` refuses an unknown name, a value out of range, and settings that do not fit each other:

- `minRenderScale` above `maxRenderScale`.
- `shadowMapSize` 0 with `shadowCasters` or `shadowCascades` above 0.
- `depthOfField` with `dofSamples` 0.
- `knobs.msaa` together with the `msaa` option.
- `shadowMapSize` or `textureMaxSize` above the device's texture side.

| Knob | Accepted values |
| --- | --- |
| `msaa` | 1 or 4 |
| `shadowMapSize` | 0, or a power of two from 16 up |
| `shadowCasters`, `shadowCascades` | Whole numbers up to 32 and 4 |
| `bloomMips`, `bloomDivisor` | 0 to 8; 2 or 4 |
| `depthOfField`, `dofSamples` | Boolean; 0 to 64 |
| `minRenderScale`, `maxRenderScale` | 0.1 to 1 |
| `textureMaxSize`, `environmentSize` | Powers of two from 16; environments up to 256 |
| `anisotropy`, `maxDpr` | 1 to 16; a number above 0 |
| `opaqueColor` | `'exact'` or `'previous'` |

## Reference

- [Post-processing API](../reference/api/post-processing.md): every `engine.post` field and the LUT helpers.
- [Engine](../reference/api/engine.md): `createEngine`, `engine.caps`, `engine.knobs` and `engine.stats`.
