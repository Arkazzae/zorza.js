# Readback

`zorzajs/readback` gives your code the pixels of a frame. From 0.9.0. The engine never imports it.

```ts
import { createReadback } from 'zorzajs/readback';

const readback = createReadback(engine, scene);
const read = readback.read({ rect: { x: 0, y: 0, width: 64, height: 64 } });
engine.frame(scene, camera, now); // the frame that is read; engine.start draws it for you
const { data, format, width, height } = await read;
```

## `createReadback`

`createReadback(engine, scene): Readback` makes a reader of the scene's frames. Make one and keep it: it reuses its buffers. It throws for a destroyed engine or scene.

## `Readback`

<!-- members: zorzajs/readback Readback -->
| Member | Meaning |
| --- | --- |
| `read` | `read(options?): Promise<ReadbackResult>`: the pixels of the scene's next frame |
| `destroy` | Rejects what waits and frees the buffers. `scene.destroy()` does this too |

The copy is made after the next `frame` or `frameViews` of the scene, when the task that drew it has run. Two frames drawn in one task give the second. No frame waits for the GPU, and the promise settles some frames later. Without a frame it never settles. The first depth read can take one frame more.

At most 8 reads wait at once. Each holds a buffer of the picture's size. Each result is allocated, so do not read every frame unless you need to.

## `ReadbackOptions`

<!-- members: zorzajs/readback ReadbackOptions -->
| Field | Type | Default | Meaning |
| --- | --- | --- | --- |
| `texture` | `number` | | A view target, by its index in `SceneContent.textures`. Without it, the canvas |
| `rect` | `{ x, y, width, height }` | all of it | Whole pixels from the top left of the picture |
| `depth` | `boolean` | | The frame's scene depth in place of its color. WebGPU only |
| `signal` | `AbortSignal` | | Rejects the promise with its reason. The frame is not affected |

## `ReadbackResult`

A result has `width`, `height`, `rowOrder`, `format` and `data`. `rowOrder` is always `'top-down'`: the first row is the top one, each row runs from the left, and rows have no padding.

| `format` | `data` | What it holds |
| --- | --- | --- |
| `'rgba8unorm'` | `Uint8Array`, 4 a pixel | The canvas as shown. A transparent engine gives premultiplied color |
| `'rgba32float'` | `Float32Array`, 4 a pixel | A view target's scene-linear color |
| `'depth32float'` | `Float32Array`, 1 a pixel | Reverse-Z depth at the render size: 1 at the near plane, 0 where nothing was drawn |

A view target holds what the last `frameViews` drew into it. Depth is read from a frame drawn with `frame`. It is copied after the task that drew the frame, so camera views drawn
to the canvas with `frameViews` after `frame` in the same task replace the depth before the copy. Draw them before
`frame`, or in another task.

The promise rejects in these cases:

- `texture` is not a view target of the scene.
- `rect` is not whole pixels, or reaches outside the picture.
- `depth` is asked on WebGL 2, together with `texture`, or while the scene draws with `frameViews`.
- `depth` is asked and the pass that resolves a multisampled depth does not compile.
- 8 reads wait already.
- `signal` is aborted.
- The reader, the scene or the engine is destroyed, or the WebGL 2 context is lost.
