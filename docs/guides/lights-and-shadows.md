# Lights and shadows

Give the scene a record of lights to reach them by name. With a list, use each light's index or its unique `name`. Two lights with the same name must be addressed by index.

## Light types

| `kind` | Key fields | Falloff |
| --- | --- | --- |
| `'point'` | `position`, `range` | `color × intensity × (1 - (d / range)⁴)² / max(d², 1e-4)` (zero at `range`) |
| `'spot'` | Point fields + `direction` (pointing away from light), `innerAngle`, `outerAngle` | Point falloff × smooth cone. Use half-angles in radians. |
| `'directional'` | `direction` (direction light travels) | None |

Lights default to linear white, intensity 1, layer 0 and all channels. Up to 3 directional lights shade a scene, and the first shadowed directional light receives cascades. Set `SceneOptions.maxLights` (default `max(64, initial light count)`) at scene build if you plan to add lights later via `scene.addLight`.

```ts
import type { LightDesc } from 'zorzajs';

const sun: LightDesc = {
  kind: 'directional',
  direction: [-0.45, -0.72, -0.53],
  color: [1, 0.95, 0.85],
  intensity: 3,
  castShadows: true,
  shadow: { cascades: 3, distance: 45 },
};

const lamp: LightDesc = {
  kind: 'spot',
  position: [0, 4, 0],
  direction: [0, -1, 0],
  color: [1, 0.8, 0.6],
  intensity: 60,
  range: 20,
  innerAngle: 0.4,
  outerAngle: 0.7,
  layer: 1,
  castShadows: true,
  shadow: { moveThreshold: 0.2 },
};

const scene = await engine.createScene({ meshes, lights: { sun, lamp } });
scene.lights.lamp.position.set(x, 4, z);
scene.setLayerIntensity(1, 0.85 + 0.15 * Math.sin(time * 23)); // flicker layer 1
```

Assign `scene.lights.lamp.visible = false` on the live light to hide it while keeping its intensity. Use `const light = scene.addLight(desc)` to reserve a free slot and `light.remove()` to return it. After removal, `light.alive` is false. For a light that will cast shadows later, include it in the initial scene with `castShadows: true, visible: false`. Calling `addLight` with `castShadows: true` throws.

## Area lights, IES profiles and projected pictures

`zorzajs/lights` has three more lights: a glowing rectangle, a light shaped by an `.ies` file and a spot light with a picture. Declare them in `lights` like any other.

```ts
import { areaLight } from 'zorzajs/lights';

const panel = areaLight({ position: [0, 3, 0], direction: [0, -1, 0], width: 2, height: 1, intensity: 20, range: 12 });
```

An area light casts no shadows; the other two cast them as a spot light does. See the [reference](../reference/api/lights.md) for options and limits.

## Layers and channels

Every light belongs to one of 8 **layers** (`0–7`). Calling `scene.setLayerIntensity(layer, value)` scales every light in that layer with a single float per frame, which is ideal for flickering lamps, switching rooms off, or blending day and night.

**Channels** (`LightDesc.channels` and `AddOptions.lightMask` / `StaticInstanceDesc.lightMask`) are bitmasks with all bits set by default. A light affects an instance only when their masks share a bit, so you can keep a room's lamp from bleeding through walls or isolate a character's rim light.

## Ambient light (hemisphere)

Every scene has a hemisphere light, `scene.ambient`: a sky color above, a ground color below, and a blend of the two on surfaces that face sideways. It lights an outdoor scene softly, so the sides of buildings in the sun's shadow aren't black, without any fill lights. It's three.js's `HemisphereLight` with the same formula and units:

```
irradiance(n) = intensity × mix(ground, sky, ½ · (n · direction) + ½)
```

Here `n` is the shading normal (normal map included) and `direction` points towards the sky. `intensity` is in a directional light's units, so a surface facing the sky receives what a sun of that intensity straight overhead would give it. Colors are linear RGB.

| Field | Default | Meaning |
| --- | --- | --- |
| `sky` | `[1, 1, 1]` | Linear RGB towards `direction` (`Float64Array(3)`; write the components) |
| `ground` | `[1, 1, 1]` | Linear RGB away from it |
| `intensity` | `0` (off) | `≥ 0` |
| `direction` | `[0, 1, 0]` | Towards the sky; any non-zero length, normalized |

```ts
import { color } from 'zorzajs/core';

const scene = await engine.createScene(content, {
  ambient: { sky: [0.43, 0.58, 0.83], ground: [0.22, 0.17, 0.11], intensity: 2 }, // linear RGB
});
scene.envIntensity = 0; // turn the built-in studio environment off outdoors
// Later, at any time; the next frame applies it:
scene.ambient.intensity = 0.6; // dusk
color.fromHex(scene.ambient.sky, 0x87ceeb); // convert sRGB hex straight into the array (zero allocations)
```

The hemisphere is diffuse only: it brightens base color × (1 − metallic), so a pure metal shows none of it, and it has no specular highlight and casts no shadows (the shaded side of a building gets it as fully as the sunlit side). It adds to the selected environment's diffuse light, as three.js adds a hemisphere to `scene.environment`. Lightmapped statics don't receive it (their bake holds their indirect light), and lit particles (`lit: true`) do.

It costs nothing while nothing changes. The hemisphere and the environment's diffuse light share one 16² cube texture per scene (12 KiB), sampled once per pixel. Writing a field of `scene.ambient` or `scene.envIntensity` remakes that cube on the next frame with six render passes of 256 pixels, measured at 0.02–0.07 ms of GPU time on a desktop GPU (`stats.gpuMs.ambient`), so animating it every frame (a day cycle) is fine. With `intensity` 0 and `envIntensity` 0 the scene has no ambient light and the shader skips the lookup.

A negative or non-finite color or intensity, or a zero-length direction, in `SceneOptions.ambient` makes `createScene` throw an `EngineError` naming the field. Written to `scene.ambient` later, it never throws in a frame: the scene keeps its last valid ambient light, the problem (field and value) goes once to `EngineOptions.onError` (else the console), and the next valid write applies as usual. The arrays (`sky`, `ground`, `direction`) can't be replaced; write their components.

### Porting a hemisphere light

| From | To `scene.ambient` |
| --- | --- |
| three.js `new HemisphereLight(skyColor, groundColor, intensity)` | The same numbers: `sky` and `ground` converted from sRGB (`color.fromHex`), `intensity` unchanged; `direction` is the light's position normalized (three.js's default `(0, 1, 0)` is the default here) |
| three.js `new AmbientLight(color, intensity)` | `sky` and `ground` both the color (converted), the same `intensity` |
| Babylon.js `new HemisphericLight(name, direction)` | Same `direction`; `sky` is its `diffuse`, `ground` its `groundColor` (black unless set); `intensity × π`, because Babylon.js leaves out the `1/π` that three.js and Zorza apply to diffuse light. Its specular term has no equivalent: set `specular` to black in Babylon.js to compare, and use an environment for reflections |
| Two or three directional fill lights standing in for sky light | One hemisphere (sky color above, a darker ground below), keeping the sun as the only directional light |

Several three.js hemisphere lights with the same direction add up to one (sum their colors × intensities); lights with different directions don't fit one record.

## Reflection environments

Use a shared HDR panorama to give a scene both diffuse light and roughness-dependent reflections. Build it while loading, then pass the same environment to each scene that needs it.

```ts
import { parseRgbe } from 'zorzajs';

const response = await fetch(new URL('./lighting/room.hdr', import.meta.url).href);
if (!response.ok) throw new Error(`Room HDR request failed (${response.status})`);
const environment = await engine.createEnvironment(parseRgbe(await response.arrayBuffer()));
const scene = await engine.createScene(content, { environment });
scene.envIntensity = 1;
```

`createEnvironment` also accepts an image `{ width, height, data }` with top-down RGB floats in linear sRGB, or RGBA bytes in sRGB. Byte alpha is ignored. The center of a panorama faces +X and its top faces +Y. Use `{ faces: [px, nx, py, ny, pz, nz] }` for square cubemap faces in WebGPU order. The optional `rotation` is a yaw in radians about +Y. `size` sets the specular face size (power of two, 16–256), and `maxRadiance` sets the linear per-channel cap (default 65504).

An OpenEXR file goes the same way through `parseExr` from `zorzajs/exr`:

```ts
import { parseExr } from 'zorzajs/exr';

const response = await fetch(new URL('./sky.exr', import.meta.url));
const environment = await engine.createEnvironment(await parseExr(await response.arrayBuffer()));
```

It reads single-part scanline and tiled files with half, float or uint channels in the NONE, RLE, ZIPS, ZIP and PIZ compressions. Save PXR24, B44 and DWA files with one of these first. The [reference](../reference/api/content-and-geometry.md#openexr-images-zorzajsexr) lists the rules for windows and channels.

`scene.envIntensity` scales both the diffuse and specular contribution. The scene keeps its own clear color and hemisphere light. Destroy every scene that uses the environment before calling `environment.destroy()`. `engine.destroy()` releases all environments, including its default studio.

## Shadows

Turn shadows on with `castShadows: true` and an optional `shadow` (`ShadowDesc`) on a light.

| Tier | Atlas page size | Max shadowed spot/point lights | Max directional cascades |
| --- | ---: | ---: | ---: |
| `low` | none | 0 | 0 |
| `medium` | 512 | 2 | 2 |
| `high` | 1024 | 4 | 4 |
| `ultra` | 2048 | 4 | 4 |

> [!IMPORTANT]
> Shadow views are allocated **at `createScene`** in light-array order, up to 32 views total (1 per spot, 6 per point, 1 per directional cascade). You can toggle `castShadows` off and on later with `scene.lights.lamp.set({ castShadows: false })`, but you can't grant shadows to a light that didn't request them at build time or change a shadowed light's `kind`.

A light past the tier's limit, or one whose views no longer fit, casts no shadow. The engine warns once per scene and limit, naming the first such light and counting the rest. One directional light casts: a second that asks gets the same warning.

To pass views from lamp to lamp while the game runs, use [`zorzajs/shadow-slots`](../reference/api/shadow-slots.md). Its `createShadowDirector` chooses the lamps itself, by distance, view, brightness and a priority you set.

`createScene(content, { shadowCasters: 5 })` replaces the tier's number of shadowed spot and point lights, up to the 32 views. `low` still has no shadows. Every view takes a tile of the atlas, so read the memory before raising it:

| Shadowed lights beside four cascades | `high` | `ultra` |
| --- | ---: | ---: |
| 4 spot lights (the tier's number) | 64 MiB | 256 MiB |
| 4 point lights (the tier's number) | 80 MiB | 320 MiB |
| 28 spot lights | 256 MiB | 1024 MiB |
| 28 spot lights at `shadow.resolution` 0.5 | 88 MiB | 352 MiB |

The numbers are for WebGPU. WebGL 2 takes half, and the other half only once a view has enough still casters to cache.

`shadow.resolution` is the way to pay less: a spot light at 0.5 takes a quarter of a page. Each view with a moving caster in it also costs its draws every frame.

<!-- members: zorzajs ShadowDesc -->
| `ShadowDesc` field | When left out | Meaning |
| --- | --- | --- |
| `resolution` | `1` (spot/cascade), `0.5` (point face) | Fraction of the tier's atlas page in `(0, 1]`, rounded down to a power of two (`0.5` uses a quarter of the memory). |
| `normalBias` | `1.5` | Surface-normal offset in shadow texels (fights slope acne). |
| `depthBias` | `0.5` | Toward-light offset in texels (too high detaches contact shadows). |
| `near` | `0.05` | Spot/point near plane in meters. |
| `moveThreshold` | `0` | Spot/point travel distance in meters before static casters re-render. |
| `fixedSphere` | none | World `[x, y, z, radius]` of one fixed directional shadow map that covers a room. |
| `cascades` | `4` (capped by tier) | Directional cascade count (`1–4`). |
| `distance` | `60` | Directional max shadow distance in meters (fades out at the end). An orthographic camera uses its own `[near, far]` instead, narrowed to the depths where static geometry can be in view, with no fade inside it. |
| `split` | `0.75` | Cascade split distribution (`0` uniform, `1` logarithmic). |
| `blend` | `0.15` | Cross-fade fraction between adjacent cascades. |

Static and dynamic instances cast shadows unless `castShadows: false`. A `mask` material tests alpha. An `additive` material never casts. For a translucent curtain, a lit `blend` material can cast a [partial shadow](../reference/api/shaders-and-hooks.md#partial-shadows) that moves with the cloth. Other `blend` materials cast none.

Casters draw both faces so thin single-sided walls still block light. Filtering uses 4-tap 3×3 tent PCF with texel-snapped cascades to stop shimmering when the camera moves. A receiver's offset towards the light (`depthBias`) grows with its slope to the light. Casters take no slope bias, so even a foliage card nearly edge-on to the light still shadows what stands next to it.

The shadow of a `mask` material tests the alpha of its `colorTexture`, the material and the tint. An alpha that a surface hook or the vertex colours give cuts the picture and not the shadow: put it into the texture where the shadow matters. Where a [video](../reference/api/video.md) or a view target is that texture, the shadow keeps an old shape: an instance's until something moves in the shadow, a static's until its light moves or its cascade scrolls.

### Shadows in haze

Point and spot shadows fall on surfaces. To cut a beam in a volume too, set `localLights: true` and `localLightShadows: true` on the [volume](../reference/api/volumes-and-atmosphere.md#point-and-spot-shadows-in-the-medium). The light needs `castShadows: true`.

### Static shadow cache

Zorza keeps a second shadow atlas just for static casters. A view re-renders static depth only when its light moves past `moveThreshold` or a cascade re-fits, and skips the shadow pass altogether when neither statics nor dynamic casters inside its volume changed.

Set `moveThreshold` (say `0.2` m) on gently swaying lamps so they don't blow the cache every frame. Writing unchanged values via `setTransform` doesn't invalidate shadows. Each atlas page costs `2 × pageSize² × 4` bytes (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`), visible in `stats.shadowBytes`, `shadowViewsUpdated`, `shadowStaticRenders`, and `shadowCacheHitRate`.

On WebGL 2 a view uses the cache only while drawing its still casters costs more than copying its tile: about 580,000 triangles for a 1024 tile, each draw call counting as 2,000.

It decides when it is first drawn, again after an edit changes casters and when its shadow slot moves to another light. A camera that moves does not change the decision.

The second atlas is made when the first view passes, and is kept until the scene is destroyed, also when no mover is left. Statics whose casting vertex hook can read the time count as movers. A driver that refuses the depth copy draws the still casters every time, and a development build warns once.

## Clustered lighting (many lights)

With fewer than 12 local lights, fragments walk the light list directly (`flat`). At 12 or more local lights, `lightCulling: 'auto'` switches to a `16 × 9 × 24` screen-space depth grid built on the CPU with zero allocations and bit-identical output. You can override this at build time via `SceneOptions.lightCulling` or live via `scene.lightCulling = 'flat' | 'clustered' | 'auto'` (switching to `'clustered'` requires `lightCulling: 'clustered'` or `maxLights >= 12` at scene build). If too many overlapping lights near the camera fill the cluster index buffer (`stats.clusterOverflow > 0`), the renderer drops back to flat shading for 30 frames.

On WebGL 2 the grid lies in the light table and takes no texture unit. It loads only for a scene that asks with `'clustered'`, or whose named `maxLights` or content lights are 12 or more. The default light capacity alone does not load it. With a `maxLights` above 4,095 every lamp is walked.

Try `examples/viewer/index.html` with `?scene=shadows`, `?scene=sun`, `?scene=daylight` (the city of `sun` under a hemisphere, with no fill light and no environment), or `?scene=lights500` (useful flags: `shadows=0`, `shadowcache=0`, `shadowdebug=live|cache`, `lights=N`, `cluster=flat|clustered|auto`; on any scene, `env=0` turns the environment off and `ambient=I&ambientsky=r,g,b&ambientground=r,g,b&ambientdir=x,y,z` sets the hemisphere).

See [Diffuse global illumination](global-illumination.md) for reflected light in a world-space probe grid.
