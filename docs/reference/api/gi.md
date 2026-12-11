# Diffuse global illumination

Import `createDiffuseGi` from `zorzajs/gi`. The producer runs in a browser, worker or Node without an engine or graphics device. Pass the resulting `grid` to an engine scene as `irradianceGrid`.

## Scene data and transport

- Use indexed opaque triangles with consistent counter-clockwise front faces and one constant linear RGB Lambert albedo per mesh. Optional emission specifies linear outgoing radiance. Backfaces occlude and contribute light when `doubleSided` is enabled. Give an opaque plane physical thickness where both sides need distinct materials.
- The producer traces probe-to-surface visibility, then traces separate visibility to each contributing direct light. The hit's outgoing Lambert radiance is direct irradiance times albedo divided by π, plus emission. Point lights use inverse-square falloff with a close-distance regularization at 0.01 world units. A finite range fades by `(1 - (distance/range)^4)^2`. Directional light intensity is irradiance at perpendicular incidence.
- An axis-aligned probe grid includes the endpoints of its bounds. Each probe samples deterministic spherical directions with cosine weights for its six lobes. Normalization preserves constant incoming radiance in the E/π convention. Misses contribute black and a distance of `maxRayDistance`. The visibility payload also records the mean squared first-hit distance, with both moments normalized to that distance.
- Rigid translations and rotations reuse each mesh's local-space BVH. Geometry and diffuse materials are copied at setup. Scaling, deformation, textures, transparency, specular transport, environment transport and additional indirect bounces are outside this solve.

The grid uses two to 32 probes along each axis and at most 2,048 in total. The producer accepts 16 to 1,024 rays per probe, up to 64 meshes with 32,768 triangles in total, and 32 direct lights. A 64-ray grid is the default. Each ray can add one shadow query per eligible light, so direct lighting adds CPU cost even when the probe count stays fixed.

## Updating

```ts
import { createDiffuseGi } from 'zorzajs/gi';

const gi = createDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });

// When a rigid occluder moves, update a bounded number of probes each frame.
gi.setMeshTransform(0, nextPosition, nextRotation);
const { start, count } = gi.update(4);
if (count) {
  scene.updateIrradianceGrid({
    firstProbe: start,
    irradiance: gi.grid.irradiance.subarray(start * 18, (start + count) * 18),
    visibility: gi.grid.visibility.subarray(start * 12, (start + count) * 12),
  });
}
```

`setLight(index, light)` and `setMeshTransform` invalidate the grid without resetting the scan cursor. New values publish one contiguous range at a time, and untouched probes retain the last solve until their turn. `update()` defaults to eight probes and reports the range, completion, and total ray queries. A moving scene may contain probes from several recent updates. `bake()` computes a coherent full solve at the current pose. Use a higher ray count for an offline comparison and hold poses fixed until the update completes when measuring convergence.

The producer owns its probe arrays and reuses them across updates. Scene grid updates copy complete probe records. Destroy the scene to release receiver resources and let the standalone producer become unreachable when its scene data is no longer needed.
