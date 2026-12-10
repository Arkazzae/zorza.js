# 0.7.0 2D render targets and capture

Chrome 158.0.8127.36 on Apple M5, forced WebGPU (hardware Metal) and WebGL 2. Split-screen render targets matched the corresponding direct camera views within one RGBA8 step. The resized sandbox minimap remained sampleable through its original handle. The capture checks covered a directly rendered reference, triple-resolution lines, overlapping requests, resize and injected backend loss. Resource and hazard tests cover destruction, reuse, and feedback.

The timed fixture draws two halves of a 448 × 252 sandbox board, then composites both views each frame. It captures the full board into 1344 × 756 raw sRGB RGBA8 bytes. PixiJS 8.22.0 uses two persistent render textures and `extract.pixels` from a third. The Canvas2D reference draws the same board at 3× with nearest scaling and reads RGBA with `getImageData`. The capture RGB and alpha matched across variants and backends by SHA-256. Capture timing includes rasterizing, transfer and obtaining tightly packed bytes. The engine reuses caller storage. The historical pilot figure of 10.7 ms includes PNG composition and encoding, which are outside this fixture.

One clean browser launch per variant and backend after 24 warm-up frames, with 72 measured frames and four timed captures. All quantities are milliseconds.

| Backend | Implementation | First draw | Mean split-screen CPU | Median capture | Capped frame p99 |
|---|---|---:|---:|---:|---:|
| WebGPU | Zorza | 0.300 | 0.192 | 1.65 | 33.4 |
| WebGPU | PixiJS | 3.300 | 0.329 | 9.65 | 33.5 |
| WebGPU run | Canvas2D | <0.1 | 0.042 | 5.60 | 33.4 |
| WebGL 2 | Zorza | 0.900 | 0.122 | 8.30 | 33.4 |
| WebGL 2 | PixiJS | 4.400 | 0.246 | 7.85 | 33.4 |
| WebGL 2 run | Canvas2D | 0.100 | 0.049 | 9.10 | 33.4 |

This single-launch comparison is diagnostic. The nine clean pairs, independent A/A validation and the integrated artillery summary and bloom captures remain to be qualified. In this run the WebGL 2 capture completed slightly later than PixiJS's synchronous readback.

```sh
node tools/build.ts
cp bench/.vendor/node_modules/pixi.js/dist/pixi.min.mjs dist/examples/2d-target-check/
for backend in webgpu webgl2; do
  node tools/shot.ts --page examples/2d-target-check/index.html --url-params "backend=$backend&loss=1" --frames 1
  for variant in engine pixi canvas2d; do
    node tools/shot.ts --page examples/2d-target-check/index.html --mode plain --size 448x252 \
      --frames 1 --url-params "backend=$backend&timings=$variant"
  done
done
```
