# Post-processing API

`engine.post` holds the settings of the output pass and its effects. The color LUT helpers build the grade that `engine.setColorLut` uploads. All of them import from `zorzajs`.

```ts
import { lutFromImage } from 'zorzajs';

engine.post.toneMapper = 'aces';
engine.post.bloom = 0.04;

const bitmap = await createImageBitmap(await (await fetch('grade.png')).blob());
engine.setColorLut(lutFromImage(bitmap));
engine.post.lutStrength = 0.8;
```

## `engine.post` fields

`engine.post` is a `PostSettings` record. Write a field at any time; the next frame reads it, and the write allocates nothing. A tier without an effect ignores it ([Quality tiers](../../guides/post-processing-and-quality.md#quality-tiers)). On WebGL 2 without float color targets (`EXT_color_buffer_float`), `bloom`, `autoExposure`, `depthOfField` and `taa` have no effect, and the engine reports each such setting once.

### Tone and grade

<!-- members: zorzajs PostSettings; defaults: src/render/post-settings.ts createPostSettings -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `toneMapper` | `ToneMapper` | `'neutral'` | `'neutral'` (Khronos PBR Neutral), `'aces'` (ACES 1.0 SDR fit), `'agx'` (AgX base) or `'none'` |
| `bloom` | `number` | `0` | Mix of the blurred scene into the image: `mix(scene, blur, bloom)`, clamped to 0 to 1. `0` skips the bloom passes. 0.02 to 0.06 looks like lens glare |
| `bloomRadius` | `number` | `0.7` | Spread, 0 to 1: the share each wider blur level adds. Higher values give a wider halo |
| `lutStrength` | `number` | `1` | Blend of the LUT from `engine.setColorLut`, clamped to 0 to 1. `0` skips the LUT |
| `vignette` | `number` | `0` | Darkening at the image corners, clamped to 0 to 1 |
| `grain` | `number` | `0` | Monochrome film grain in the midtones, in display units. Negative acts as `0`. 0.03 to 0.08 is visible |
| `grainSeed` | `number` | `-1` | `-1` changes the grain pattern every frame. A value of 0 or more fixes the pattern |
| `dither` | `number` | `1` | Triangular dither amplitude in 8-bit steps; hides banding in dark gradients. `0` turns it off |

### Exposure

<!-- members: zorzajs PostSettings; defaults: src/render/post-settings.ts createPostSettings -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `autoExposure` | `boolean` | `false` | Meters the scene's log luminance on the GPU and multiplies `scene.exposure` by the result, with no CPU readback |
| `exposureCompensation` | `number` | `0` | Bias of the metered exposure, in stops. `1` doubles the brightness |
| `autoExposureMin` | `number` | `-4` | Lowest multiplier, in stops relative to `scene.exposure` |
| `autoExposureMax` | `number` | `4` | Highest multiplier, in stops relative to `scene.exposure` |
| `adaptBrighter` | `number` | `3` | Adaptation rate toward a brighter scene, per second. Negative acts as `0` |
| `adaptDarker` | `number` | `1` | Adaptation rate toward a darker scene, per second. Negative acts as `0` |

When `autoExposureMin` is above `autoExposureMax`, the engine swaps them.

### Depth of field

<!-- members: zorzajs PostSettings; defaults: src/render/post-settings.ts createPostSettings -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `depthOfField` | `boolean` | `false` | Thin-lens blur. Runs on the `high` and `ultra` tiers only, and never under an orthographic camera |
| `focusDistance` | `number` | `5` | Distance in focus, metres. Values below 0.001 act as 0.001 |
| `aperture` | `number` | `0.05` | Entrance pupil diameter, metres. Larger values, and a narrower field of view, blur more. Negative acts as `0` |
| `maxBlur` | `number` | `0.02` | Largest blur radius as a fraction of the image height, capped at 32 half-resolution pixels |

The blur of a point at distance `d` is `aperture / focusDistance × focal length in pixels × |1 − focusDistance / d|`, up to `maxBlur`.

### Resolution and antialiasing

<!-- members: zorzajs PostSettings; defaults: src/render/post-settings.ts createPostSettings -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `dynamicResolution` | `boolean` | `false` | Scales the 3D resolution between the tier's `minRenderScale` and `maxRenderScale` to hold `targetGpuMs` |
| `targetGpuMs` | `number` | `14` | GPU frame time that dynamic resolution aims to stay under, milliseconds. `0` or less acts as `14` |
| `renderScale` | `number` | `1` | 3D resolution as a fraction of the canvas when `dynamicResolution` is off. Clamped to 0.25 and the tier's `maxRenderScale`; `0` or less acts as `1` |
| `sharpen` | `number` | `0.5` | Contrast-adaptive sharpening when the scene is upscaled, clamped to 0 to 1. `0` gives plain bilinear upscaling |
| `taa` | `boolean` | `false` | Temporal antialiasing. It draws only where `engine.caps.taa` is `true`. Its code loads the first time it is on |
| `taaBlend` | `number` | `0.1` | Weight of the current frame in the temporal blend, above 0 and at most 1. Higher follows motion faster. Outside that range acts as `0.1` |
| `directOutput` | `boolean` | `false` | On WebGPU, draws a frame straight into the canvas when nothing in it needs the HDR scene color. See [Drawing straight into the canvas](../../guides/post-processing-and-quality.md#drawing-straight-into-the-canvas-webgpu) |

For a WebGPU view that draws to a texture with its own temporal resolve, the base weight becomes `9w / (4 + 5w)` for a `taaBlend` of `w`. It maps 0.1 to 0.2 and keeps 1 at 1.

### Test aids

<!-- members: zorzajs PostSettings; defaults: src/render/post-settings.ts createPostSettings -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `debugRamp` | `boolean` | `false` | Replaces the scene with HDR ramps, to check tone mapping and banding |
| `passRepeat` | `number` | `1` | Encodes the bloom, auto-exposure, depth-of-field and depth-resolve passes this many times per frame, 1 to 64, for benchmarks |

`passRepeat` leaves the image unchanged, except that auto exposure adapts once per repetition.

## Settings and LUT helpers

| Export | Signature |
| --- | --- |
| `createPostSettings` | `() => PostSettings` |
| `generateLut` | `(size: number, transform: (rgb: Float64Array) => void) => ColorLut` |
| `neutralLut` | `(size = 32) => ColorLut` |
| `neutralStrip` | `(size = 32) => { width: number; height: number; pixels: Uint8Array }` |
| `lutFromStrip` | `(pixels: Uint8Array \| Uint8ClampedArray, width: number, height: number) => ColorLut` |
| `lutFromImage` | `(image: ImageBitmap) => ColorLut` |
| `sceneColorForDisplay` | `(out: Float64Array, srgb: ArrayLike<number>, toneMapper: ToneMapper = 'neutral', exposure = 1) => Float64Array` |
| `engine.setColorLut` | `(lut: ColorLut \| null) => void` |

### `createPostSettings`

Returns a `PostSettings` record with every default in the tables above.

### `generateLut`

Builds a LUT by calling `transform` once per texel. `rgb` holds the display-encoded color, each channel 0 to 1; change it in place. The engine clamps the result to 0 to 1. `size` is the texel count per axis, an integer from 2 to 64; any other value throws `EngineError` `LUT size must be an integer in 2–64`. Call it at load time.

### `neutralLut`

Returns the identity LUT of `size` texels per axis: a LUT that changes no color.

### `neutralStrip`

Returns the identity LUT as a horizontal RGBA8 strip, `size²` pixels wide and `size` pixels high. Save it as a PNG, grade it in an image editor, and read it back with `lutFromImage`.

### `lutFromStrip`

Reads RGBA8 strip pixels, top row first. A horizontal strip is `size²` × `size` pixels and a vertical strip is `size` × `size²`. It throws `EngineError` when:

- `pixels` is shorter than `width × height × 4` bytes;
- the strip has neither shape;
- the size is outside 2 to 64.

### `lutFromImage`

Reads a decoded strip image through an `OffscreenCanvas` and returns its LUT, with the same rules as `lutFromStrip`. It runs in a browser only. Call it at load time.

### `sceneColorForDisplay`

Writes into `out` the linear scene color that the output pass shows as `srgb`, under `toneMapper` and `exposure`, and returns `out`. `srgb` holds three display values, 0 to 1 (8-bit value / 255). `exposure` is `scene.exposure` times the auto-exposure multiplier.

Use it for a color you know by its look on screen, such as a clear color or a fog color taken from three.js `WebGLRenderer`. The result is exact, to the dither, for a pixel of that color alone with bloom, the LUT, vignette and grain off.

A color the tone mapper cannot reach, such as a channel of 255, gives the nearest one it reaches. It allocates nothing; with `'agx'` it runs a bisection, so call it at load time.

It inverts the engine's tone mappers only. A [film curve](tone.md) of your own is unknown to it: invert your curve yourself for colors drawn under one.

```ts
import { sceneColorForDisplay } from 'zorzajs';

sceneColorForDisplay(scene.clearColor, [0xa0 / 255, 0xb8 / 255, 0xd0 / 255], engine.post.toneMapper, scene.exposure);
```

### `engine.setColorLut`

Uploads `lut` as the grade, and `null` sets the identity. A LUT whose `size` is not an integer from 2 to 64, or whose `data` is not `size³ × 4` bytes, throws `EngineError`. Each call uploads a 3D texture, so call it at load time or on a scene change, not every frame.
