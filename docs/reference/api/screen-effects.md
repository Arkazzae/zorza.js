# Screen effects

`zorzajs/screen-effects` adds antialiasing, motion blur, ambient occlusion and screen-space reflections to a scene as [screen passes](shaders-and-hooks.md#screen-pass-lists). From 0.9.0, on WebGPU and WebGL 2. The engine never imports it, and each backend's shader text loads with the first scene that draws an effect.

```ts
import { antialias } from 'zorzajs/screen-effects';

const scene = await engine.createScene(content, { screen: [...antialias()] });
scene.screen!.pass('fxaa').params.subpixel = 0.5;
```

Every factory returns `ScreenPassDesc[]`, so they join your own passes in one list. They run in canvas views, each view by itself.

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

## `ambientOcclusion` and `screenReflections`

`ambientOcclusion(options?: AmbientOcclusionOptions): ScreenPassDesc[]` darkens corners and contacts. `screenReflections(options?: ScreenReflectionsOptions): ScreenPassDesc[]` reflects what is on screen. Both are WebGPU only.

```ts
import { ambientOcclusion, screenReflections } from 'zorzajs/screen-effects';

const scene = await engine.createScene(content, {
  screen: [...ambientOcclusion({ radius: 0.5 }), ...screenReflections()],
});
scene.screen!.pass('screenReflections').params.maxRoughness = 0.2;
```

Unlike the other two, they are not passes over the finished picture. The opaque and masked surfaces write their normal and ambient light into extra targets, and the effects change the scene colour before anything else is drawn.

Occlusion takes away ambient light only, never direct light or emission. A reflection takes the place of the environment's specular light where its ray finds a surface; where it finds none, the environment's stays.

A surface hook says how much the effect may take with `SurfaceHookIn.screenReflection`. A floor with its own planar mirror writes `o.reflection = mirror; o.screenReflection = 0.0;`, so that rays which end at a thin thing or at the screen's edge do not patch the mirror's picture ([hook fields](shaders-and-hooks.md#ambient-and-reflected-light-from-a-surface-hook)).

- Volumes, blended surfaces, glass, particles and water come afterwards and receive neither effect.
- A clear coat's own reflection stays the environment's. Sheen and iridescence are treated as part of the base reflection, approximately.
- A reflection shows only what is on screen. It fades near the screen's edge.
- Rays are traced for one sample of a pixel, or of a block of pixels. A sample takes only rays that started on its own surface, so an edge takes nothing from what lies behind it.
- A ray that passes less than `thickness` behind a surface counts as meeting it. Where a wire or a rail leaves a dark shape in a reflection, lower the value.
- Small bright lamps show as single dots in a bumpy floor of middle roughness. A `maxRoughness` at or below the floor's roughness leaves such a floor to the environment, and every surface as rough.
- A scene takes one of each. `createScene` refuses them with fog of `space: 'srgb'`, with `opaqueColor: 'previous'`, and on WebGL 2.
- Decals made after the scene loaded (`zorzajs/decals`) and probe boxes work with them: a decaled surface is occluded and reflects as its new values say.
- Occlusion culling (`zorzajs/occlusion`) works with them: it draws the static instances it keeps before the rest, into the same targets.
- With `compat: 'skip'` an effect that cannot be drawn is left out instead.

<!-- members: zorzajs/screen-effects AmbientOcclusionOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `radius` | `number` | `0.5` | Reach in metres, 0.01 to 100. Live: `params.radius` |
| `intensity` | `number` | `1` | Strength, 0 to 8. 1 is the integral as it is. Live: `params.intensity` |
| `resolution` | `1 \| 0.5` | `1` | Share of the rendered size the occlusion is computed at. 0.5 is scaled back up along depth |
| `slices` | `number` | `2` | Directions through each pixel, 1 to 8 |
| `steps` | `number` | `6` | Depth samples along each side of a direction, 1 to 32 |
| `textureViews` | `boolean` | `false` | Whether camera views into textures get it too |
| `compat` | `'refuse' \| 'skip'` | `'refuse'` | What happens where it cannot be drawn |

<!-- members: zorzajs/screen-effects ScreenReflectionsOptions -->
| Field | Type | Default | Range and effect |
| --- | --- | --- | --- |
| `maxDistance` | `number` | `20` | Longest ray in metres, 0.1 to 10000. Live |
| `thickness` | `number` | `0.3` | How thick a surface a ray meets is taken to be, in metres, 0.001 to 100. Live |
| `maxRoughness` | `number` | `0.4` | Roughness at which a surface stops reflecting the screen, 0.01 to 1. It fades from half of it. Live |
| `resolution` | `1 \| 0.5` | `0.5` | Share of the rendered size the rays are traced at |
| `steps` | `number` | `64` | Most steps of a ray, 4 to 512, one pixel each at most |
| `textureViews` | `boolean` | `false` | Whether camera views into textures get it too |
| `compat` | `'refuse' \| 'skip'` | `'refuse'` | What happens where it cannot be drawn |

The targets are listed in `engine.stats.targetBytes`. They have one sample per sample of the scene, so multisampling multiplies their size.

The occlusion follows the horizon integral of J. Jimenez and others, "Practical Real-Time Strategies for Accurate Indirect Occlusion" (2016). The rays step in screen space after M. McGuire and M. Mara, "Efficient GPU Screen-Space Ray Tracing" (2014).

## `ScreenEffect`

The `effect` of a pass these factories make: whether it reads motion, and how it loads its shader text. It is not meant to be written by hand.
