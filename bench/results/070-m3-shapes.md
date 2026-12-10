# 2D shapes and blend modes

The [shape fixture](../../examples/2d-shape-check/main.ts) ran against the candidate at `5cd5feb` on hardware WebGPU and WebGL 2, using Chrome 158.0.8127.36 on Apple M5. Each backend passed 21 capture probes. They cover alpha–add–alpha painter order, weighted multiply, emission and standard-target clamping, cap geometry, hairlines, shape layers, visibility, and a box outline from the unmodified physics2d debug buffer. Both launches drew nine batches, dropped one overflow shape, and uploaded 1,260 instance bytes on the first frame. The warmed identical draw uploaded zero bytes. [WebGPU report](070-m3-shapes/webgpu.json) · [WebGL 2 report](070-m3-shapes/webgl2.json)

The disabled stock fixture matched `v0.6.0` byte for byte on each backend. It used seven draw calls, and target memory was 0 bytes on WebGPU and 921,600 bytes on WebGL 2. Both reported zero texture writes and late compiles in the captured frame. [0.6.0 baseline](070-baseline.md)

Node tests rebuilt batches across 600 frames with the same backing store and checked overflow and packed input. The outline capture reports are correctness evidence. Paired timings for rebuilt shapes and the three-layer blend workloads still require validation on the release machine.
