# Pass times API

`zorzajs/pass-times` measures the GPU time of passes, from 0.9.0: each pass of a [screen pass list](shaders-and-hooks.md#screen-pass-lists), and the engine's passes while a view list draws. The engine never imports it.

```ts
import { createPassTimes } from 'zorzajs/pass-times';

const times = await createPassTimes(scene);
// After some frames:
console.log(times.screen.pressure, times.engine.main);
```

`createPassTimes(scene: Scene): Promise<PassTimings>` is a load step: the frames after it are measured. A scene has one at a time. It rejects with an `EngineError` for a destroyed scene and for a second one.

## `PassTimings`

Its objects are live. A sample arrives a few frames after the frame it measured.

<!-- members: zorzajs/pass-times PassTimings -->
| Member | Meaning |
| --- | --- |
| `available` | False without GPU timer queries, or with `EngineOptions.timestamps: false`. Every time then stays 0 |
| `engine` | Milliseconds of each engine pass, named as in `stats.gpuMs` ([`PassTimes`](#passtimes)), summed over the views of a frame |
| `screen` | Milliseconds of each pass of the screen pass list by its name, summed over the views that ran it. 0 for one that did not run |
| `samples` | Times `engine` and `screen` were filled |
| `remove()` | Stops measuring and frees the queries. `scene.destroy()` does too |

## `PassTimes`

`main`, `output`, `shadow`, `bloom`, `dof`, `depth`, `glass` and `ambient`, in milliseconds, as [`stats.gpuMs`](engine.md) has them.

## Backends

| | WebGPU | WebGL 2 |
| --- | --- | --- |
| Needs | `timestamp-query` | `EXT_disjoint_timer_query_webgl2` |
| Screen passes | yes | yes |
| Engine passes of a view list | yes | no |
| `stats.gpuMs.total` while measuring | as without | not measured: its value stays, and `gpuSamplesDropped` rises |

On WebGL 2 the queries cannot nest, and the engine times a whole frame with one of its own. That one is held back while pass times are on.

On WebGPU a single camera's engine passes are the numbers of `stats.gpuMs`. Passes can overlap on the GPU, above all on tile-based ones, so their sum may exceed the frame's time.

`stats.gpuMs` belongs to the engine, not to a scene. When several scenes of one engine draw, a single camera's `engine` times, and the `shadow` and `ambient` of a view list, may be those of another scene's frame. The `screen` times are the scene's own.

Measuring is not free. Each readback allocates what the graphics API makes for it, and on WebGPU each view adds a small command buffer. Turn it on to look, and off with `remove()`.
