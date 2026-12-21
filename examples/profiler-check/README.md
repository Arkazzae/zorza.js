# Frame profiler check

Run the [ordinary requestAnimationFrame loop](main.ts) with the optional [two-slot queue](../../docs/reference/api/engine.md#gpu-completion-and-pacing). The fixture fills the queue in one task, tries a third draw and cancels one wait. A cancelled wait still occupies its slot until completion. The measured section makes at most one attempt per animation callback. A full queue skips that callback. A missing fence falls back to ordinary animation callbacks. Loss or teardown stops the loop.

```sh
node --test test/frame-queue.test.ts test/render/profiler.test.ts
node tools/build.ts --out .shots/profiler-root
mkdir -p .shots/071-profiler
for backend in webgpu webgl2; do
  node tools/shot.ts --root .shots/profiler-root --page examples/profiler-check/index.html \
    --frames 3 --url-params "backend=$backend" > ".shots/071-profiler/$backend.json"
done
node tools/shot.ts --root .shots/profiler-root --page examples/profiler-check/index.html \
  --frames 3 --url-params 'backend=webgpu&timers=0' > .shots/071-profiler/no-timers.json
node test/render/profiler-report.ts .shots/071-profiler/*.json
```

[Playback and measurement](profiler.ts) keep the engine clock monotonic while allowing a backward seek on the application playhead. A pause and a hidden tab suspend both clocks independently. The fixture uses the same visibility gate for the browser event and a deterministic hidden callback. A cut, seek, resize, pause, visibility change or pacing change starts a fresh window. The first accepted frame after reset has no interval. Missed callbacks during active playback contribute to the next interval. The engine's history is independent, so the caller also issues `engine.cut()` or `views.cut(index)` when the camera jumps.

The diagnostic window retains at most 240 accepted draws. It allocates a trace row per draw and sorts on demand. Each report includes 40 rows under `stats.trace`. The table uses the engine's zero-based rank `floor(n × p)`. Its clocks have different meanings.

- **Interval** measures the time between accepted animation callback timestamps. A GPU fence indicates work completion. Neither value measures presentation latency.
- **Caller** spans the application's draw call, including camera setup. **Engine CPU**, **Update** and **Render** come from [engine stats](../../docs/reference/stats.md). They overlap, so do not sum them.
- **GPU span** belongs to the source frame and view. A fresh result fills that earlier row and records the arrival frame in `arrivedOn`. The arrival row's `readback` describes the result received that frame. Results predating the window, from a different view or already counted are stale. A disabled timer, a missing origin or a nonpositive span yields no measurement. A dash denotes an empty series. The last submitted frame can still be in flight.
- Draw calls count submitted draws. `triangles` counts submitted triangles. `lightClusterEntries` counts light assignments. Geometry cluster counts require an application selector and remain null in this scene.

The [saved synthetic trace](../../test/render/profiler-trace.json) includes a repeated readback, an out-of-order arrival, a wrong view and long intervals. Its expected interval p50/p95/p99 is 17/33/83 ms. The caller series is 4/9/17 ms, engine CPU 3/7/15 ms and GPU 3/13/22 ms.

On Chrome 158.0.8127.36 with Apple Metal the three runs passed ten checks each. The independent [report replay](../../test/render/profiler-report.ts) reproduced all 18 percentile fields in each report. WebGPU reported 39 distinct origins in 40 draws. WebGL 2 and WebGPU with timers disabled both showed a dash for the GPU span. These short checks verify attribution and pacing behaviour. They do not qualify performance.

## Devtools check

[`devtools.html`](devtools.html) runs [`zorzajs/devtools`](../../docs/reference/api/devtools.md) against a live engine with 4,000 moving instances. It checks the rows, GPU attribution, the export, the overlay and detaching, then measures collection overhead: ten pairs of 60-frame blocks in ABBA order, with an off-against-off series for the noise.

```sh
node tools/shot.ts --page examples/profiler-check/devtools.html --url-params "backend=webgpu"
node tools/shot.ts --page examples/profiler-check/devtools.html --url-params "backend=webgl2"
node tools/shot.ts --page examples/profiler-check/devtools.html --url-params "backend=webgpu&timers=0&overhead=0"
```

On Linux with `--enable-features=Vulkan`, a 2D canvas can read back empty and stay blank in the picture. The page reports `readable: false` then. Look at the overlay's tracks in the WebGL 2 run with `--use-angle=gl`.
