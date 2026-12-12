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

Two instrumented Zorza launches measured 4.0–4.2 ms median waiting for the fence and 3.2–4.4 ms median in `getBufferSubData` and its buffer binds. Continuous task-based polling in a temporary build produced 3.05 and 6.15 ms capture medians across two launches, compared with 5.30 and 7.65 ms for the existing timer. It can repeatedly wake the main thread while a large GPU read is pending, so the implementation retains spaced polling. These launches ran on battery and leave the clean Mac performance gate pending.

## Capture submission and warmed resource ownership

A trial kept the private WebGL 2 framebuffer bound between its draw and pixel-pack submission. First, reused and overlapping reads verified that it removed two framebuffer calls. Three fixed-order h3 groups measured 4.85–4.95 ms for stock Zorza, 5.00–5.70 ms for the trial and 4.70–4.90 ms for Pixi with the matched sRGB/PBO path.

The three counterbalanced groups put each path in each launch slot. Their capture medians were 5.80 / 5.25 / 4.80 ms with stock Zorza, 4.95 / 4.65 / 5.65 ms with the trial, and 5.10 / 5.15 / 4.60 ms with Pixi PBO. All six groups matched the raw sRGB output digest and 16.8 ms capped-frame p99. The trial's lead changed with the launch sequence, while submission took 0.10–0.20 ms on all three paths. The code at `3f1c310` restores the capture framebuffer boundary from `330c79e`. The available data shows no repeatable gain from changing the boundary. The pixel copy and the wait for GPU completion remain necessary for an asynchronous result.

On h3, hardware WebGL 2 and WebGPU each passed 17 live checks before and after restoring the framebuffer boundary, and all four screenshots had the same SHA-256. Three rounds of target resize, overlapping capture, texture-bound sprite hook and dirty surface-page churn returned buffer, texture and target memory to their warmed baseline. Explicit surface destruction was exercised before and after scene destruction. Destroying the engine during a hooked capture freed the warmed cache and rejected the pending read. Separate injected device/context loss checks passed. WebGL 2 HDR and forced SDR bloom both restored the disabled frame and captured the same bytes as the render target.

## Capture orientation, conversion and ownership

The public renderer scales by rerasterizing directly into the requested framebuffer dimensions. That preserves line and shape coverage at the destination resolution. Both standard capture targets use hardware sRGB RGBA8 writes. WebGL 2 places the top world row at framebuffer row zero for offscreen destinations, then transfers the PBO directly into the caller's bytes with `getBufferSubData`. The host performs no row reversal, channel reorder, alpha pass or intermediate copy. WebGPU reads its texture at a 256-byte pitch. At 448 and 1344 pixels wide, 1792 and 5376 bytes fit that alignment exactly. One `Uint8Array.set` copies the mapped bytes into owned output before unmapping. Unmapping detaches the mapped view, so returning it would break the public ownership contract. Other widths copy each row once while omitting its padding. At 65 pixels wide the row pitch is 512 bytes and the packed row is 260 bytes.

The fixture checks three overlapping 65 × 3 requests with separate GPU storage. Two use engine-allocated byte arrays and the third uses an offset view into a caller allocation with guard bytes on both sides. Red and green captures are checked byte for byte. One returned buffer is overwritten before a fourth capture reuses the warmed GPU storage. The test verifies all four backing buffers remain distinct and each prior result retains its expected contents. The same fixture also checks the resized minimap, native-scale orientation against the canvas, line rendering at 3×, overlap across output sizes during a viewport resize, engine destruction with a pending capture, injected backend loss and warmed resources after churn.

The Demo dry run at `1b389b8` exercised a different minimap path. Its scalar presenter builds a CPU mirror when the minimap refreshes, and PNG export adds canvas and encoder work after reading the engine's RGBA bytes. Both minimap refresh and total PNG export regressed in the single dry-run pairs, with identical output and 16.8 ms p99. Those results describe the activity's end-to-end paths. [Demo pilot report](070-demo-pilot.md)

Forced hardware WebGPU and WebGL 2 each passed all 19 checks with zero unexpected GPU errors. Their screenshots have the same SHA-256. This run used renderer source `f58291a6` and fixture `08f6e31` on h3 with Chrome 158.0.8127.107, a Ryzen 9 9900X and hardware Radeon AI PRO R9700. The browser URLs selected `loss=1&churn=1`. Typecheck and build passed on the same archive with the fixture changes applied.

## 1× and 3× phase profile on h3

The diagnostic used renderer source `f58291a6` and fixture `08f6e31` with Chrome 158.0.8127.107, a Ryzen 9 9900X and hardware Radeon AI PRO R9700 (RDNA 4, RADV/Vulkan). PixiJS was 8.22.0. Typecheck and build passed. Each timing lane used a fresh browser, 24 warm-up frames, 72 measured frames and four timed captures. The 1× image contains 451,584 RGBA8 bytes and the 3× image contains 4,064,256 bytes.

The WebGPU wait starts with `mapAsync` and ends when its promise resolves. The WebGL 2 wait starts at pixel-pack submission and ends when the polling loop observes a signaled fence. Both intervals include GPU work already queued and browser delivery or polling. WebGPU completion after map is an upper bound on the owned-output copy. WebGL 2 measures the `getBufferSubData` call separately. Canvas2D records `drawImage` and `getImageData` separately. The latter can include pending raster work.

A separate run measures the same board with the public GPU timer and a fixed camera and logical viewport. Its only size change is the onscreen pixel ratio. This samples one WebGPU pass or the two WebGL 2 passes including presentation, with no capture readback. The 1× to 3× change in capture wall time also includes nine times as many bytes read back.

| Zorza backend and capture size | Before readback | Map or fence wait | Completion after readiness | `getBufferSubData` within completion | Capture total |
| --- | ---: | ---: | ---: | ---: | ---: |
| WebGPU 1× | <0.1 | 2.95 | <0.1 | — | 3.00 |
| WebGPU 3× | 0.10 | 3.15 | 0.20 | — | 3.45 |
| WebGL 2 1× | 0.05 | 3.35 | 0.20 | 0.20 | 3.60 |
| WebGL 2 3× | <0.1 | 3.55 | 1.35 | 1.30 | 4.90 |

Times are independent medians in milliseconds. Canvas2D's `drawImage` took 0.05 ms at 1× and was below the timer's 0.1 ms resolution at 3×. Its `getImageData` took 1.10 and 3.00 ms. The GPU raster-only diagnostic returned 39 samples per size and backend. WebGPU rose from 0.00728 to 0.01432 ms, and WebGL 2 rose from 0.01276 to 0.03132 ms. Fence or map wait was the longest native capture phase at 3×. Most of the observed 1.30 ms increase in WebGL 2 completion time between resolutions was in the direct PBO transfer.

| 3× lane | Split-screen CPU mean | Capture median | Median before returning control | Frame p99 |
| --- | ---: | ---: | ---: | ---: |
| WebGPU Zorza | 0.085 | 3.45 | 0.10 | 16.8 |
| WebGPU PixiJS public extraction | 0.201 | 5.95 | 5.90 | 16.8 |
| WebGL 2 Zorza | 0.060 | 4.90 | 0.15 | 16.8 |
| WebGL 2 PixiJS public extraction | 0.149 | 3.50 | 3.50 | 16.8 |
| WebGL 2 PixiJS sRGB/PBO | 0.154 | 4.70 | 0.20 | 16.8 |
| Canvas2D raw RGBA | 0.018 | 3.00 | 3.00 | 16.8 |

The capture RGBA digests matched across all lanes at each size. The first h3 WebGPU PixiJS launch was discarded after its hardcoded BGRA capture texture failed the copy into Pixi's RGBA extraction target. Fixture revision `3cab425` chooses the adapter's preferred format for the Pixi capture texture. The repeat matched the other outputs and reported zero GPU validation errors. The test archives record the rejected GPU validation messages and the successful lane.

The split views used less CPU time than PixiJS on both backends in these launches. WebGPU capture completed sooner than PixiJS public extraction, while WebGL 2 completed later. Canvas2D returned raw 3× bytes faster than both. Zorza returned control to the browser earlier than the synchronous alternatives. Production readback retains direct WebGL 2 output and the one required WebGPU ownership copy. Single-launch phase diagnostics leave release qualification, including the M5 pairs and A/A margin, open.

Reproduce from the fixture revision with the Pixi format fix, after loading the h3 Chrome environment and setting the temporary directory and cache to the storage volume.

```sh
flock --close "$HOME/zorza-bench/bench.lock" node tools/build.ts
cp bench/.vendor/node_modules/pixi.js/dist/pixi.min.mjs dist/examples/2d-target-check/
run() {
  flock --close "$HOME/zorza-bench/bench.lock" node tools/shot.ts \
    --page examples/2d-target-check/index.html --mode plain --size 448x252 \
    --frames 1 --url-params "$1"
}
for backend in webgpu webgl2; do
  run "backend=$backend&loss=1&churn=1"
  for scale in 1 3; do
    run "backend=$backend&timings=engine&phases=1&scale=$scale"
    run "backend=$backend&timings=raster&scale=$scale"
  done
  run "backend=$backend&timings=pixi"
done
for scale in 1 3; do
  run "backend=webgl2&timings=canvas2d&phases=1&scale=$scale"
done
run "backend=webgl2&timings=pixi-pbo"
```

The raw files behind this report are in the repository's history at commit `12ae0d53677d10baee14298b05f870e00b20657f`, as `bench/results/070-2d-capture-h3.json`, `bench/results/070-2d-resource-churn-linux.json` and `bench/results/070-2d-webgl-capture-profile.json`.
