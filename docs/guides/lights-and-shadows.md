# Lights and shadows

Pass your initial lights in `SceneContent.lights`, then move them or adjust layer brightness per frame without allocating anything.

## Light types

| `kind` | Key fields | Falloff |
| --- | --- | --- |
| `'point'` | `position`, `color`, `intensity`, `range` | `color × intensity × (1 - (d / range)⁴)² / max(d², 1e-4)` (zero at `range`) |
| `'spot'` | Point fields + `direction` (pointing away from light), `innerAngle`, `outerAngle` | Point falloff × smooth cone (`outerAngle` default `45°`, `innerAngle` default `0.8 × outer`, half-angles in radians) |
| `'directional'` | `direction` (direction light travels), `color`, `intensity` | None (`position` and `range` are required by the type and ignored) |

Light colors are linear RGB. Up to 3 directional lights shade a scene, and the first shadowed directional light receives cascades. Set `SceneOptions.maxLights` (default `max(64, content.lights.length)`) at scene build if you plan to add lights later via `scene.setLight`.

```ts
import type { LightDesc } from 'zorzajs';

const sun: LightDesc = {
  kind: 'directional',
  position: [0, 0, 0],
  range: 0,
  direction: [-0.45, -0.72, -0.53],
  color: [1, 0.95, 0.85],
  intensity: 3,
  layer: 0,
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

// Per frame, zero allocations:
scene.setLightPosition(1, x, 4, z);
scene.setLayerIntensity(1, 0.85 + 0.15 * Math.sin(time * 23)); // flicker layer 1
```

## Layers and channels

Every light belongs to one of 8 **layers** (`0–7`). Calling `scene.setLayerIntensity(layer, value)` scales every light in that layer with a single float per frame, which is ideal for flickering lamps, switching rooms off, or blending day and night.

**Channels** (`LightDesc.channels` and `SpawnOptions.lightMask` / `StaticInstanceDesc.lightMask`) are bitmasks with all bits set by default. A light affects an instance only when their masks share a bit, so you can keep a room's lamp from bleeding through walls or isolate a character's rim light.

## Shadows

Turn shadows on with `castShadows: true` and an optional `shadow` (`ShadowDesc`) on a light.

| Tier | Atlas page size | Max shadowed spot/point lights | Max directional cascades |
| --- | ---: | ---: | ---: |
| `low` | none | 0 | 0 |
| `medium` | 512 | 2 | 2 |
| `high` | 1024 | 4 | 4 |
| `ultra` | 2048 | 4 | 4 |

Shadow views are handed out **at `createScene`** in light-array order, up to 32 views total (1 per spot, 6 per point, 1 per directional cascade). You can toggle `castShadows` off and on later with `setLight`, but you can't grant shadows to a light that didn't ask for them at build time or change a shadowed light's `kind`.

| `ShadowDesc` field | Default | Meaning |
| --- | --- | --- |
| `resolution` | `1` (spot/cascade), `0.5` (point face) | Fraction of the tier's atlas page in `(0, 1]`, rounded down to a power of two (`0.5` uses a quarter of the memory). |
| `normalBias` | `1.5` | Surface-normal offset in shadow texels (fights slope acne). |
| `depthBias` | `0.5` | Toward-light offset in texels (too high detaches contact shadows). |
| `near` | `0.05` | Spot/point near plane in meters. |
| `moveThreshold` | `0` | Spot/point travel distance in meters before static casters re-render. |
| `cascades` | `4` (capped by tier) | Directional cascade count (`1–4`). |
| `distance` | `60` | Directional max shadow distance in meters (fades out at the end). |
| `split` | `0.75` | Cascade split distribution (`0` uniform, `1` logarithmic). |
| `blend` | `0.15` | Cross-fade fraction between adjacent cascades. |

Static and dynamic instances cast shadows unless `castShadows: false`. `mask` materials alpha-test, while `blend` and `additive` never cast. Casters draw both faces so thin single-sided walls still block light. Filtering uses 9-tap 5×5 tent PCF with texel-snapped cascades to stop shimmering when the camera moves.

### Static shadow cache

Zorza keeps a second shadow atlas just for static casters. A view re-renders static depth only when its light moves past `moveThreshold` or a cascade re-fits, and skips the shadow pass altogether when neither statics nor dynamic casters inside its volume changed.

Set `moveThreshold` (say `0.2` m) on gently swaying lamps so they don't blow the cache every frame. Writing unchanged values via `setTransform` doesn't invalidate shadows. Each atlas page costs `2 × pageSize² × 4` bytes (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`), visible in `stats.shadowBytes`, `shadowViewsUpdated`, `shadowStaticRenders`, and `shadowCacheHitRate`.

## Clustered lighting (many lights)

With fewer than 12 local lights, fragments walk the light list directly (`flat`). At 12 or more local lights, `lightCulling: 'auto'` switches to a `16 × 9 × 24` screen-space depth grid built on the CPU with zero allocations and bit-identical output. You can override this at build time via `SceneOptions.lightCulling` or live via `scene.lightCulling = 'flat' | 'clustered' | 'auto'` (switching to `'clustered'` requires `lightCulling: 'clustered'` or `maxLights >= 12` at scene build). If too many overlapping lights near the camera fill the cluster index buffer (`stats.clusterOverflow > 0`), the renderer drops back to flat shading for 30 frames.

Try `examples/viewer/index.html` with `?scene=shadows`, `?scene=sun`, or `?scene=lights500` (useful flags: `shadows=0`, `shadowcache=0`, `shadowdebug=live|cache`, `lights=N`, `cluster=flat|clustered|auto`).
