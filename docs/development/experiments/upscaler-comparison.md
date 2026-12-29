# Upscaler comparison (plan 0.9.0, M2-6)

Zorza's temporal upscaler (`zorzajs/upscale`) against the pinned reference, `pmndrs/upscaler` at commit `f6e52098` (MIT), on one device and on the same frames. The reference is fetched for measuring only; the engine uses none of its code.

```sh
sh bench/upscaler/fetch.sh
node bench/upscaler/run.ts
```

## How it is measured

Zorza draws the frame once per run. The adapter (`bench/upscaler/adapter.ts`) watches the engine's WebGPU calls from outside and copies colour, depth and velocity into textures of the raster's size. It hands the reference the engine's own jitter. No engine source changed, so pages that do not measure carry no byte of it.

- **Truth**: the same pose without upscaling or TAA on a canvas of twice the sides, averaged down in linear light. It has 4× MSAA at 1080p and none at 4K.
- **Error**: mean absolute difference of the displayed bytes, everywhere and on the truth's edges, after 48 still frames and after 48 frames of a sliding camera.
- **Ghost**: red pixels left one frame after a red box leaves.
- **Time**: timestamps around each side's own compute passes. The conversion copy is timed apart.
- **Memory**: textures each side makes. The velocity target both read is left out of both.
- **Floor**: the raster stretched to the output, with no upscaler.

The reference runs with its default settings, except sharpening, which is off on both sides.

## Results

RTX 4070 SUPER, Chrome 158, WebGPU, 2026-12-29. The card was shared with other work, so times are preliminary.

| Case | Side | Still / edges | Moving / edges | Ghost pixels | GPU ms | Textures MB |
|---|---|---|---|---|---|---|
| 1080p, 2× | Zorza | 1.98 / 11.85 | 2.83 / 16.56 | 0 | 0.174 | 82.9 |
| 1080p, 2× | reference | 4.08 / 19.89 | 4.50 / 22.18 | 39 | 0.314 | 101.6 |
| 1080p, 2× | stretched | 5.35 / 28.59 | not measured | | | |
| 1080p, 1.5× | Zorza | 1.37 / 8.22 | 2.15 / 12.78 | 0 | 0.185 | 82.9 |
| 1080p, 1.5× | reference | 2.93 / 13.52 | 3.52 / 16.96 | 14 | 0.349 | 116.1 |
| 1080p, 1.5× | stretched | 3.42 / 19.92 | not measured | | | |
| 4K, 1.5× | Zorza | 0.83 / 8.00 | 1.22 / 11.62 | 0 | 0.694 | 331.8 |
| 4K, 1.5× | reference | 1.98 / 11.93 | 2.32 / 15.15 | 10 | 1.496 | 464.5 |
| 4K, 1.5× | stretched | 1.83 / 17.38 | not measured | | | |

The conversion copy costs 0.02, 0.04 and 0.13 ms in the three cases, and 10, 18 and 74 MB of textures. Neither is counted in the reference's row.

On these frames Zorza has the lower error in all three cases. The rest needs care:

- **Time.** These times are preliminary: the card did not hold one clock while they were taken.
- **Texture memory.** The table leaves out what each side's scene pass needs. Counted in full, the two are level at 2× and Zorza is lower at 1.5× and at 4K.
- **Steadiness.** The reference's still picture is steadier: at 2×, 19 pixels a frame change by more than 20 of 255 against 2,297 of Zorza's.

## What the numbers do not show

- One scene: opaque boxes, rails and spheres with a closed background. Sky motion, particles, glass and reactive surfaces are not compared.
- One card and one backend. The reference is WebGPU only.
- At 4K the reference's overall still error is above the stretched picture's, while its edge error is well below. The adapter was checked for the jitter's sign (the four sign choices and none), not for every setting.
- Times must be taken again on a quiet card before anything is published.
