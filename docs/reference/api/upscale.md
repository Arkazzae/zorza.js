# Upscaling API

`zorzajs/upscale` draws the scene below the canvas's size and rebuilds it at full size from several frames. See the [guide](../../guides/post-processing-and-quality.md#temporal-upscaling-webgpu). Nothing of it is part of `zorzajs`. From 0.9.0.

```ts
import { createEngine } from 'zorzajs';
import { createUpscaler } from 'zorzajs/upscale';

const engine = await createEngine(canvas, { msaa: 1 });
const scene = await engine.createScene(content);
const upscaler = await createUpscaler(scene);
engine.post.renderScale = 2 / 3;
```

## `createUpscaler`

`createUpscaler(scene) => Promise<Upscaler>` loads the upscaler and draws with it from the next frames. It serves the engine that the scene belongs to, and it goes with the scene. It throws for a destroyed scene, or while the engine has an upscaler. Call it while loading.

## `Upscaler`

<!-- members: zorzajs/upscale Upscaler -->
| Member | Meaning |
| --- | --- |
| `enabled` | `true` at the start. Set `false` to draw as without the upscaler, at no upscaling cost |
| `active` | `true` in frames the upscaler draws: the picture of `Engine.frame`, or any view of a list's |
| `reason` | Why it does not draw, or `''` |
| `mipBias` | The texture level bias of the materials: `log2(renderScale) - 1` below scale 1, else 0 |
| `view(list, index)` | `{ active, reason }` of one view of a prepared list: one live object per view |
| `remove()` | Releases it. The next `createUpscaler` makes it again |

| `reason` | Cause |
| --- | --- |
| `'webgl2'` | The engine runs on WebGL 2 |
| `'multisampled'` | The main pass has 4 samples: create the engine with `msaa: 1` |
| `'dynamic-resolution'` | `PostSettings.dynamicResolution` is on |
| `'loading'` | Its textures are being made, for a few frames |
| `'off'` | A camera view with `upscale: false` |
| `'temporal-view'` | A camera view with a `temporalScale` of its own |
| `'texture-view'` | A view into a texture |
| `'small'` | A canvas view with a side under 64 pixels |

In those cases the frame is the one you get without the upscaler: temporal antialiasing where `post.taa` is on, else the spatial upscale.

## Camera views

`Engine.frameViews` upscales every canvas view that has no `temporalScale` of its own, at `PostSettings.renderScale` of the view's rectangle, each with a history of its own. `list.cut(i)`, `list.setMask(i, mask)` and a resize of one view leave the other views' histories as they are. Set `upscale: false` on a view that needs its exact pixels, such as a map or a HUD.

A view's history is made at its first frame, a few frames before it draws with it, and released with the list. After `frameViews`, `active` and `reason` say what that list's canvas views did; `view(list, i)` says it for one.

Views into textures are not upscaled here: their histories are those of the per-view temporal antialiasing (`temporalScale`). Stereo pairs and cube captures are drawn as without the upscaler.

## Render scale

The render scale is `PostSettings.renderScale`. Pipelines of a material first compiled after `createUpscaler` sample without the bias. With [`zorzajs/occlusion`](occlusion.md), create the upscaler first: the draws the culling made before it keep sampling without the bias.
