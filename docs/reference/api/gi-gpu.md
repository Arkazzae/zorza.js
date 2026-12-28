# GPU light transport

`zorzajs/gi/gpu` is experimental. It runs diffuse light transport in WebGPU compute over the meshes, lights and sky of the [diffuse producer](gi.md), traced with the [GPU ray queries](gi-rays.md). It needs a `GPUDevice`. WebGL 2 has no compute shaders, so every function here rejects it; the CPU producer and bake of `zorzajs/gi` remain the route there.

## Progressive camera image

`createPathTracer` accumulates a path-traced image of the scene until you stop asking for more.

```ts
import { diffuseGiMeshes } from 'zorzajs/gi';
import { createPathTracer } from 'zorzajs/gi/gpu';

const meshes = await diffuseGiMeshes(content);
const format = navigator.gpu.getPreferredCanvasFormat();
const tracer = await createPathTracer(device, { meshes, lights, sky: [0.4, 0.5, 0.7] },
  { width: canvas.width, height: canvas.height, format });
context.configure({ device, format });

function frame() {
  tracer.step(camera);
  tracer.present(context.getCurrentTexture().createView(), { denoise: tracer.samples < 256 });
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
```

The camera is a perspective engine `Camera` or any object with `position`, `target`, `up` and `fovY`. A safe area is refused.

- `step(camera)` traces at most `pathsPerStep` paths, submits them and returns the full samples each pixel has. A budget below one path per pixel covers the image over several steps.
- A camera that moved, a setter (`setMeshTransform`, `setLight`, `setSky`, `setMeshEmission`) or `reset()` discards the samples. The first step after it gives the same bits as the first step of a new tracer with the same seed.
- `accumulate(camera, samples, signal?)` steps until every pixel has that many, one step ahead of the GPU at most. An aborted signal rejects. To cancel a loop of your own, stop calling `step`.
- `read({ denoise })` returns mean linear radiance, samples and the samples that left the scene at once, per pixel. `present(view, { denoise })` draws with the engine's tone mapping and sRGB encoding.
- `destroy()` releases every buffer.

<!-- members: zorzajs/gi/gpu PathTracerOptions -->
| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `width` | `number` | required | Image width in pixels, 1 to 8192. |
| `height` | `number` | required | Image height in pixels, 1 to 8192. The image takes 64 bytes a pixel, which must fit `maxStorageBufferBindingSize` and `maxBufferSize`: 2,097,152 pixels at WebGPU's default limits. |
| `bounces` | `number` | `3` | Surfaces a path reflects from after the first, 0 to 16. At 0 the image holds direct light and the sky and emission one ray away. |
| `pathsPerStep` | `number` | `262144` | Work bound of one step, 64 to 4,194,304. |
| `seed` | `number` | `1` | Two seeds give independent images. |
| `format` | `GPUTextureFormat` | none | Canvas format for `present`. |
| `exposure` | `number` | `1` | Exposure of `present`. |
| `toneMapping` | `'neutral' \| 'aces' \| 'agx' \| 'none'` | `'neutral'` | Tone mapping of `present`. |

A value out of range throws, naming the option.

### What it computes

- Surfaces are the producer's: one constant albedo and emission per mesh, flat geometric normals, single-sided unless `doubleSided`. Textures enter only through the per-mesh averages of `diffuseGiMeshes`.
- The reflection is the diffuse term of the raster path, `(1 − 0.04)(1 − (1 − V·H)^5) × albedo / π`, at every bounce. There is no specular lobe.
- Lights follow the producer: point, spot and directional, one shadow ray each at every surface of a path. Emissive surfaces are found only by paths that hit them, so a small bright one converges slowly.
- The sky is the producer's constant or six-direction radiance. Image-based environments are not sampled.
- After three surfaces, Russian roulette ends dim paths without biasing the mean.

### Denoising

`denoise: true` filters a copy of the image with five edge-avoiding wavelet passes over the light divided by the albedo, guided by the normal, the surface plane and the sample variance. The raw sums are unchanged. It lowers the error while the image is noisy and keeps a bias of a few percent, so turn it off for a converged image.

## Lightmaps

`bakeLightmapsGpu` is the [CPU lightmap bake](gi.md) with its path integration in compute. It takes the same content and options and returns the same atlas, statics and probes, which load on both backends.

```ts
import { bakeLightmapsGpu } from 'zorzajs/gi/gpu';

const bake = await bakeLightmapsGpu(device, content, { samples: 256, bounces: 2, sky: [0.4, 0.5, 0.7], lights });
// bake.lightmaps and bake.statics go to the scene as the CPU bake's do.
```

<!-- members: zorzajs/gi/gpu GpuLightmapBakeOptions; omit: receivers, tileSize, tilesPerSide, padding, samples, bounces, bias, seed, sky, lights, probes, signal, onProgress -->
| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `denoise` | `boolean` | `true` | Filters each chart, guided by position, normal and sample variance. |
| `blendSeams` | `boolean` | `true` | Makes the two sides of a seam between charts read the same. |
| `viewFresnel` | `boolean` | `true` | Weights bounces by the view Fresnel term of the raster path, as the camera image does. `false` computes what the CPU bake computes. |

The options of `bakeLightmaps` apply unchanged, with its defaults.

- Charts are authored UV2, packed and dilated as the CPU bake packs and dilates them. There is no automatic unwrapping.
- A texel whose rays mostly meet the inside of a solid takes the mean of its neighbours.
- A seam is an edge that two triangles of one receiver share on faces within about 8 degrees, with different atlas coordinates. `bake.seams` reports the largest step across the seams before and after blending, in 8-bit display steps under neutral tone mapping.
- `bake.embeddedTexels` counts the texels filled from their neighbours.
- Probes come from the CPU producer, on the calling thread, as in the CPU bake.
- Work goes to the GPU in submissions of bounded size, at most 256 samples of a texel each, and `signal` cancels between them.

## Probe updates

`createGpuDiffuseGi` takes the options of [`createDiffuseGi`](gi.md) and writes the same grid, with the probe rays traced in compute. The CPU and worker producers stay the default route; use this one for large grids on WebGPU.

```ts
import { createGpuDiffuseGi } from 'zorzajs/gi/gpu';

const gi = await createGpuDiffuseGi(device, options);

function frame() {
  const { start, count } = gi.update(256);
  if (count) scene.updateIrradianceGrid({ firstProbe: start, probeCount: count, irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, offsets: gi.grid.offsets });
}
```

- `update(maxProbes)` publishes the batch the GPU has finished and returns its probe range, then submits the next batch. A result arrives one or more frames after the call that asked for it. While the GPU is busy it returns a count of 0.
- A batch holds at most `maxProbes` probes and about half a million rays. A probe that moves out of a solid is traced a second time before its range is reported.
- `settle()` resolves when the submitted batch is ready; `bake()` computes the whole grid and resolves with it.
- `setMeshTransform`, `setLight`, `setSky` and `setMeshEmission` restart the sweep. Every probe is solved again; there is no spatial invalidation as in the dynamic producer, and no extra rays for probes that change.
- `rays` counts primary rays. Shadow rays are not counted.
- The fields agree with the CPU producer to f32 rounding. `examples/gi-probe-check` compares them: on its room the largest irradiance difference is 0.022 % of the largest value, and on probes on faces, edges and corners it is under 1 %. `node bench/gi/gpu-edges.ts` compares the two on probes on faces, edges and corners.

A submission costs a readback of a few milliseconds, whatever its size, so a small grid is bound by that latency. `examples/gi-probe-check` with `part=throughput` times a whole sweep in which both producers trace every ray. On an RTX 4070 SUPER and a 20-thread CPU under other load, on 23 December 2026, the GPU's median sweep was shorter than the CPU producer's by these factors:

| Probes × rays | 1 worker | 2 workers | 4 workers | 4 workers, after a change of light alone |
| --- | --- | --- | --- | --- |
| 702 × 192 | 11 | 6.8 | 4.6 | 1.03 |
| 4,032 × 256 | 36 | 19 | 10 | 3.5 |
| 4,096 × 1,024 | 17 | 8.7 | 4.7 | 1.2 |

After a change of light alone the workers reuse their cached primary hits and the GPU traces every ray again. Measure on your own content and hardware before you choose.

## Limits

- The f32 traversal is [not watertight](gi-rays.md#where-it-differs-from-the-cpu-traversal). Rays leave a surface offset along its normal and back along the ray they came by; `examples/gi-path-check` counts the leaks of a closed room.
- Positions far from the origin need a larger offset: it grows with the coordinates, at 2^-19 of their size, and is at least 0.0001 world units.
- Sums are f32. Past about 100,000 samples a pixel, rounding outweighs further samples.
