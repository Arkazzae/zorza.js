# Lights and shadows

Configure point, spot, and directional lights, control groups with layers and channels, tune shadow maps and static shadow caching, and scale to hundreds of local lights with clustering.

## Light types

Put initial lights in `SceneContent.lights` (`LightDesc[]`) and update them allocation-free at runtime with `setLight`, `setLightPosition`, and `setLightDirection`.

| `kind` | Key fields | Falloff |
| --- | --- | --- |
| `'point'` | `position`, `color`, `intensity`, `range` | `color × intensity × (1 - (d / range)⁴)² / max(d², 1e-4)` (zero at `range`) |
| `'spot'` | Point fields + `direction` (pointing away from light), `innerAngle`, `outerAngle` | Point falloff × smooth cone (`outerAngle` default `45°`, `innerAngle` default `0.8 × outer`, half-angles in radians) |
| `'directional'` | `direction` (direction light travels), `color`, `intensity` | None (`position` and `range` are required by the type and ignored) |

- `color` is linear RGB. A scene supports up to 3 directional lights for shading; the first shadowed directional light gets cascades.
- Size `SceneOptions.maxLights` (default `max(64, content.lights.length)`) at scene build.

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

- **Layers (`0–7`):** Every light belongs to one layer. `scene.setLayerIntensity(layer, value)` scales all lights in that layer with a single float per frame (ideal for flickers, room switches, or day/night mixes).
- **Channels (`channels` & `lightMask`):** Bitmasks (default all bits set). A light illuminates an instance only when `(light.channels & instance.lightMask) !== 0`. Use channels to keep interior lights from bleeding across rooms or to isolate character rim lights.

## Shadows

Enable with `castShadows: true` and an optional `shadow` (`ShadowDesc`) on a light.

| Tier | Atlas page size | Max shadowed spot/point lights | Max directional cascades |
| --- | ---: | ---: | ---: |
| `low` | none | 0 | 0 |
| `medium` | 512 | 2 | 2 |
| `high` | 1024 | 4 | 4 |
| `ultra` | 2048 | 4 | 4 |

Shadow views are assigned **at `createScene`** in light-array order (up to 32 total views: 1 per spot, 6 per point, 1 per directional cascade). You can toggle `castShadows` off and on via `setLight`, but you cannot grant shadows to a light that lacked them at build time or change a shadowed light's `kind`.

### `ShadowDesc` options

| Field | Default | Meaning |
| --- | --- | --- |
| `resolution` | `1` (spot/cascade), `0.5` (point cube face) | Fraction of the tier's atlas page in `(0, 1]`, rounded down to a power of two (`0.5` uses 1/4 memory). |
| `normalBias` | `1.5` | Surface-normal offset in shadow texels (reduces slope acne). |
| `depthBias` | `0.5` | Toward-light offset in texels (too high causes peter-panning). |
| `near` | `0.05` | Spot/point near plane in meters. |
| `moveThreshold` | `0` | Spot/point travel distance in meters before static casters re-render. |
| `cascades` | `4` (capped by tier) | Directional cascade count (`1–4`). |
| `distance` | `60` | Directional max shadow distance in meters (fades out at end). |
| `split` | `0.75` | Cascade split distribution (`0` uniform, `1` logarithmic). |
| `blend` | `0.15` | Cross-fade fraction between adjacent cascades. |

**Casting rules:** Static and dynamic instances cast by default (`castShadows: false` opts out). `mask` materials alpha-test; `blend` and `additive` never cast; casters draw both faces so thin single-sided walls block light. Filtering uses 9-tap 5×5 tent PCF with texel-snapped cascades.

### Static shadow cache

A second shadow atlas caches static caster depth. Each view re-renders statics only when the light moves past `moveThreshold` or a cascade re-fits, and skips the entire pass when neither statics nor dynamic casters inside its volume changed.

- Set `moveThreshold` (for example `0.2` m) on gently swaying lamps so they do not defeat the static cache every frame.
- Writing unchanged transforms via `setTransform` does not invalidate shadows.
- Memory is `2 × pageSize² × 4` bytes per atlas page (`8 MiB/page` on `high`, `32 MiB/page` on `ultra`). Watch `stats.shadowBytes`, `shadowViewsUpdated`, `shadowStaticRenders`, and `shadowCacheHitRate`.

## Clustered lighting (many lights)

| `SceneOptions.lightCulling` | Behavior |
| --- | --- |
| `'auto'` (default) | Flat light loop below 12 local lights; `16 × 9 × 24` clustered grid at `≥ 12` local lights |
| `'flat'` | Always walk the full light list |
| `'clustered'` | Always use the clustered grid (requires `lightCulling: 'clustered'` or `maxLights >= 12` at build) |

Cluster assignment runs allocation-free on the CPU and matches the flat loop bit-for-bit. Toggle at runtime via `scene.lightCulling`. If many overlapping lights near the camera fill the cluster index list (`stats.clusterOverflow > 0`), the frame falls back to the flat loop for 30 frames.

## Viewer scenes

Try `examples/viewer/index.html` with `?scene=shadows`, `?scene=sun`, or `?scene=lights500`. Debug parameters: `shadows=0`, `shadowcache=0`, `shadowdebug=live|cache`, `lights=N`, `cluster=flat|clustered|auto`.
