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

Zorza used less GPU time and memory in all three cases and had lower image error, including on edges. **The reference was steadier at rest.** At 1080p and 2×, an average of 346 pixels changed per frame with Zorza and 19 with the reference.

| Case | Side | Still / edges | Moving / edges | Unsteady pixels | Ghost pixels | GPU ms | Textures and buffers MB | Inputs MB |
|---|---|---|---|---|---|---|---|---|
| 1080p 2× | Zorza | 1.20 / 7.23 | 2.45 / 14.26 | 346 | 0 | 0.196 | 82.94 | 16.59 |
| 1080p 2× | Reference | 3.37 / 19.57 | 3.81 / 21.90 | 19 | 70 | 0.330 | 105.76 | 26.96 |
| 1080p 1.5× | Zorza | 1.04 / 6.28 | 2.03 / 12.06 | 137 | 0 | 0.208 | 82.94 | 16.59 |
| 1080p 1.5× | Reference | 2.20 / 13.13 | 2.81 / 16.66 | 35 | 17 | 0.360 | 123.49 | 35.02 |
| 4K 1.5× | Zorza | 0.65 / 6.28 | 1.16 / 11.13 | 15 | 0 | 0.822 | 331.78 | 66.36 |
| 4K 1.5× | Reference | 1.21 / 11.55 | 1.57 / 14.85 | 0 | 9 | 1.469 | 493.98 | 140.08 |

The reference's input conversion took a further 0.024, 0.037 and 0.122 ms respectively. Inputs include the shared velocity target and, for the reference, the three conversion textures. One MB is 1,000,000 bytes. Bilinear stretching gave still errors of 5.35, 3.42 and 1.83.

The runs used `7735f40ec` on 29 December 2026, Chrome 158 on Linux under gamescope, WebGPU on an RTX 4070 SUPER (driver 620.85.02). The card stayed at P0 in every timed window. Each case ran three times. Each run paired the two sides twice in opposite orders and recorded at least 115 GPU samples per side.

The table gives the median of the three runs. Each run adds the median compute and output copy times. All three returned the same image scores and byte counts. These measurements include the engine's output copy and use the same scene colour format and memory accounting for both sides.

To repeat after the build above, use the [WebGPU flags](../gpu-testing.md) and run the following three times.

```sh
for size in 1080-2x 1080-1.5x 4k-1.5x; do
  node tools/shot.ts --root .shots/upscaler/dist --page bench/upscaler/index.html \
    --url-params "case=$size" --timed --frames 3 --timeout 300
done
```

## What the numbers do not show

- One scene: opaque boxes, rails and spheres with a closed background. Sky motion, particles, glass and reactive surfaces are not compared.
- One card and one backend. The reference is WebGPU only.
- The adapter was checked for the jitter's sign (the four sign choices and none), not for every setting of the reference.
- Times count only when nothing else uses the card.
- One open bias of Zorza's upscaler, cause not known. On a lit checkered wall and floor (384×216, half scale, half-float scene, still, 600 frames) it is brighter than 4× MSAA without TAA. In mean 8-bit R, G, B: +0.17, −0.04, −0.33 with a history cut toward zero, +0.50, +0.27, −0.03 rounded.
