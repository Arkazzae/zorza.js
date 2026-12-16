# Post-processing API

Post-processing settings and color LUT helpers, exported from `zorzajs`.

## Post and LUT helpers

`engine.post` fields and defaults are listed in [Post-processing and quality tiers](../../guides/post-processing-and-quality.md#enginepost-settings).

| Export | Signature |
| --- | --- |
| `createPostSettings` | `() => PostSettings` |
| `generateLut` | `(size, transform: (rgb: Float64Array) => void) => ColorLut` |
| `neutralLut`, `neutralStrip` | `(size = 32) => ColorLut`, `(size = 32) => { width, height, pixels }` |
| `lutFromStrip`, `lutFromImage` | `(pixels, w, h) => ColorLut`, `(bitmap: ImageBitmap) => ColorLut` |
| `sceneColorForDisplay` | `(out: Float64Array, srgb, toneMapper = 'neutral', exposure = 1) => Float64Array` |
