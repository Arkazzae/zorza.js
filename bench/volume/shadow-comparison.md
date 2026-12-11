# M12 shadow comparison

The WebGPU row compares the pinned Three.js 0.187.0 GodraysNode with Zorza's bounded ground mist at 1920 × 1080. The comparison uses the same camera, boxes, material inputs and directional light. The qualification images use the ultra-tier Zorza shadowed, unshadowed and empty outputs. A positive-density trial must pass all three limits for the selected tier. Each limit is that tier's native error plus the greater of 0.35 display codes and 10% of the native error.

## What the two passes can consume

Zorza receives a deterministic 52³ R8 field centered at `[0, -0.75, 0]` with half extents `[5.1, 1.3, 2.8]`, extinction 0.4 and scattering RGB `[0.84, 0.9, 0.96]`. The field has spatial variation and a finite support. Its ray integrator uses scene depth to stop at the nearest opaque surface, the volume bounds to clip the interval, and directional shadow maps for light visibility.

Three.js's directional GodraysNode reconstructs a ray from scene depth, clips it against the light's shadow camera and accumulates a scalar medium density with optional distance attenuation. Its constructor accepts the scene depth texture, view camera and directional light. The shader has no sample of an R8 density texture or separate medium bounds. A smaller shadow frustum would change which occluders cast shadows and still provide only homogeneous density inside the light-aligned region. A screen mask or a fork that samples the 3D field would change the reference workload. The fixture therefore sweeps the stock Godrays parameters with its upstream `depthAwareBlend` and leaves the Zorza scene intact.

## Other pinned volume paths

| Pinned path | What fits M12 | Missing part for the same workload |
| --- | --- | --- |
| Three.js r187 `VolumeNodeMaterial` | The upstream demo draws a volume mesh, samples a 3D texture through `scatteringNode({ positionRay })` and uses the opaque scene depth. Range-bearing point and spot lights supply geometry shadows in the volume. | The pinned `VolumetricLightingModel.direct` skips lights with no `distance` member, including `DirectionalLight`. Its Beer–Lambert falloff is also driven by illuminated scattering, so it couples extinction to visibility. M12 requires a directional sun, light-independent extinction and density integration towards the sun. [Upstream demo](https://github.com/mrdoob/three.js/blob/r187/examples/webgpu_volume_lighting.html) · [Pinned lighting model](https://github.com/mrdoob/three.js/blob/r187/src/nodes/functions/VolumetricLightingModel.js#L173) |
| Three.js r187 `VolumeRenderShader1` | The WebGL shader samples a 3D scalar field inside a box. | Its maximum-intensity projection and isosurface modes lack opaque scene depth and directional shadow visibility in the density integral. [Pinned volume rendering shader](https://github.com/mrdoob/three.js/blob/r187/examples/jsm/shaders/VolumeShader.js) |
| Babylon.js 9.38.0 `FrameGraphVolumetricLightingTask` | A supplied lighting-volume mesh bounds an analytical directional integral. The task reconstructs opaque depth before compositing. | The stock shader reads only opaque depth and integrates a spatially constant coefficient. The inputs have no 3D density or per-sample shadow visibility. Lighting-volume geometry can encode which space to integrate, and still supplies a homogeneous integral there. [Pinned task](https://github.com/BabylonJS/Babylon.js/blob/9.38.0/packages/dev/core/src/FrameGraph/Tasks/PostProcesses/volumetricLightingTask.ts) · [Pinned WGSL](https://github.com/BabylonJS/Babylon.js/blob/9.38.0/packages/dev/core/src/ShadersWGSL/volumetricLightingRenderVolume.fragment.fx) |
| Babylon.js 9.38.0 `VolumetricLightScatteringPostProcess` | A mesh mask and a screen-space light position drive scattering along radial image samples. | The fragment reads a 2D light-scattering mask. The radial sampling density controls screen-space spacing and supplies no world-space medium field or depth-clipped transport. [Pinned post-process shader](https://github.com/BabylonJS/Babylon.js/blob/9.38.0/packages/dev/core/src/ShadersWGSL/volumetricLightScattering.fragment.fx) |

A point or spot light would change the M12 illumination. Adding a 3D field and directional shadow transport to the stock passes would create a new renderer implementation. The [independent transport oracle](shadow-oracle/README.md) instead checks the Zorza output against sparse world-space integration of the same field and scene. The existing Three.js Godrays verdict remains quality-blocked.

## Why the first sweep did not exercise density

In the archived Apple M5 diagnostic at `a98af30a`, each of the four scale, step and falloff settings has a single error triple repeated for all eleven densities. The lowest whole-frame RMSE in that archive was 18.850, with shaft RMSE 10.436 and outside RMSE 22.424. The native-based limits were 1.478, 2.346 and 0.794. The old page rendered all eleven values synchronously. In the pinned Three.js source, GodraysNode sets `updateBeforeType = NodeUpdateType.FRAME`, and `NodeFrame.updateBeforeNode` caches that texture update by frame ID. The corrected probe schedules each density on a separate animation frame. A zero-density draw measures the Three.js opaque backdrop separately from the fog. It is excluded from selection. [Historical M5 diagnostic](../results/070-volume-diagnostics/shadows-godrays-mac-webgpu.json)

## Reproduction

Install the project's dependencies and [pinned benchmark vendors](../fetch-vendors.sh), then run the calibration on a hardware WebGPU adapter. For a Linux machine, set `CHROME`, `CHROME_HEADLESS` and `CHROME_FLAGS` for its [headless compositor](../../docs/development/gpu-testing.md). On h3 run each command with the shared `flock --close "$HOME/zorza-bench/bench.lock"`.

```sh
for tier in medium high ultra; do
  node bench/volume/run.ts --case shadows --backend webgpu --tier "$tier" \
    --shadow-quality-only --out "/tmp/shadows-godrays-$tier.json"
done
```

The report includes the browser, hardware adapter and each setting tried. `opaqueRmse` measures Three.js at zero density against Zorza's empty image. `outsideFogRmse` compares a trial with Three.js's own opaque image in the Zorza clear-terrain mask. The qualification errors continue to use the full shadowed images.

## Corrected h3 sweep

All three runs used revision `a70ad2db56d6b4a8eb14b12e54e9eb3fddc6e60d` on h3 with Chrome 158.0.8127.107, Vulkan and the AMD RDNA 4 hardware adapter. On each tier, each of the four scale, step and falloff settings produced 13 different error triples across 14 densities, with duplicate samples only at saturation.

| Tier | Native RMSE | Match limits | Lowest positive-density RMSE per metric |
| --- | --- | --- | --- |
| Medium | 1.131 / 2.000 / 0.447 | 1.481 / 2.350 / 0.797 | 11.267 / 10.433 / 7.439 |
| High | 0.597 / 1.166 / 0.145 | 0.947 / 1.516 / 0.495 | 11.265 / 10.436 / 7.411 |
| Ultra | 0.000 / 0.000 / 0.000 | 0.350 / 0.350 / 0.350 | 11.265 / 10.436 / 7.424 |

Values are display codes in the order whole frame, shafts, clear terrain. The Three.js minimum is calculated independently for each metric. Every metric individually missed its limit on every tier. The whole-frame minimum on all three tiers used density 0.125, half resolution, 40 steps and falloff 2. At medium it had 17.393 shaft RMSE and 7.507 clear-terrain RMSE. The opaque images differed by 0.444 RMSE across the frame. The same trial's fog alone changed the clear terrain by 7.566 RMSE against Three.js's own opaque image. Density zero produced zero fog change and 24.445 shaft RMSE. [Medium diagnostic](../results/070-volume-diagnostics/shadows-godrays-h3-medium.json) · [High diagnostic](../results/070-volume-diagnostics/shadows-godrays-h3-high.json) · [Ultra diagnostic](../results/070-volume-diagnostics/shadows-godrays-h3-ultra.json)

The Godrays rows remain `quality-blocked` for medium, high and ultra. The h3 sweeps measured image quality only. Release timing for shadowed versus unshadowed Zorza uses the existing cost lane.
