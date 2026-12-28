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
| `active` | `true` in frames the upscaler draws |
| `reason` | Why it does not draw, or `''` |
| `mipBias` | The texture level bias of the materials: `log2(renderScale) - 1` below scale 1, else 0 |
| `remove()` | Releases it. The next `createUpscaler` makes it again |

| `reason` | Cause |
| --- | --- |
| `'webgl2'` | The engine runs on WebGL 2 |
| `'multisampled'` | The main pass has 4 samples: create the engine with `msaa: 1` |
| `'dynamic-resolution'` | `PostSettings.dynamicResolution` is on |
| `'loading'` | Its textures are being made, for a few frames |
| `'views'` | The last frame was drawn through camera views (`Engine.frameViews`) |

In those cases the frame is the one you get without the upscaler: temporal antialiasing where `post.taa` is on, else the spatial upscale.

The render scale is `PostSettings.renderScale`. Camera views, stereo pairs and cube captures are not upscaled. Pipelines of a material first compiled after `createUpscaler` sample without the bias. With [`zorzajs/occlusion`](occlusion.md), create the upscaler first: the draws the culling made before it keep sampling without the bias.
