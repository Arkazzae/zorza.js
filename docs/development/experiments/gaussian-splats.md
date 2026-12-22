# Gaussian splatting

Experiment for the 0.9.0 plan row [Gaussian splatting](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can one bounded splat scene be imported and drawn with correct opacity and depth against triangles, on both backends,
at a load time, memory and frame time that a game can pay? How much of it can the public API do today?

Base commit: `5258be72`. Code: `examples/gaussian-splats-experiment/`. Nothing is in `src/` or in the package exports.

## What was built

| Module | What it does |
| --- | --- |
| `ply.ts` | Reads the PLY layout of 3D Gaussian Splatting (Kerbl et al. 2023), bounded by the caller's `maxSplats` |
| `synthetic.ts` | A seeded scene of flat splats on a sphere, a torus and a disc, and the PLY writer |
| `project.ts` | The projection of one splat to a screen ellipse, the CPU reference |
| `sort.ts`, `sort-worker.ts` | A counting sort on 16-bit view depth, on the main thread or in a worker |
| `webgpu.ts`, `webgl2.ts` | A self-contained renderer on each backend: triangles with reverse-Z depth, then splats back to front |
| `engine-probe.ts` | The same splats through the engine's custom material definitions (`?case=engine`) |

### Reader

`src/exchange/ply.ts` was not reused. It builds meshes, reports unknown properties as losses and drops them, and does
not export its header parser.

- Read: `x y z`, `f_dc_0..2`, `opacity`, `scale_0..2`, `rot_0..3`, all `float`, in `binary_little_endian`.
- Only degree 0 spherical harmonics are used. `f_rest_*` of degree 1 to 3 (9, 24 or 45 properties) are counted and
  skipped. Degree 3 would add 45 floats (180 bytes) a splat to the 40 kept now, and per-vertex evaluation, so it
  is not cheap and was not tried.
- A missing or non-float property, a count that does not match the data, a count above the limit, a non-finite
  value, a zero quaternion or a scale that overflows refuses the whole file. Splats are not skipped one by one: a
  corrupt value usually means a corrupt file.
- Coordinates are not converted. Trained scenes usually have y pointing down.

### Projection and blending

The covariance is `R S S^T R^T`. Its screen covariance is `J Σ J^T`, where `J` is the derivative of pixel position by
world position at the centre, taken from the rows of the view-projection (the affine, EWA construction the paper
uses). The splat is one quad along the ellipse's eigenvectors, cut off at 3 standard deviations. 0.3 px² is added to
both screen variances against aliasing (the reference rasteriser does the same). The standard deviation on screen is
capped at 1024 px. Blending is premultiplied, back to front.

The depth test is `greater` against the triangles' reverse-Z depth, with no depth write. A splat is a flat quad at its
centre's depth: it is not intersected as a volume.

### Sort and staleness

The key is `dot(forward, centre)`, quantised to 65536 steps between the frame's nearest and farthest splat, and
sorted by a stable counting sort with no allocation after construction. Moving the camera adds one constant to every
key, so only turning makes an order stale. The rule in `needsSort`: sort again when the view direction has turned more
than 1 degree from the one last sorted. The page does not run a game loop with this rule; it measures the sort and the
error of a stale order separately, and the rule itself is unit tested.

## Set-up

Linux 6.18, 20 threads, Node 26.15, RTX 4070 SUPER (driver 620.85.02), Chrome 158 under gamescope. Other agents ran
builds and GPU pages at the same time (load average 10 to 24), so **every time below is preliminary**. The runs used
`--mode origin`: a module worker does not start from the opaque sandbox origin.

```
node --test test/examples/gaussian-splats-experiment.test.ts
node tools/build.ts
node tools/shot.ts --page examples/gaussian-splats-experiment/index.html --mode origin --frames 3 \
  --url-params "backend=webgl2&count=1000000"
node tools/shot.ts --page examples/gaussian-splats-experiment/index.html --mode origin --frames 3 \
  --url-params "case=engine&count=100000"
```

The scenes are generated in the page. No third-party scene was downloaded, so **no real trained scene was drawn**.

## Results

### Opacity and depth (self-contained renderer)

Every pixel of a 256 × 256 readback was compared with a value computed on the CPU, blending in the colours' own
encoding. Both backends gave the same numbers, with no GPU errors.

| Case | Largest difference, of 255 |
| --- | --- |
| One splat, opacity 0.6 | 2 |
| One anisotropic splat, turned | 1 |
| Two overlapping splats at 0.6 and 0.5 | 2 |
| Splat behind a wall | 0 |
| Splat in front of a wall | 1 |
| Centre 0.001 in front of a facing wall, deep along the view | 1, drawn whole |
| Centre 0.001 behind it | 0, not drawn at all |
| Splat crossing a slanted wall (one pixel either side of the cut left out) | 1 |

So opacity and depth are within 2/255. The limit of the depth test: a splat crossing a wall that faces the camera
appears or disappears whole as its centre passes. A slanted wall cuts the flat quad along a line.

### Loading and memory

The file has 45 `f_rest` properties, as trained degree 3 scenes do (248 bytes a splat).

| | 100 k WebGPU | 100 k WebGL 2 | 1 M WebGPU | 1 M WebGL 2 |
| --- | --- | --- | --- | --- |
| Parse | 22 ms | 22 ms | 412 ms | 226 ms |
| Pack to 48 bytes a splat | 4 ms | 4 ms | 42 ms | 37 ms |
| Upload and first sort | 6 ms | 6 ms | 42 ms | 48 ms |
| First frame, finished | 8 ms | 9 ms | 49 ms | 17 ms |
| Total | 40 ms | 40 ms | 546 ms | 329 ms |

Bytes, added up from the arrays and GPU resources the page holds (not measured from the process):

| | 100 k | 1 M |
| --- | --- | --- |
| File | 24.8 MB | 248 MB |
| Parsed (centre, covariance, colour) | 4.0 MB | 40 MB |
| Packed for upload | 4.8 MB | 48 MB |
| Sorter and order | 1.3 MB | 10.3 MB |
| Peak on the CPU, all of the above live | 34.9 MB | 346 MB |
| Kept after loading (centres and sorter) | 2.5 MB | 22 MB |
| GPU | 5.2 MB WebGL 2, 8.9 MB WebGPU with its depth | 52 MB, 56 MB |

The peak is dominated by the file, held whole. A streaming reader would remove most of it. The worker takes a copy of
the centres (12 MB at 1 M), not counted above.

### Sort and frame time

1280 × 720, small splats on surfaces (they cover little area each).

| | 100 k WebGPU | 100 k WebGL 2 | 1 M WebGPU | 1 M WebGL 2 |
| --- | --- | --- | --- | --- |
| Sort, median of 21 | 0.7 ms | 0.7 ms | 14.2 ms | 13 ms |
| Sort, slowest | 1.4 ms | 1.0 ms | 18.6 ms | 21.7 ms |
| Sort in the worker, round trip | 0.9 ms | 0.7 ms | 12.1 ms | 10.8 ms |
| Draw, order unchanged (frames submitted, then awaited) | 0.24 ms | 0.13 ms | 0.74 ms | 0.61 ms |
| GPU timestamp of the pass | 0.12 ms | not available | 0.58 ms | not available |
| Draw with a sort on the main thread and an upload each frame | 1.0 ms | 0.8 ms | 15.6 ms | 14.3 ms |

The sort, not the draw, is the cost. At 1 M it takes most of a 60 Hz frame, so it has to run in the worker. A real
scene has far larger and more overlapping splats than this one, so its fill cost will be much higher than these
draws show.

### Error of a stale order

One view sorted, the camera then turned about the scene and drawn with the old order, against the same view sorted
again. 100 k splats, 1280 × 720, WebGL 2 (WebGPU agrees to the third figure).

| Turn | Largest difference | Pixels off by more than 2 | by more than 8 |
| --- | --- | --- | --- |
| Sorted for the view, 16-bit keys against exact depth | 18 | 0.01 % | 0.003 % |
| 0.5° | 40 | 0.06 % | 0.01 % |
| 1° | 49 | 0.09 % | 0.02 % |
| 2° | 53 | 0.21 % | 0.05 % |
| 5° | 91 | 0.47 % | 0.10 % |
| 15° | 112 | 1.5 % | 0.36 % |
| 45° | 117 | 4.7 % | 1.3 % |
| 180° | 227 | 18.5 % | 15.9 % |

At 1 M the shares are lower (0.68 % above 2 at 15°), and at 180° about the same. Up to a few degrees the error is
single scattered pixels. A turn of 360° a second with a 12 ms sort leaves an order one frame old, about 6° at 60 Hz:
a fraction of a percent of pixels. A camera cut shows a wrong picture until its sort lands, so a cut needs a sort
before it draws. These are pixel counts from still frames. **Nobody watched the turn in motion**, so whether popping
is visible to a player is not established.

### Through the public API

`engine-probe.ts` draws the splats with a [custom material definition](../../reference/api/shaders-and-hooks.md#custom-material-definitions)
over one mesh of quads, one quad per place in the order. The splat data and the order are `linear` RGBA8 data
textures read with `textureLoad` (10 texels a splat). A new order is a `writeTextureRegion` in a scene edit. The
vertex program derives the Jacobian from `toClip`, which is affine. Nothing in `src/` was changed.

**What it does on WebGPU:** the splats are in the engine's picture, behind and in front of the engine's triangles,
with the engine's reverse-Z depth test, with no GPU error and no late compile.

| Check, against a CPU reference blended in linear light | Largest difference, of 255 |
| --- | --- |
| Over black: one, turned, two overlapping, behind and just behind a wall | 1 to 2 |
| Over the blue wall: in front, just in front, crossing | 4, in 1 to 2 % of the pixels above 2 |
| The same pictures against a blend in the colours' own encoding | 35 to 65 |
| With the pixels on the cut-off ellipse counted | up to 16 |

- The 4 over the wall is in the blue channel. The scene colour here is `rg11b10ufloat`, whose blue channel has a
  5-bit mantissa. The 2/255 bar is **not met** through the engine. An `rgba16float` target (a transparent canvas)
  was not tried.
- The engine blends linear light, so overlapping splats come out 35 to 65 levels away from the picture they were
  trained for.
- In linear light the 3-sigma cut shows: the alpha left there encodes to as much as 16/255 over black. The pixels on
  the ellipse are left out of the 1 to 2 above.

| At 100 k, 1280 × 720, preliminary | Value |
| --- | --- |
| `createScene` | 200 to 450 ms |
| A new order, from staging the edit to its commit resolving | 3 to 5 ms, with frames driven by a timer |
| Engine GPU time per frame (`gpuMsMean`) | 0.4 to 0.8 ms |
| Engine CPU time per frame, order unchanged | 0.2 ms |

**What the public API cannot do:**

1. **WebGL 2 draws nothing.** A definition's program does not run there; its `compat` can only be `'omit'` or a
   material hook, and a hook's vertex stage returns a mesh-space position and cannot place a screen ellipse. Checked
   by running the probe: every splat pixel is the wall or the clear colour, and `onError` says why.
2. **A new order has no allocation-free path.** It is a scene edit (`writeTextureRegion`), which allocates on every
   commit and publishes a frame later.
3. **No choice of blend space or target.** A definition writes linear premultiplied colour into the scene colour.
4. Splat data must be packed into RGBA8 texels within the tier's texture size (2048 at `high`, about 400 k splats at
   10 texels in one texture); there are no storage buffers or float data textures for a definition.

A screen hook with depth can read the scene's depth, but has no textures or buffers, so it cannot hold splats.

## What is missing

- In the experiment: degrees 1 to 3, streaming or a compact splat file, level of detail or culling of splats, a
  sort on the GPU, more than one splat object, moving or scaling a splat object, and any real trained scene.
- WebGL 2 texture layout: 682 splats a row, so the row limit allows 1.4 M splats at 2048 rows and 11 M at 16384.
- No check on a phone, Safari or Apple Metal.

## What adoption would need in the engine

1. A splat module in its own entry, loaded only by scenes that use it, with a draw in the main pass after the opaque
   surfaces: the engine's depth, a storage buffer (WebGPU) or data texture (WebGL 2), and an instanced draw.
2. A decision on colour space. Trained scenes blend encoded colours; the engine blends linear light and tone maps.
   Splats would need a target of their own, blended in encoded space, depth tested against the scene and composited
   before the output pass, or scenes trained for linear blending.
3. An order buffer the engine rewrites each sort without a scene edit, and a sort worker that works under the opaque
   origin of [restrictive embeds](../../architecture/lifecycle-and-embeds.md#restrictive-embeds-14) (a `blob:`
   worker, as the other workers there).
4. Rules for what splats do not do: no lighting, no shadows cast or received, no depth write (so depth of field,
   water and temporal antialiasing see the surface behind), one order per view.
5. A source of real scenes with a licence that allows them in tests, a smaller file format than 248 bytes a splat,
   and streaming.

## Decision

This is a proposal to the owner.

**Adopt later, for showing one captured object or room among ordinary meshes, not in 0.9.0.** The method is small and
behaves: in the self-contained renderer opacity and depth match the CPU within 2/255 on both backends, 100 k splats cost under 1 ms to sort and
draw on a desktop GPU, and 1 M load in about half a second. But the public API does not carry it: it needs WebGL 2,
an order that changes without an edit, and encoded-space blending. That is engine work, and it is worth doing only for
a game that has captured content. Before starting: draw real trained scenes (size, overdraw and colour space are the
open risks), and measure on a phone.
