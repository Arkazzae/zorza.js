# 0.7.0 2D cameras and anchors

Apple M5, Chrome 158.0.8127.36, forced WebGPU (hardware Metal) and WebGL 2. Both backends passed all 14 browser probes. The 60-step cursor sweep ran with and without pixel snapping, with landscape and portrait views at DPR 1.25, 1.35 and 1.6. Maximum cursor drift was 2.90 × 10⁻¹² CSS px. Anchor projections agreed with `worldToScreen` within 4.28 × 10⁻⁶ CSS px. The rendered marker was sampled under the pointer on both backends. A separate unit test covers projecting across a resize while retaining the camera's physical-pixel phase.

The CPU fixture fits a 448 × 252 sandbox board in a 391 × 739 CSS pixel portrait viewport (528 × 998 backing pixels, DPR 1.35). It zooms and clamps through 60 input points and projects 500 anchors per update. It compares with the pilot's [CSS viewport geometry](https://github.com/Arkazzae/StellarrActivities/blob/5a78c3ae770a831eb35e968fb5a93581744ab22e/pyre/src/viewport.ts) and [sheet style writes](https://github.com/Arkazzae/StellarrActivities/blob/5a78c3ae770a831eb35e968fb5a93581744ab22e/pyre/src/main.ts#L348-L364) at matched geometry. The reference uses scalar viewport state and a hand-written 500-point projection. After the sweep all anchor fields and the visible count matched exactly. DOM writes for individual labels and layout, GPU drawing and presentation were outside the timed interval. The projection and engine camera path use existing objects and arrays.

Each sample is 120 sweeps after warming each variant. Two identical engine samples and one CSS sample rotate launch order within the same page. Values are in µs per update.

| Forced backend | Zorza median | Repeat median | CSS median | Median paired Zorza − CSS | Max paired A/A spread |
|---|---:|---:|---:|---:|---:|
| WebGPU | 3.153 | 3.153 | 3.111 | +0.056 | 0.194 |
| WebGL 2 | 2.611 | 2.625 | 2.792 | −0.194 | 0.194 |

The WebGPU difference fits within its observed A/A spread. The WebGL 2 median is lower for Zorza. These 15 paired samples per backend share one page load for each backend. Capped-frame p99, first-frame timing and repeated clean launches remain to be qualified in the integrated pilot.

```sh
node tools/build.ts
node tools/shot.ts --page examples/2d-check/index.html --url-params 'backend=webgpu&timings=1' --frames 15 --size 420x800
node tools/shot.ts --page examples/2d-check/index.html --url-params 'backend=webgl2&timings=1' --frames 15 --size 420x800
```

The warmed h3 profile also exercises this same native sweep with all 500 anchors. [Allocation profiles and source attribution](070-m2-m8-allocations.md)
