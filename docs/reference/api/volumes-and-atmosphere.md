# Volumetric media and atmosphere API

Experimental 3D density boxes (`SceneOptions.volumes`) and the shared weather/cloud producer (`createAtmosphere`). For core engine and scene APIs, see [Engine](engine.md), [Scene options](scene-options.md), [Scene](scene.md), [Camera, views and anchors](camera-and-views.md) and [Post-processing](post-processing.md).

## Volumetric media

> [!WARNING]
> Volumetric media are experimental and unqualified in 0.7.0. In measurements on the release machine the volume pass did not beat the slice stack it replaces, so by the release plan's rule volumes and their shadows, local lights, glass variant and packed density are held outside 0.7.0's supported features. The API draws on both backends and passes its checks, and it may change in a later minor release. A scene without `volumes` is unaffected. [Release status](../../development/status-0.7.0.md)

Declare oriented density boxes in `SceneOptions.volumes`. Each has a fixed `size` in texels, a `position`, a `halfSize` in meters, an optional `rotation` quaternion, and a `medium` with linear `scattering` albedo, `extinction` per meter and optional `anisotropy` and linear `emission`. Box indices follow declaration order. The initial `density` is optional and defaults to zero. A `detail` grid multiplies the box density with a tile whose `scale` and `scroll` can change between frames.

`scene.writeVolume(i, bytes)` replaces the full density. `scene.writeVolumeRegion(i, bytes, region)` writes a box of texels from a `Uint8Array`. The region has `x`, `y`, `z`, `width`, `height` and `depth`, and can specify `byteOffset`, `bytesPerRow` and `bytesPerSlice`. Extents and strides are checked before uploading. `setVolumePose(i, pose)` and `setVolumeMedium(i, medium)` update the box between frames.

**Lighting, glass, and compositing:**

- The pass clips the march at opaque scene depth, lights it with the ambient cube and first directional light, and applies HDR scene fog. Under TAA, visible boxes blend with a clamped, reprojected previous-frame sample.
- Set `receiveShadows: true` to sample directional cascades and `localLights: true` to scatter point and spot lights (clustered on WebGPU, flat list elsewhere).
- Set `glass: true` on a volume for transport through refracting glass (requires exact glass, an HDR target, and sufficient samplers). Rough glass blurs the opaque capture and samples the low-resolution volume at the refracted point.
- Set `volumeFade: true` on a blended material or particle kind to attenuate and scatter between the viewer and each fragment. Check `scene.volumeCaps` for HDR compositing, shadow, glass, and fade support.

For narrow point or spot lights in deep fog, try `localLights: true, localLightSteps: 24` on that box. The optional integer `localLightSteps` (1–64) sets the number of local lighting samples over each visible ray. Each sample represents the midpoint of an equal interval. The renderer averages those intervals across the density steps they overlap. A ray that becomes opaque early can stop before spending the full budget. Raising this count improves narrow beams at the cost of more light evaluations. It leaves the density march, directional shadows, resolution and temporal filter unchanged.

Omit `localLightSteps` to retain the tier’s original cadence, which reuses a jittered density sample for several steps. A local light still has no volume shadow map. Very small lights can remain unresolved at the volume buffer’s half or quarter resolution.

### Shared atmosphere

`createAtmosphere` is an experimental producer for the existing volumetric pass. A single world-aligned density box spans ground fog and the cloud layer, so a ray crosses the base and top using one extinction coefficient and sun direction. The [two-front check](../../../examples/weather-check/fronts.ts) separates transmission, the sun and a moving flash into color channels for measurement.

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

All horizontal pairs are XZ. Front centers move by `(wind + velocity) × t + acceleration × t² / 2` in meters. The acceleration is constant and nothing caps it, so the wind speed is `wind + acceleration × t` at any time: the values above give −178.5 m/s after an hour. Use it for a sequence of known length, and for a long session leave it at zero or wrap the time you pass to `update`. Coverage grows independently as `clamp(coverage + growth × t, 0, 1)`. Up to two circular fronts reduce the remaining clear fraction with a smooth radial falloff. Ground fog does not depend on coverage. Its density is `fog` at the bottom of the box and falls to zero at cloud base. Cloud density fades in and out over the bottom and top quarters of the layer. Positive `detailSize` adds two octaves of erosion carried by the wind. Wind, acceleration, growth, fog, coverage and detail all default to zero.

In this example, background coverage reaches 1 at 88 seconds and hides both fronts. Their circles leave the box by 168 seconds. At about 5,030 seconds the wind exceeds 250 m/s, moving the noise more than one grid cell per 60 Hz update. Double-precision drift can begin to merge adjacent grid coordinates at about 1.2 billion seconds.

`update(seconds, scene?, volumeIndex = 0, flashIndex = 1)` seeks directly from time zero and returns density bytes submitted. Omit the scene to compute the CPU field only. A destroyed scene receives nothing and counts zero bytes. Keep the sun first among directional lights and reserve the supplied point slot for the optional flash. The point intensity follows a squared sine pulse, zero outside the interval. Use separate volumes for local spray. The ordinary volume pass handles opaque depth, tier-dependent directional shadows and optional local light sampling. Check `scene.volumeCaps?.receiveShadows` for cascade support.

- Query `coverageAt(x, z)` for the continuous horizontal field or `densityAt(x, y, z)` for the shaped density inside the box. `transmittance(from, to, steps = 64)` clips the world segment to the volume and computes Beer–Lambert attenuation with 1–256 midpoint samples. These CPU queries exclude solid geometry, lighting, texture quantization and temporal filtering.
- The grid is limited to 128 texels per axis and 262,144 cells total. The first update per scene uploads the entire R8 field, as does each field whose quantized density changed. A stationary field skips the transfer, and an update that repeats the time with no field in progress does no work. Treat the owned light and volume slots as exclusive.
- **Bounded CPU updates (`budget`).** Without `budget`, every time change regenerates every cell on the CPU. Set `budget` to a cell count (or `true` for 12,288) to spread regeneration across frames into a staging buffer and publish `volume.density` atomically once complete (`ceil(cells / budget)` updates per field). `fieldTime` reports the published field's time and `pendingCells` the cells left in progress; the flash and CPU queries always follow the requested time.
- The box clips all fog and cloud at its faces. This approximation uses one scattering medium and a fixed sun descriptor. Separate volumes retain the renderer's overlap and shadow limitations. The cloud coverage controls and flash are optional, and the engine allocates no weather resources without a volume.

