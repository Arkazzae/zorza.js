# M11 native volume comparators

The pinned Three.js 0.187.0, Babylon.js 9.38.0 and PlayCanvas 2.24.3 all ship
volumetric tools. None of the audited stock transport paths can render the
M11 workload with the same bounded density grid, view rays, extinction,
emission and depth composition. A custom shader could implement that workload,
but timing it would measure another implementation of the reference. The
matched-error engine-to-engine comparison is therefore unavailable at these
pins. Release qualification uses the matched slices comparison on Apple M5.
[Version pins](../vendor-package.json) · [M11 gate](../../docs/development/plan-0.7.0.md#performance-gates) · [Slice benchmark](README.md)

## Workload to match

M11 supplies the 52³ cloud or 32³ corridor smoke grid as finite R8 data. The
reference casts parallel orthographic rays, integrates the bounded grid through
to its exit or opaque depth, and combines linear RGB as `S + T × B`, where
`S` is accumulated fog emission, `T = exp(−∫σρ ds)` and `B` is the opaque
background. Grid density `ρ` and extinction `σ` determine how much background
survives. Emission is independent of scene lights. The central column can
integrate less density behind the opaque blocker even at the same projected
height. A matched-error result has to survive the existing full-frame,
density-region and blocker-silhouette checks on those inputs.
[Grid, stage and analytic reference](field.ts) · [RGB error measures](page.ts)

## Three.js 0.187.0

`VolumeNodeMaterial` is a genuine stock march. Its `scatteringNode` can sample
a finite `Data3DTexture` using world-to-volume coordinates. The pin's
`VolumetricLightingModel` multiplies that node by the gathered light, then
uses the resulting scattering density to drive Beer attenuation. With all
lights removed, that density is zero regardless of nonzero grid samples. The
extra emission callback adds source light to the march but supplies no
independent extinction. The depth test inside the model gates
`scatteringLight()`. It does not truncate the march or gate that emission
callback. Its ray joins the camera position and the proxy surface even under
an orthographic camera.
[VolumeNodeMaterial](https://cdn.jsdelivr.net/npm/three@0.187.0/src/materials/nodes/VolumeNodeMaterial.js) · [VolumetricLightingModel](https://cdn.jsdelivr.net/npm/three@0.187.0/src/nodes/functions/VolumetricLightingModel.js)

The model publishes only accumulated outgoing RGB. Its per-step
transmittance stays local to the march. Generic `NodeMaterial` takes the
output alpha from `diffuseColor.a`, which is affected by `opacityNode`. A 3D
sampler supplies a density at one location. It gives the opacity node neither
the accumulated ray transmittance nor the correct lit or emissive color.
Even pairing the sampler with a fixed opacity cannot match the changing
backdrop weight on outside, unoccluded and clipped rays. An opacity node that
independently integrates density would still leave the stock RGB source,
occlusion and projection differences. The stock material would need a new
transport model to produce both quantities on the same clipped ray.
[NodeMaterial alpha and output](https://cdn.jsdelivr.net/npm/three@0.187.0/src/materials/nodes/NodeMaterial.js) · [Volume lighting output](https://cdn.jsdelivr.net/npm/three@0.187.0/src/nodes/functions/VolumetricLightingModel.js)

The official TSL `RaymarchingBox` helper computes a unit-box intersection
in object space and invokes an application callback with position and step
size. It carries no volume sampler, opaque-depth limit, extinction or emission
integration, or color/opacity compositing. Its rays also originate at the
camera position. Turning it into the M11 comparator would require writing
the transport callback, reconstructing the required orthographic rays and
depth limit, and wiring the HDR composite. The official WebGL
`VolumeRenderShader1` accepts a 3D density texture with maximum-intensity
projection or isosurface visualization. Those display operators do not
perform the M11 transport.
[RaymarchingBox](https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/tsl/utils/Raymarching.js) · [VolumeRenderShader1](https://cdn.jsdelivr.net/npm/three@0.187.0/examples/jsm/shaders/VolumeShader.js)

## Babylon.js 9.38.0

The FrameGraph volumetric lighting task binds a light volume mesh, a
directional light, opaque depth and uniform extinction. Its render shader
computes the difference of homogeneous directional-light integrals at the
mesh faces and clips them against scene depth. No sampler binds a density
grid. In extinction mode the blend shader computes scene attenuation from
uniform extinction and reconstructed eye distance to opaque depth. This
differs from integrating the bounded grid with a variable optical depth and
independent emission. The older volumetric-light-scattering post-process
samples a screen-space light mask along radial streaks and also has no
density-grid transport.
[FrameGraph volume task](https://cdn.jsdelivr.net/npm/@babylonjs/core@9.38.0/FrameGraph/Tasks/PostProcesses/volumetricLightingTask.js) · [Volume render shader](https://cdn.jsdelivr.net/npm/@babylonjs/core@9.38.0/ShadersWGSL/volumetricLightingRenderVolume.fragment.js) · [Extinction composite](https://cdn.jsdelivr.net/npm/@babylonjs/core@9.38.0/ShadersWGSL/volumetricLightingBlendVolume.fragment.js) · [Screen-space scattering](https://cdn.jsdelivr.net/npm/@babylonjs/core@9.38.0/ShadersWGSL/volumetricLightScattering.fragment.js)

## PlayCanvas 2.24.3

The stock fog pass does march to scene depth and produces fog RGB and
transmittance. Its combine pass uses depth-weighted upsampling and blends
fog with the opaque frame using that transmittance. Both the main and local
lighting shaders use a height-dependent exponential density, driven by
uniforms. The local light volumes bound light contributions to the height
fog. They supply no independent 3D density input. A generic 3D texture or
shader chunk could provide the density, but would require changing the
stock lighting and transport to use the M11 grid, emission and projection.
[Height fog shader](https://cdn.jsdelivr.net/npm/playcanvas@2.24.3/build/playcanvas/src/extras/effects/volumetric-fog/wgsl/fog-ps.js) · [Local fog lighting](https://cdn.jsdelivr.net/npm/playcanvas@2.24.3/build/playcanvas/src/extras/effects/volumetric-fog/wgsl/local-ps.js) · [Depth-aware upsampling](https://cdn.jsdelivr.net/npm/playcanvas@2.24.3/build/playcanvas/src/extras/effects/volumetric-fog/wgsl/combine-ps.js) · [Blend state](https://cdn.jsdelivr.net/npm/playcanvas@2.24.3/build/playcanvas/src/extras/effects/volumetric-fog/passes/render-pass-volumetric-fog-combine.js)

## Reproduce the source audit

From the repository root with the pinned comparator dependencies installed,
verify the exact audited files against the hashes from the release checkout.

```sh
(cd bench/.vendor/node_modules && shasum -a 256 -c ../../volume/native-grid-comparison.sha256)
```

[Source checksums](native-grid-comparison.sha256) · [Pinned dependency installer](../fetch-vendors.sh)
