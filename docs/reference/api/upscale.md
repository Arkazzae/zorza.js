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

The upscaler needs `msaa: 1`, and [soft particles](particles.md) need MSAA. So beside the upscaler, particles meet walls with a hard edge. The engine gives no warning about it.

## `createUpscaler`

`createUpscaler(scene, options?) => Promise<Upscaler>` loads the upscaler and draws with it from the next frames. It serves the engine that the scene belongs to, and it goes with the scene. It throws for a destroyed scene, or while the engine has an upscaler. Call it while loading. The one option is `maxBytes`, the value of `Upscaler.maxBytes` at the start.

## `Upscaler`

<!-- members: zorzajs/upscale Upscaler -->
| Member | Meaning |
| --- | --- |
| `enabled` | `true` at the start. Set `false` to draw as without the upscaler, at no upscaling cost |
| `active` | `true` in frames the upscaler draws: the picture of `Engine.frame`, or any view of a list's |
| `reason` | Why it does not draw, or `''` |
| `mipBias` | The texture level bias of the materials: `log2(renderScale) - 1` below scale 1, else 0 |
| `maxBytes` | The most bytes of textures it holds, over all instances together. `Infinity` (no limit) by default |
| `view(list, index)` | `{ active, reason }` of one view of a prepared list: one live object per view |
| `remove()` | Releases it. The next `createUpscaler` makes it again |

| `reason` | Cause |
| --- | --- |
| `'webgl2'` | The engine runs on WebGL 2 |
| `'multisampled'` | The main pass has 4 samples: create the engine with `msaa: 1` |
| `'loading'` | Its textures are being made, for a few frames |
| `'off'` | A camera view with `upscale: false` |
| `'temporal-view'` | A camera view with a `temporalScale` of its own |
| `'texture-view'` | A view into a texture |
| `'small'` | A canvas view with a side under 64 pixels |
| `'memory'` | Its textures would pass `maxBytes`, or the device refused them |
| `'failed'` | A canvas view whose upscaler could not be made. The error went to `onError` |

In those cases the frame is the one you get without the upscaler: temporal antialiasing where `post.taa` is on, else the spatial upscale.

## Reactive surfaces

Motion does not say that a picture changed on a surface that stands still. On such a surface the upscaler compares the brightness of the new samples with its history, and keeps less history where they differ.

A material that shows a view target has this without being told. Set `reactive: true` on a material whose brightness changes where it stands, such as a flickering emissive. A pattern that only moves, such as a scrolling tile, has the same brightness and gains nothing. The mark is a second draw of those surfaces, and takes no memory of its own beyond a kilobyte.

A still line about a pixel wide rests under the mark as without it. A thin tube that goes out at a render scale of 0.5 or 0.67 fades like an unmarked one, within a second. A line narrower than that can blink, more under the mark than without it.

Surfaces that write no depth are not covered: blended, additive and glass materials, and particles. Nor are a vertex hook's surfaces and material shaders. Without an upscaler `reactive` does nothing.

Below a render scale of 1, water or a blended surface that moves fast can leave a faint trail for two or three frames.

## Camera views

`Engine.frameViews` upscales every canvas view that has no `temporalScale` of its own, at `PostSettings.renderScale` of the view's rectangle, each with a history of its own. `list.cut(i)`, `list.setMask(i, mask)` and a resize of one view leave the other views' histories as they are. Set `upscale: false` on a view that needs its exact pixels, such as a map or a HUD.

A view's history is made at its first frame, a few frames before it draws with it, and released with the list. After `frameViews`, `active` and `reason` say what that list's canvas views did; `view(list, i)` says it for one.

Views into textures are not upscaled here: their histories are those of the per-view temporal antialiasing (`temporalScale`). Stereo pairs and cube captures are drawn as without the upscaler.

## Memory

The upscaler's textures take 48 bytes a pixel of the output, at any render scale:

| Output | One view or the whole canvas | Two views side by side |
| --- | --- | --- |
| 1920 × 1080 | 99.5 MB | 99.5 MB together |
| 3840 × 2160 | 398 MB | 398 MB together |

`maxBytes` covers the picture of `Engine.frame` and every view. Views ask in list order, and a lower `maxBytes` takes the last ones first. A view or picture over it is drawn as without the upscaler. It costs no frame and allocates nothing while refused.

After frames of `Engine.frame`, the textures of the single camera stay held and count too. A game that changes to split screen needs a `maxBytes` that holds both, or the views stay at `'memory'`.

The device can also refuse textures that are within `maxBytes`. At a later resize it says so only after the frame, so that one frame can be lost before the view falls back. It is asked again at another size, or when `maxBytes` or another instance's memory changes.

## Render scale

The render scale is `PostSettings.renderScale`, or with `dynamicResolution` the one the controller picks. A change of scale keeps the history. Pipelines of a material first compiled after `createUpscaler` sample without the bias. With [`zorzajs/occlusion`](occlusion.md), create the upscaler first: the draws the culling made before it keep sampling without the bias.
