# Volumetric media and atmosphere API

> [!WARNING]
> Volumes and `createAtmosphere` are experimental and may change in a later minor release. A scene without `volumes` is unaffected.

`SceneOptions.volumes` declares boxes of participating media, such as fog, smoke and clouds. `createAtmosphere` fills one such box with ground fog and clouds. Both import from `zorzajs`.

```ts
const size = { width: 32, height: 16, depth: 32 };
const scene = await engine.createScene(content, {
  volumes: [{
    size, position: [0, 4, 0], halfSize: [20, 4, 20],
    medium: { scattering: [0.9, 0.9, 0.9], extinction: 0.2 },
    density: new Uint8Array(size.width * size.height * size.depth).fill(128), // half density
  }],
});
```

## Volumetric media

Each entry of `SceneOptions.volumes` is a `VolumeDesc`. Box indices follow declaration order. A record such as `{ volumes: { smoke: box } }` gives the box a name. A list entry can also set `name`. Move the box with `scene.volumes.smoke.position.set(1, 2, 3)`, or assign a quaternion to `scene.volumes.smoke.rotation`. The `set` method accepts a partial pose and keeps omitted values.

<!-- members: zorzajs VolumeDesc -->
| `VolumeDesc` field | When left out | Range and effect |
| --- | --- | --- |
| `name` | none | Name in `scene.volumes`, for an entry of a list; in a record the key is the name |
| `size` | required | Density grid `{ width, height, depth }` in texels: positive integers within the device texture limit. Fixed for the scene |
| `position` | required | Box centre, world metres |
| `halfSize` | required | Half width, height and depth of the box, metres, each above 0 |
| `rotation` | identity | Quaternion `[x, y, z, w]`, nonzero; the engine normalizes it |
| `medium` | required | A `VolumeMedium` (below) |
| `density` | all zero | R8 grid of `width × height × depth` bytes, x fastest, then y, then z; 255 is full density |
| `detail` | none | A `VolumeDetail` tile (below) multiplied into the density |
| `receiveShadows` | `false` | Samples the first directional light's shadow cascades, where the tier has them |
| `localLights` | `false` | Scatters the scene's point and spot lights in the medium |
| `localLightSteps` | the tier's cadence | Point and spot light samples per visible ray, an integer from 1 to 64. Needs `localLights: true` |
| `ambient` | the environment's | Ambient light of the medium, linear RGB, each 0 or more; see [Ambient light in a room](#ambient-light-in-a-room) |
| `localLightShadows` | `false` | Point and spot lights that hold a shadow view cast it in the medium. Needs `localLights: true` |
| `glass` | `false` | Carries the volume through refracting glass in this scene |
| `lightMask` | every channel | The light channels the box takes; see [Which lights reach a box](#which-lights-reach-a-box) |
| `nearFade` | none | Clear air before the eye, `[from, to]` metres; see [Clear air before the eye](#clear-air-before-the-eye) |
| `hook` | none | A medium that is a function, set by `volumeHook`; see [volumes as functions](volume-hooks.md). From 0.9.0 |

<!-- members: zorzajs VolumeMedium -->
| `VolumeMedium` field | When left out | Range and effect |
| --- | --- | --- |
| `scattering` | required | Scattering albedo, linear RGB, each 0 to 1 |
| `extinction` | required | Extinction per metre at full density, 0 or more |
| `anisotropy` | `0` | Henyey–Greenstein asymmetry, strictly between −1 and 1 |
| `emission` | `[0, 0, 0]` | Emitted light per metre at full density, linear RGB, each 0 or more |

<!-- members: zorzajs VolumeDetail -->
| `VolumeDetail` field | When left out | Range and effect |
| --- | --- | --- |
| `size` | required | Tile grid `{ width, height, depth }` in texels |
| `density` | required | R8 tile bytes |
| `scale` | required | Tile repeats per metre. `0` turns the detail off. Change it between frames |
| `scroll` | none | Tile offset in fractions of a repeat. Change it between frames |

A bad descriptor throws `EngineError` when the scene is built:

- `volume pose requires a finite position and positive finite half size`;
- `volume rotation must be a nonzero finite quaternion`;
- `volume medium requires finite scattering, extinction, emission and anisotropy`;
- `volume localLightSteps requires localLights: true`, and `volume localLightSteps must be an integer in [1, 64]`;
- `volume localLightShadows requires localLights: true`;
- `volume ambient must be three finite linear RGB values, each 0 or more`;
- `volume grid dimensions must be positive integers within the device texture limit`;
- `volume smoke: lightMask must be an integer from 0 to 4294967295`, with the box's name or index;
- `volume smoke: nearFade must be [from, to] in metres with 0 <= from < to`.

`scene.volumes[i].write(bytes)` replaces the full density. `scene.volumes[i].write(bytes, region)` writes a box of texels from a `Uint8Array`. The region has `x`, `y`, `z`, `width`, `height` and `depth`, and can specify `byteOffset`, `bytesPerRow` and `bytesPerSlice`. Extents and strides are checked before uploading. `scene.volumes[i].set(pose)` and `scene.volumes[i].medium = medium` update the box between frames.

### Lighting, glass and fading

The volume pass stops each ray at opaque surfaces. It lights the medium with the ambient cube and the first directional light, and applies the scene's HDR fog.

- `receiveShadows: true` adds the first directional light's cascades.
- `localLights: true` adds point and spot lights. With light clusters, each sample walks only its cluster's lamps, on both backends. Without them it walks every light of the list. Clusters start by themselves from 12 lamps (`SceneOptions.lightCulling`).
- `glass: true` carries the volume through refracting glass. It needs exact glass (`opaqueColor: 'exact'`), an HDR target and enough samplers.
- `volumeFade: true` on a blended material or a particle kind fades and scatters it through the volume in front of it.

A blended surface without `volumeFade` is not dimmed by the medium before it. A development build warns once when such a static lies inside a box.

A [scene edit](scene.md) places, replaces and removes glass and `volumeFade` statics. It draws them as dynamic instances, so they need free slots under `maxInstances`. The scene needs a `volumeFade` material at `createScene`, or the edit is refused. An edit adds no glass material, so glass statics use one the scene was made with.

For narrow point or spot lights in dense fog, set `localLights: true, localLightSteps: 24` on that box. More steps give sharper beams, at the cost of more light evaluations. A ray that turns opaque early stops before it uses every step. The count leaves the density march, directional shadows, resolution and temporal filter unchanged.

#### Lights with a size

A small lamp in thick mist makes a very bright point, because its light grows without bound close to it. From 0.9.0, `radius` on a point or spot light is the size of the lamp in metres. The inverse square falloff then takes the squared distance as no less than `radius` squared.

- Farther than `radius` from the lamp nothing changes.
- Only the medium reads it. Surfaces are lit as if the lamp were a point.
- A scene's volumes take `radius` up when one of its lights has one at `createScene`. Then `light.set({ radius })` changes it between frames.
- A directional light has no radius.

#### Which lights reach a box

A box takes the first directional light and, with `localLights`, every point and spot light in range. Without `receiveShadows` the sun reaches it through walls. From 0.9.0, `lightMask` picks the lights of a box by their `channels`, bit i for channel i, as the [`lightMask` of an instance](scene.md) does.

```ts
const gas = { size, position: [0, -2, 0], halfSize: [3, 1.5, 3], medium, density, localLights: true,
  lightMask: 0b10 }; // lamps on channel 1; the sun keeps channel 0
const scene = await engine.createScene(content, { volumes: { gas } });
scene.volumes.gas.lightMask = 0; // no light at all: only emission and ambient light remain
```

- A light reaches the medium when `channels & lightMask` is not 0. A box without a `lightMask` takes every light.
- The mask does not change the ambient light. For a closed room, set `ambient` too.
- A directional light outside the mask leaves the box without a sun. No other directional light takes its place.
- Set `lightMask` on the `Volume` between frames. No shader is compiled.
- In a box with `localLights`, give `lightMask` in the `VolumeDesc` if you will change it later; `0xffffffff` keeps every light. Without it, a later change throws.

#### Clear air before the eye

Dusty air puts the same veil over a near thing as over a far one. From 0.9.0, `nearFade: [from, to]` keeps the box's medium away from the eye. There is none up to `from` metres, and it starts smoothly up to `to` metres.

```ts
const dust = { size, position: [0, 2, 0], halfSize: [6, 2, 6], medium, density, nearFade: [0.16, 2.1] };
const scene = await engine.createScene(content, { volumes: { dust } });
scene.volumes.dust.nearFade = [1, 4]; // or null: the medium starts at the eye
```

- The distance is measured along the view ray from the eye. Under an orthographic camera it is the view depth.
- Set it on the `Volume` between frames. Only a box that had a `nearFade` in its `VolumeDesc` takes one; otherwise the set throws.
- It changes what the eye sees. Sunlight still passes through the whole medium on its way to a point.
- A box without it keeps its shader, and `addVolume` takes it as `createScene` does.
- `volumeFade` surfaces and glass see the medium from `from` metres, spread evenly from there. A surface inside the ramp takes a little more than its share.

#### Ambient light in a room

A box takes its ambient light from the environment, so smoke in a cellar is lit by the sky. From 0.9.0, `ambient` gives one box a colour of its own in place of that light.

```ts
const smoke = { size, position: [0, -2, 0], halfSize: [3, 1.5, 3], medium: { scattering: [1, 1, 1], extinction: 0.3 }, density,
  ambient: [0.02, 0.018, 0.015] };
const scene = await engine.createScene(content, { volumes: { smoke } });
scene.volumes.smoke.ambient = [0.4, 0.3, 0.2]; // the lamp in the room came on
```

The colour is the light arriving from every direction, as a uniform environment of that colour would give. It is linear RGB, each 0 or more, and `scene.envIntensity` does not scale it. Set it between frames; `null` gives the box the environment's light again. It needs no new shader, binding or upload, and it does not change directional, point or spot light.

The box does not read the [irradiance grid](gi.md). For smoke in a room with probes, take the colour from your own probe data.

#### Point and spot shadows in the medium

From 0.9.0, `localLightShadows: true` makes a point or spot light that holds a shadow view cast that shadow inside the box. A flashlight beam then stops behind a pillar or a door frame.

```ts
const scene = await engine.createScene(content, {
  volumes: [{ size, position: [0, 2, 0], halfSize: [6, 2, 6], medium: { scattering: [1, 1, 1], extinction: 0.1 },
    density, localLights: true, localLightSteps: 32, localLightShadows: true }],
});
```

- The light asks for the view with `castShadows: true`, and the tier's limits and the 32 views apply as on surfaces. A light without a view lights the medium as before. No view or shadow map is added.
- A light of `zorzajs/lights` that holds a view (a projector or an IES spot) casts too. An area light casts no shadows.
- Each local light sample of the march makes one comparison tap for each shadowed light in range. The volume's program binds the shadow atlas and its comparison sampler, one texture and one sampler more on both backends. Without the option nothing changes.
- A shadow edge is only as sharp as the light samples along the ray: set `localLightSteps` to 24 or more. With the tier's cadence, a ray has 2 or 4 samples.
- Under temporal antialiasing the shadow trails a moving light by about 2 frames, under 4 at worst, as measured by the [check](../../../examples/volume-shadow-check/main.ts) with a wedge that crosses 0.2 m in 30 frames. The beam's own rim trails by about 1.7 in the same filter.
- Tier `low` has no shadow maps. The scene builds, the option does nothing, and `volumeCaps.localLightShadows` is `false`.

> [!NOTE]
> Without `localLightShadows`, a point or spot light casts no shadow inside a volume. A very small light can stay unresolved, because the volume draws at half or quarter resolution.

`scene.volumeCaps` says what the scene's volumes can do on this device and tier. It is `null` when the scene draws no volumes.

| `VolumeCapabilities` field | Meaning |
| --- | --- |
| `hdr` | The composite and low-resolution targets hold HDR radiance |
| `receiveShadows` | The tier can sample the first directional light's shadow cascades |
| `localLightShadows` | The tier draws point and spot shadow views, so `localLightShadows` takes effect |
| `glass` | Refracting glass in this scene carries the volume |
| `fade` | Blended items can use `volumeFade` |
| `beforeBlended` | The volume pass runs before blended surfaces |

How the march, its temporal filter and rough glass work is in [Fog and particles internals](../../architecture/fog-and-particles.md#volume-march).

### Adding a volume while the scene runs

From 0.9.0, `addVolume(scene, desc)` of the entry `zorzajs/volumes` adds a box to a running scene. It takes a `VolumeDesc`, checks it as `SceneOptions.volumes` does, and resolves to the `Volume`. A game that adds none downloads none of it.

```ts
import { addVolume } from 'zorzajs/volumes';

const scene = await engine.createScene(content, { reserveVolumes: true });
const smoke = await addVolume(scene, { name: 'smoke', size, density, position: [0, 1, 0], halfSize: [2, 1, 2], medium });
smoke.position.y += 0.5;
```

- The scene keeps drawing while the shaders compile, and the box appears between two frames. WebGL 2 compiles them in one long frame.
- The boxes already in the scene keep their pose, medium and density. `scene.volumes` lists the new one with them.
- Calls run one after another. A refused description changes nothing. A scene destroyed during a call rejects it.
- There is no call that removes a volume. Set its `extinction` and `emission` to 0, or move it out of view.
- [`saveScene`](snapshot.md) records the volumes as left out, as it does those given at load.

Glass and `volumeFade` materials are compiled when the scene loads. Set `SceneOptions.reserveVolumes` to make them read volumes added later. It takes the coverage targets and the split main pass those materials need, whether or not a volume is added. Without it they are drawn as before, and a development build warns once.

### A medium that is a function

From 0.9.0, a box can take its density, colour and glow at every point from a WGSL function, for flames, veils and moving mist. See [volumes as functions](volume-hooks.md).

### Shared atmosphere

`createAtmosphere` makes one world-aligned density box that holds ground fog and a cloud layer. A ray through it crosses both with one extinction and one sun direction.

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

All horizontal pairs are world X and Z, in metres.

<!-- members: zorzajs AtmosphereOptions -->
| `createAtmosphere` option | When left out | Range and effect |
| --- | --- | --- |
| `position` | required | Box centre, world metres |
| `halfSize` | required | Half extents, metres, each above 0 |
| `size` | required | Grid in texels: at most 128 per axis and 262,144 cells in all |
| `medium` | required | A `VolumeMedium`; `extinction` 0 or more |
| `cloudBase` | required | Bottom of the cloud layer, world Y in metres |
| `cloudTop` | required | Top of the cloud layer, world Y in metres, above `cloudBase` |
| `fog` | `0` | Ground-fog density at the bottom of the box, 0 to 1, falling to 0 at `cloudBase` |
| `coverage` | `0` | Cloud cover at time 0, 0 to 1 |
| `growth` | `0` | Cover added per second. The cover is `clamp(coverage + growth × t, 0, 1)` |
| `wind` | `[0, 0]` | Wind at time 0, metres per second |
| `acceleration` | `[0, 0]` | Change of the wind, metres per second², constant and uncapped: the wind at time `t` is `wind + acceleration × t` |
| `fronts` | none | At most two `AtmosphereFront` circles (below) |
| `detailSize` | `0` | Size of the largest noise cells, metres. Above 0 adds two octaves of erosion carried by the wind |
| `sun` | required | A `'directional'` light: the sun |
| `flash` | none | `{ light, start, duration, velocity? }`: a `'point'` light that pulses once (below). `velocity` moves it from `light.position`, metres per second |
| `localLightSteps` | none | Integer from 1 to 64, passed to the volume |
| `budget` | none | Cells regenerated per `update`, a positive integer, or `true` for 12,288 |

<!-- members: zorzajs AtmosphereFront -->
| `AtmosphereFront` field | When left out | Range and effect |
| --- | --- | --- |
| `center` | required | Front centre at time 0, metres |
| `radius` | required | Radius, metres, above 0 |
| `velocity` | `[0, 0]` | Motion relative to the wind, metres per second |
| `coverage` | required | Peak cover, 0 to 1. The front covers part of the remaining clear sky, with a smooth radial falloff |

The returned volume has `receiveShadows: true`, and `localLights` is on when `flash` or `localLightSteps` is set. A bad option throws `EngineError`, for example `atmosphere grid exceeds 262144 cells` or `invalid atmosphere coverage, detail or motion, or more than two fronts`.

Front centres move by `(wind + velocity) × t + acceleration × t² / 2` metres. Ground fog does not depend on cloud cover. Cloud density fades in and out over the bottom and top quarters of the layer.

> [!NOTE]
> `acceleration` grows the wind without a limit: the example reaches −178.5 m/s after an hour. For a long session, leave it at `[0, 0]` or wrap the time you pass to `update`.

#### `update(seconds, scene?, volumeIndex = 0, flashIndex = 1)`

Sets the weather to `seconds` after time 0 and returns the density bytes uploaded. It seeks directly from time 0, so no earlier call is needed. `volumeIndex` is the scene's volume to write, and `flashIndex` is the scene light that the flash drives. Call it before `engine.frame`.

- Without `scene`, it computes the CPU field only. A destroyed scene receives nothing and counts 0 bytes.
- The first update for a scene uploads the whole R8 field, and so does each field whose quantized density changed. A field that does not move uploads nothing.
- A repeated time, with no field in progress, does no work.
- The flash's intensity follows a squared sine pulse over `duration` seconds from `start`, and is 0 outside it.

Keep the sun first among the scene's directional lights, and keep the light at `flashIndex` for the flash. Treat the light and volume slots the atmosphere writes as its own. For local spray, use separate volumes. `scene.volumeCaps?.receiveShadows` says whether the tier draws the sun's cascades in the box.

Without `budget`, each `update` with a different time regenerates every cell. With `budget`, each update regenerates that many cells into a staging copy. The volume shows the next field only when every cell is done, after `ceil(cells / budget)` updates.

<!-- members: zorzajs Atmosphere; omit: update -->
| Member | Meaning |
| --- | --- |
| `volume` | The `VolumeDesc` to pass in `SceneOptions.volumes` |
| `lights` | The sun, then the flash point light if any. Include them in the scene's lights at creation |
| `fieldTime` | Time in seconds of the field in `volume.density`. With a budget it trails the time passed to `update` |
| `pendingCells` | Cells left before the next field replaces `volume.density`; 0 when none is in progress |
| `coverageAt(x, z)` | Horizontal cloud cover at a world point, before height shaping and erosion |
| `densityAt(x, y, z)` | Density at a world point, 0 to 1, and 0 outside the box |
| `transmittance(from, to, steps = 64)` | Beer–Lambert transmission along the world segment, clipped to the box, with 1 to 256 midpoint samples |

The flash and the CPU queries always use the time passed to `update`, even while a budgeted field is in progress. The queries ignore solid geometry, lighting, texture quantization and temporal filtering.

The box clips all fog and cloud at its faces. It uses one scattering medium and a fixed sun descriptor. Separate volumes keep the renderer's limits on overlap and shadows. The engine allocates no weather resources without a volume. The [two-front check](../../../examples/weather-check/fronts.ts) separates transmission, the sun and a moving flash into color channels for measurement. The example's timeline is in [Fog and particles internals](../../architecture/fog-and-particles.md#atmosphere-timeline).

## See also

[Engine](engine.md), [Scene options](scene-options.md), [Scene](scene.md), [Camera, views and labels](camera-and-views.md) and [Post-processing](post-processing.md).
