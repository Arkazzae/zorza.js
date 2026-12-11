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

## WebGL 2 capture profiling on Apple M5

Four raw, 1344 × 756 sRGB RGBA8 reads per path matched exactly. The additional `pixi-pbo` diagnostic renders into an sRGB texture, reuses output storage and uses Pixi's framebuffer with the same asynchronous PBO and fence flow as Zorza. The `pixi` row uses the public extractor and a synchronous GPU read. Canvas2D includes nearest scaling and its synchronous pixel read.

| Path | Median capture | Median time before returning control | Capped-frame p99 |
|---|---:|---:|---:|
| Zorza | 9.20 ms | 0.35 ms | 16.8 ms |
| PixiJS public extraction | 14.30 ms | 14.30 ms | 16.8 ms |
| PixiJS with sRGB target and PBO | 5.05 ms | 0.10 ms | 16.8 ms |
| Canvas2D raw RGBA | 6.00 ms | 6.00 ms | 16.8 ms |

Two instrumented Zorza launches measured 4.0–4.2 ms median waiting for the fence and 3.2–4.4 ms median in `getBufferSubData` and its buffer binds. Continuous task-based polling in a temporary build produced 3.05 and 6.15 ms capture medians across two launches, compared with 5.30 and 7.65 ms for the existing timer. It can repeatedly wake the main thread while a large GPU read is pending, so the implementation retains spaced polling. These launches ran on battery and leave the clean Mac performance gate pending. [Capture profiles](070-2d-webgl-capture-profile.json)

## Capture submission and warmed resource ownership

Standard WebGL 2 capture now keeps its private draw framebuffer bound through the pixel-pack submission. This removes one framebuffer restore and one rebind per capture. The default framebuffer is restored before the fence wait, so another frame or capture can run while the bytes are pending. The first, reused and overlapping read cases assert the framebuffer calls and texture reuse in the fake-context tests.

On h3, hardware WebGL 2 and WebGPU each passed 17 live checks. Three rounds of target resize, overlapping capture, texture-bound sprite hook and dirty surface-page churn returned buffer, texture and target memory to their warmed baseline. Explicit surface destruction was exercised before and after scene destruction. Destroying the engine during a hooked capture freed the warmed cache and rejected the pending read. Separate injected device/context loss checks passed. WebGL 2 HDR and forced SDR bloom both restored the disabled frame and captured the same bytes as the render target. [Linux correctness reports](070-2d-resource-churn-linux.json)
