# Upscaler comparison (plan 0.9.0, M2-6)

Zorza's temporal upscaler (`zorzajs/upscale`) against the pinned reference, `pmndrs/upscaler` at its release v0.6.2 (commit `eb932493`, MIT), on one device and on the same frames. The reference is fetched for measuring only; the engine uses none of its code.

```sh
sh bench/upscaler/fetch.sh
node bench/upscaler/run.ts
```

## How it is measured

Zorza draws the frame once per run. The adapter (`bench/upscaler/adapter.ts`) watches the engine's WebGPU calls from outside and copies colour, depth and velocity into textures of the raster's size. It hands the reference the engine's own jitter. No engine source changed, so pages that do not measure carry no byte of it.

- **Truth**: the same pose without upscaling or TAA on a canvas of twice the sides, averaged down in linear light. It has 4× MSAA at 1080p and none at 4K.
- **Error**: mean absolute difference of the displayed bytes, everywhere and on the truth's edges, after 48 still frames and after 48 frames of a sliding camera.
- **Ghost**: red pixels left one frame after a red box leaves.
- **Steadiness**: after the still frames, 32 more: how many pixels a frame change by more than 20 of 255 levels in some channel from the frame before, the mean of the 32.
- **Time**: timestamps around each side's compute passes and around the pass that writes its picture into the scene colour. The conversion copy is timed apart.
- **Memory**: textures and buffers each side makes, its outputs included. The inputs are listed beside them: the velocity target the engine draws for both, and the reference's exact-size copies of colour, velocity and depth.
- **Floor**: the raster stretched to the output, with no upscaler.

The reference runs with its default settings, except sharpening, which is off on both sides. The copy of its output goes into the `rg11b10ufloat` scene colour as the engine's own copy does. Both upscalers round their history to half floats before storing it.

## Results

Being measured again, on a quiet card. The earlier table is withdrawn: the reference's picture was darkened by the copy back, the engine's copy pass was not timed, memory was not counted alike, and the engine's still picture was not steady.

| Case | Side | Still / edges | Moving / edges | Unsteady pixels | Ghost pixels | GPU ms | Textures and buffers MB | Inputs MB |
|---|---|---|---|---|---|---|---|---|

## What the numbers do not show

- One scene: opaque boxes, rails and spheres with a closed background. Sky motion, particles, glass and reactive surfaces are not compared.
- One card and one backend. The reference is WebGPU only.
- The adapter was checked for the jitter's sign (the four sign choices and none), not for every setting of the reference.
- Times count only when nothing else uses the card.
- One open bias of Zorza's upscaler, cause not known. On a lit checkered wall and floor (384×216, half scale, half-float scene, still, 600 frames) it is brighter than 4× MSAA without TAA. In mean 8-bit R, G, B: +0.17, −0.04, −0.33 with a history cut toward zero, +0.50, +0.27, −0.03 rounded.
