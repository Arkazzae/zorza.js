# Screen effects

`zorzajs/screen-effects` adds antialiasing and motion blur to a scene as [screen passes](shaders-and-hooks.md#screen-pass-lists). From 0.9.0, on WebGPU and WebGL 2. The engine never imports it, and each backend's shader text loads with the first scene that draws an effect.

```ts
import { antialias } from 'zorzajs/screen-effects';

const scene = await engine.createScene(content, { screen: [...antialias()] });
scene.screen!.pass('fxaa').params.subpixel = 0.5;
```

Both factories return `ScreenPassDesc[]`, so they join your own passes in one list. They run in canvas views, each view by itself.

## `antialias`

`antialias(options?: AntialiasOptions): ScreenPassDesc[]` smooths the edges of the finished picture, after the output pass. It suits a view without temporal antialiasing or multisampling.

<!-- members: zorzajs/screen-effects AntialiasOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `method` | `'fxaa' \| 'smaa'` | `'fxaa'` | `'fxaa'` is one pass. `'smaa'` is three passes with two targets of the view's size, and came closer to a supersampled reference in our check |
| `threshold` | `number` | `0.125` | Least luma step treated as an edge, 0 to 1. SMAA takes `0.01` to 1 and uses `0.1` when you give none |
| `thresholdMin` | `number` | `0.03125` | FXAA only. Display-luma step below which dark areas are left alone, 0 to 1 |
| `subpixel` | `number` | `0.75` | FXAA only. How much single pixels and thin lines are softened, 0 to 1 |

The live parameters are `subpixel`, `threshold` and `thresholdMin` on pass `'fxaa'`, and `threshold` on pass `'smaaEdges'`. A value out of range in the options throws. A live value is not checked.

A flat area keeps its exact color, and a transparent canvas keeps its alpha. Edges against the transparent part of a canvas are therefore not smoothed.

> [!NOTE]
> With 4x MSAA or temporal antialiasing on, the passes still run on top. On our test picture that moved it further from a supersampled reference, so use one method.

FXAA follows T. Lottes's 2009 white paper. Its search for the ends of an edge and its sub-pixel term follow his later FXAA 3.11 (2011). The search takes 4 steps of one pixel, then steps 1.5 times longer each, up to 35 pixels each way.

SMAA runs its 1x mode without the diagonal and corner patterns.

## `motionBlur`

`motionBlur(options?: MotionBlurOptions): ScreenPassDesc[]` blurs moving objects and camera motion along the per-pixel velocity of temporal antialiasing, before depth of field and bloom.

```ts
import { motionBlur } from 'zorzajs/screen-effects';

engine.post.taa = true; // before createScene
const scene = await engine.createScene(content, { screen: [...motionBlur({ shutter: 0.5 })] });
scene.screen!.pass('motionBlur').params.shutter = 1;
```

Without `engine.post.taa`, `createScene` throws an error that names the pass. Camera views with a `temporalScale` need it too.

Lengths are in rendered pixels, so a lower render scale keeps the blur's size on screen. A texture view below `temporalScale: 1` is blurred at its full size.

<!-- members: zorzajs/screen-effects MotionBlurOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `shutter` | `number` | `0.5` | Share of a frame's time the shutter is open, 0 to 4. The blur is this share of a pixel's motion, half each way |
| `maxRadius` | `number` | `32` | Largest radius each way in pixels of the picture it blurs, a whole number from 4 to 64, fixed for the scene |
| `radius` | `number` | `maxRadius` | Live limit, 0 to `maxRadius` |
| `depthRange` | `number` | `0.1` | Depth difference in metres over which two pixels count as one surface, 0.001 to 1000 |
| `textureViews` | `boolean` | `false` | Whether camera views into textures with a `temporalScale` are blurred too |
| `compat` | `'refuse' \| 'skip'` | `'refuse'` | What happens without temporal antialiasing: `createScene` throws, or leaves the passes out |

The live parameters `shutter`, `radius` and `depthRange` are on pass `'motionBlur'`.

A frame is not blurred when it has no valid motion: the first frame, a resize, a camera or scene switch, `engine.cut()`, or `engine.post.taa` set to `false` later. Draws with no previous position (changed morph weights, most custom vertex hooks, material shaders) get no object blur of their own. Camera views without a `temporalScale` are not blurred. On such a frame `motionBlurTiles` and `motionBlurNeighbours` are cleared, so a pass of your own that reads them sees no motion.

## `ScreenEffect`

The `effect` of a pass these factories make: whether it reads motion, and how it loads its shader text. It is not meant to be written by hand.
