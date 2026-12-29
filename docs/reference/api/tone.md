# Tone: exposure meter and film curve

`zorzajs/tone` gives a game its own automatic exposure and its own tone curve. From 0.9.0. Both backends draw them, and a page that does not import the entry fetches none of their code. Each belongs to the scene it was made with and goes with it.

```ts
import { createExposureMeter, createFilmCurve } from 'zorzajs/tone';
```

## `createExposureMeter(scene, options?)`

Changes how [auto exposure](post-processing.md) meters and corrects. `engine.post.autoExposure` still turns the exposure on. The meter is the engine's: an engine has one at a time.

<!-- members: zorzajs/tone ExposureMeterOptions -->
| Option | Type | Default | Meaning |
| --- | --- | --- | --- |
| `strength` | number | 1 | The part of a change the exposure takes back, 0 to 1: the correction is (0.18 / metered) ^ strength |
| `centerWeight` | number | 0 | How much more the middle counts, 0 to 1. At 1 the edges and corners are not metered |

Exposure compensation and the limits `autoExposureMin` and `autoExposureMax` apply after the correction, in full. With `strength` 1 and `centerWeight` 0 the picture is that of the stock meter.

The returned `ExposureMeter` has live `strength` and `centerWeight` and `remove()`. It applies to the frames of its scene, from the first one after the call, and stays on the engine until `remove()` or the scene's destruction. A WebGL 2 context without float color targets has no auto exposure, so the meter does nothing there.

## `createFilmCurve(scene, options)`

Draws the scene's picture through your tone curve, in place of `engine.post.toneMapper`.

<!-- members: zorzajs/tone FilmCurveOptions -->
| Option | Type | Meaning |
| --- | --- | --- |
| `wgsl` | string | `fn film(color: vec3f) -> vec3f`, or `fn film(color: vec3f, p: FilmParams) -> vec3f` with `params`, and any helpers |
| `params` | object | Live numbers by name: `'f32'`, `'vec2f'`, `'vec3f'` or `'vec4f'`, 16 floats at most |
| `values` | object | Their values at the start; the others are 0 |

The source is in the [portable WGSL subset](shaders-and-hooks.md) of the shader hooks, so WebGL 2 runs it translated. `color` is linear light after bloom and exposure. The result is linear, is cut to 0 to 1, and is then encoded to sRGB. A screen hook's `display`, the color table, grain and dither follow.

The returned `FilmCurve` has:

- `enabled`: false draws with `engine.post.toneMapper` again;
- `set(name, value)`: changes a live number, without allocating;
- `remove()`: releases the curve.

This is the fitted ACES curve of Narkowicz (2015) with lifted blacks:

```ts
const film = await createFilmCurve(scene, {
  wgsl: `fn film(color: vec3f, p: FilmParams) -> vec3f {
    let x = color * 0.6;
    let curve = x * (2.51 * x + vec3f(0.03)) / (x * (2.43 * x + vec3f(0.59)) + vec3f(0.14));
    return vec3f(p.lift) + curve * (1.0 - p.lift);
  }`,
  params: { lift: 'f32' },
  values: { lift: 0.02 },
});
film.set('lift', 0.03);
```

### Scope and limits

- The curve compiles during the call. Make it at load time, with the scene.
- It draws `Engine.frame` and the camera views into the canvas of its scene. Views into textures hold linear light and are not tone-mapped.
- A scene has one film curve. A scene with display-space fog is refused: its forward pass tone-maps itself.
- A scene with a film curve never takes the direct output path (`engine.post.directOutput`).
- [`sceneColorForDisplay`](post-processing.md#scenecolorfordisplay) does not know the curve.
- Its names may not be those of the output shader or of the scene's screen hook.
