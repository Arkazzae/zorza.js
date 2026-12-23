# Captured environments API

`zorzajs/capture` makes an environment captured from a scene. See the [guide](../../guides/captured-environments.md). Nothing of it is part of `zorzajs`.

```ts
import { createCubeCapture } from 'zorzajs/capture';

const capture = await createCubeCapture(engine, { position: [0, 1, 0] });
const scene = await engine.createScene(content, { environment: capture.environment });
await capture.attach(scene);
capture.update();
```

## `createCubeCapture`

`createCubeCapture(engine, options?) => Promise<CubeCapture>` makes the environment and its capture. A bad option throws, naming it. Call it while loading.

<!-- members: zorzajs/capture CubeCaptureOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `size` | `128` | Edge of the specular cube in texels, a power of two from 16 to 256 |
| `position` | `[0, 0, 0]` | Where the scene is seen from, world space, metres |
| `near` | `0.1` | Near plane of the six cameras, metres, above 0 |
| `mask` | `0xffffffff` | Visibility bits the six cameras draw |
| `maxRadiance` | `65504` | Most linear radiance a captured texel holds, above 0 and at most 65504 |

<!-- members: zorzajs/capture CubeCapture -->
| Member | Type | Meaning |
| --- | --- | --- |
| `environment` | `Environment` | For `SceneOptions.environment`. Black until the first update |
| `position` | `Float32Array` | Live position in metres |
| `size` | `number` | Edge of the specular cube in texels |
| `steps` | `number` | Steps of one whole update |
| `draws` | `number` | Scene draw calls of the faces the last update drew |
| `attach(scene)` | `Promise<void>` | Chooses the scene and prepares its face targets. It throws for a destroyed scene |
| `update(count?)` | `boolean` | Runs the next steps, all that are left by default. `true` when a cycle finishes. Throws with no live scene |
| `probe()` | `Promise<Float32Array>` | 18 floats of linear RGB E/π, +X, −X, +Y, −Y, +Z, −Z. It reads the GPU back and allocates |
| `destroy()` | `void` | Releases both. It throws while a live scene uses the environment |
