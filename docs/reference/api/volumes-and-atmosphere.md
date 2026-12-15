# Volumetric media and atmosphere API

Experimental 3D density boxes (`SceneOptions.volumes`) and the shared weather/cloud producer (`createAtmosphere`). For core engine and scene APIs, see [Engine, Scene, Camera, Post, and Anchors](engine-and-scene.md).

## Volumetric media

> [!WARNING]
> Volumetric media are experimental and unqualified in 0.7.0. In measurements on the release machine the volume pass did not beat the slice stack it replaces, so by the release plan's rule volumes and their shadows, local lights, glass variant and packed density are held outside 0.7.0's supported features. The API draws on both backends and passes its checks, and it may change in a later minor release. A scene without `volumes` is unaffected. [Release status](../../development/status-0.7.0.md)

Declare oriented density boxes in `SceneOptions.volumes`. Each has a fixed `size` in texels, a `position`, a `halfSize` in metres, an optional `rotation` quaternion, and a `medium` with linear `scattering` albedo, `extinction` per metre and optional `anisotropy` and linear `emission`. Box indices follow declaration order. The initial `density` is optional and defaults to zero. A `detail` grid multiplies the box density with a tile whose `scale` and `scroll` can change between frames.

`scene.writeVolume(i, bytes)` replaces the full density. `scene.writeVolumeRegion(i, bytes, region)` writes a box of texels from a `Uint8Array`. The region has `x`, `y`, `z`, `width`, `height` and `depth`, and can specify `byteOffset`, `bytesPerRow` and `bytesPerSlice`. Extents and strides are checked before uploading. `setVolumePose(i, pose)` and `setVolumeMedium(i, medium)` update the box between frames.

The pass clips the march at opaque scene depth, lights it with the scene's ambient cube and the first directional light, and applies HDR scene fog as it accumulates scattering. When temporal antialiasing runs, each visible box blends with a clamped, reprojected sample from the previous frame. Set `receiveShadows: true` to sample cascaded shadows from the directional light. Set `localLights: true` to scatter light from the scene’s point and spot lights. This uses the light clusters on clustered WebGPU tiers and the flat light list elsewhere. Set `glass: true` on a volume to enable transport through refracting glass across the scene. The pass estimates how much smoke is in front of the pane and how much is behind it from the eye-depth interval. Rough glass blurs the opaque capture and samples the low-resolution volume at the refracted point. Set `volumeFade: true` on a blended scene material or a particle kind to sample transport between the viewer and each fragment. Alpha blending also contributes the light scattered in front of the fragment, while additive blending attenuates only the added light. `scene.volumeCaps` reports HDR compositing, shadow-map support, glass and fade support, and whether volumes composite before blended surfaces. Glass transport is available with exact glass and an HDR target, subject to the backend’s sampler budget. The [weather-map example](../../../examples/weather-map/index.html) combines cloud cover, ground mist and a docked control panel.

For narrow point or spot lights in deep fog, try `localLights: true, localLightSteps: 24` on that box. The optional integer `localLightSteps` (1–64) sets the number of local lighting samples over each visible ray. Each sample represents the midpoint of an equal interval. The renderer averages those intervals across the density steps they overlap. A ray that becomes opaque early can stop before spending the full budget. Raising this count improves narrow beams at the cost of more light evaluations. It leaves the density march, directional shadows, resolution and temporal filter unchanged.

Omit `localLightSteps` to retain the tier’s original cadence, which reuses a jittered density sample for several steps. A local light still has no volume shadow map. Very small lights can remain unresolved at the volume buffer’s half or quarter resolution.

### Shared atmosphere

`createAtmosphere` is an experimental producer for the existing volumetric pass. A single world-aligned density box spans ground fog and the cloud layer, so a ray crosses the base and top using one extinction coefficient and sun direction. The [two-front check](../../../examples/weather-check/fronts.ts) separates transmission, the sun and a moving flash into colour channels for measurement.

```ts
import { createAtmosphere } from 'zorzajs';

const weather = createAtmosphere({
  position: [0, 40, 0], halfSize: [100, 50, 100],
  size: { width: 48, height: 32, depth: 48 },
  medium: { scattering: [1, 0.98, 0.95], extinction: 0.06, anisotropy: 0.3 },
  cloudBase: 22, cloudTop: 80, fog: 0.06, detailSize: 36,
  coverage: 0.12, growth: 0.01, wind: [1.5, 0], acceleration: [-0.05, 0],
  fronts: [
    { center: [-50, 0], radius: 65, velocity: [2, 0], coverage: 0.8 },
    { center: [50, 0], radius: 65, velocity: [-2, 0], coverage: 0.9 },
  ],
  sun: { kind: 'directional', direction: [0.4, -1, 0], intensity: 4, castShadows: true },
  flash: { start: 25, duration: 0.3, velocity: [8, 0, 0],
    light: { kind: 'point', position: [18, 40, 0], range: 25, intensity: 600 } },
  localLightSteps: 24,
});
const scene = await engine.createScene({ ...content, lights: [...weather.lights, ...(content.lights ?? [])] },
  { volumes: [weather.volume] });

// Before engine.frame, including after a seek
weather.update(seconds, scene);
```

All horizontal pairs are XZ. Front centres move by `(wind + velocity) × t + acceleration × t² / 2` in metres. The acceleration is constant and nothing caps it, so the wind speed is `wind + acceleration × t` at any time: the values above give −178.5 m/s after an hour. Use it for a sequence of known length, and for a long session leave it at zero or wrap the time you pass to `update`. Coverage grows independently as `clamp(coverage + growth × t, 0, 1)`. Up to two circular fronts reduce the remaining clear fraction with a smooth radial falloff. Ground fog does not depend on coverage. Its density is `fog` at the bottom of the box and falls to zero at cloud base. Cloud density fades in and out over the bottom and top quarters of the layer. Positive `detailSize` adds two octaves of erosion carried by the wind. Wind, acceleration, growth, fog, coverage and detail all default to zero.

In this example, background coverage reaches 1 at 88 seconds and hides both fronts. Their circles leave the box by 168 seconds. At about 5,030 seconds the wind exceeds 250 m/s, moving the noise more than one grid cell per 60 Hz update. Double-precision drift can begin to merge adjacent grid coordinates at about 1.2 billion seconds.

`update(seconds, scene?, volumeIndex = 0, flashIndex = 1)` seeks directly from time zero and returns density bytes submitted. Omit the scene to compute the CPU field only. A destroyed scene receives nothing and counts zero bytes. Keep the sun first among directional lights and reserve the supplied point slot for the optional flash. The point intensity follows a squared sine pulse, zero outside the interval. Use separate volumes for local spray. The ordinary volume pass handles opaque depth, tier-dependent directional shadows and optional local light sampling. Check `scene.volumeCaps?.receiveShadows` for cascade support.

- Query `coverageAt(x, z)` for the continuous horizontal field or `densityAt(x, y, z)` for the shaped density inside the box. `transmittance(from, to, steps = 64)` clips the world segment to the volume and computes Beer–Lambert attenuation with 1–256 midpoint samples. These CPU queries exclude solid geometry, lighting, texture quantisation and temporal filtering.
- The grid is limited to 128 texels per axis and 262,144 cells total. The first update per scene uploads the entire R8 field, as does each field whose quantised density changed. A stationary field skips the transfer, and an update that repeats the time with no field in progress does no work. Treat the owned light and volume slots as exclusive.
- Without `budget`, the update that changes the time regenerates every cell on the CPU. With detail and two fronts in Node on an Apple M5 under load, that took about 7 ms for 64³ and 2.5 ms for 48 × 32 × 48. Set `budget` to a number of cells, or to `true` for 12,288, to bound that work. Each update then generates at most that many cells into a second buffer and replaces `volume.density` only when the field is complete, so a scene never receives a partial field. With `budget: true` one update took about 0.35 ms for 64³ and 0.45 ms for 48 × 32 × 48, excluding the upload. A field in progress is finished before a newer time starts, so under a steadily advancing time a field is published every `ceil(cells / budget)` updates. `fieldTime` reports the time of the published field, and `pendingCells` the cells left in the one in progress. At 60 updates per second with `budget: true`, the field trails the requested time by 0.35–0.7 s for 64³ and 0.08–0.17 s for 48 × 32 × 48. The flash and the CPU queries follow the requested time.
- The box clips all fog and cloud at its faces. This approximation uses one scattering medium and a fixed sun descriptor. Separate volumes retain the renderer's overlap and shadow limitations. The cloud coverage controls and flash are optional, and the engine allocates no weather resources without a volume.

