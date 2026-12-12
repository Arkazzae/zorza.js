# S6 native optical responses

The initial and calibrated Chrome 158 runs on Apple M5 each saved 48 images at 1920×1080. The native profiles (`s6-native-optics.json`) contain the mean positive display-luma gain for each of the four gate annuli around each of the eight emitters, a finer radial profile through 80 px, and the 10–90% edge widths before and after depth of field at 6, 12 and 24 m. The existing emitters are approximately 18 px across. The `point=1` fixture uses 2 px squares at this resolution and keeps area × radiance constant for a separate impulse measurement.

```sh
node bench/quality/profile-post.ts bench/results/s6-calibrated-zorza-look-parity.json bench/results/s6-calibrated-playcanvas-webgpu-look-parity.json
node tools/bench.ts --scenes 'post:point=1&dof=0' --look-parity --look-engine zorza,playcanvas-webgpu --res 1920x1080 --out s6-point
node bench/quality/profile-post.ts bench/results/s6-point-zorza-look-parity.json bench/results/s6-point-playcanvas-webgpu-look-parity.json
```

In the calibrated capture, even the best single multiplier of the measured Babylon.js display gain leaves a 41.17% worst-annulus error against three.js over all 96 emitter × annulus samples. The corresponding bounds are 20.21% for Zorza and 6.46% for PlayCanvas. This calculation holds the radial shapes fixed and does not model changes to native settings. The 10% limit applies to every annulus and the 5% limit also applies to the frame gain.

The point control captured 24 images in the same Chrome version. The table shows mean positive display-luma gain at frame 180, averaged across the eight 2 px emitters. It distinguishes the response to concentrated energy from the response to the extended square at the same authored area × radiance.

| WebGPU adapter | Frame gain | 14–22 px | 22–32 px | 32–44 px | 44–58 px |
|---|---:|---:|---:|---:|---:|
| Zorza | 0.821 | 5.39 | 1.96 | 1.05 | 0.53 |
| three.js | 1.315 | 10.74 | 5.20 | 2.43 | 1.37 |
| Babylon.js | 1.546 | 2.38 | 1.26 | 0.46 | 0.04 |
| PlayCanvas | 1.012 | 11.92 | 5.09 | 2.64 | 1.34 |

The native point results remain separate from the [shared WebGPU operator](../render.md#post-benchmark-s6).

The engines expose different operations. three.js reweights five blur levels with `radius`, Babylon.js applies a separable Gaussian with `bloomKernel` and `bloomScale`, and PlayCanvas uses successive blur levels with `blurLevel`. Zorza blends a downsample pyramid with energy-conserving weights and a luminance-weighted first downsample. This last operation makes the response depend on how much emission is concentrated in a small feature, even at the same integrated input. [three.js BloomNode](https://threejs.org/docs/pages/BloomNode.html) · [Babylon.js default pipeline](https://doc.babylonjs.com/features/featuresDeepDive/postProcesses/defaultRenderingPipeline) · [PlayCanvas BloomEffect](https://api.playcanvas.com/engine/classes/BloomEffect.html) · [Zorza bloom shader](../../shaders/bloom.wgsl.ts)

The calibrated three.js node, Babylon.js effect and Zorza pass use a reciprocal-depth blur radius. The sampled depth widths still reflect different gathers and blend curves. Babylon.js mixes fixed blur levels and PlayCanvas's native effect uses a distance ramp outside its focus interval. [three.js DepthOfFieldNode](https://threejs.org/docs/pages/DepthOfFieldNode.html) · [PlayCanvas DofEffect](https://api.playcanvas.com/engine/classes/DofEffect.html) · [Zorza depth-of-field shader](../../shaders/post-dof.wgsl.ts)

The raw files behind this report are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/s6-native-optics.json`, `bench/results/s6-point-playcanvas-webgpu-look-parity.json` and `bench/results/s6-point-zorza-look-parity.json`.
