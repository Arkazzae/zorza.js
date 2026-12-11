# M3 debug CPU diagnosis on h3

The workload renders 2,000 moving packed segments at 896 × 504. The baseline uses `8323a9f5e804cd1ee5e7b2dca4d180e6aacdde3e`. The isolated trial writes records directly in `ShapeBatch.pushSegments` and resolves the shared style once per push. The trial leaves `pushArrows` as it was. Debug calls `pushSegments` without a style. All ten phase captures match the exact expected debug image and share pixel hash `c86930fe95be988a39232adab1f8874997c57f43157ac443a1c53b910d058358`.

Phase timings separate coordinate generation, record or path preparation, and the engine submission call or Canvas fill. The timed launch averages each phase over the same 72 warmed frames. The independently timed full draw includes the diagnostic clock reads.

| Backend and lane | Coordinates, ms | Records or path, ms | Render or fill, ms | Full CPU mean, ms |
| --- | ---: | ---: | ---: | ---: |
| WebGPU baseline | 0.0042 | 0.0403 | 0.0986 | 0.1472 |
| WebGPU inline trial | 0.0028 | 0.0417 | 0.0986 | 0.1444 |
| Canvas2D, WebGPU group | 0.0056 | 0.0903 | 0.0417 | 0.1403 |
| WebGPU Pixi | 0.0111 | 0.1153 | 0.8083 | 0.9347 |
| WebGPU retained 0.6.0 | 0.0111 | 0.0917 | 0.1708 | 0.2778 |
| WebGL 2 baseline | 0.0042 | 0.0472 | 0.0458 | 0.1014 |
| WebGL 2 inline trial | 0.0014 | 0.0319 | 0.0458 | 0.0847 |
| Canvas2D, WebGL 2 group | 0.0028 | 0.0792 | 0.0403 | 0.1236 |
| WebGL 2 Pixi | 0.0014 | 0.1625 | 0.6556 | 0.8194 |
| WebGL 2 retained 0.6.0 | 0.0069 | 0.0875 | 0.1250 | 0.2194 |

In the WebGPU phase run, the shape records took less than half the time of building the Canvas path. The WebGPU render call took about 99 µs, versus 42 µs for Canvas fill. Inline preparation saved 15 µs in the WebGL 2 phase run and showed no corresponding preparation improvement on WebGPU. The render phase includes engine scene preparation, any upload, and graphics API submission.
