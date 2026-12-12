# Diffuse global illumination

> [!WARNING]
> Diffuse GI is experimental in 0.7.0. It ships outside the release's milestones, and its update cost has not qualified against a matched-quality alternative on the release machine. `zorzajs/gi` and `irradianceGrid` may change in a later minor release. A scene without `irradianceGrid` is unaffected. [Release status](../../development/status-0.7.0.md)

Import `createDiffuseGi` from `zorzajs/gi`. The producer runs in a browser, worker or Node without an engine or graphics device. Pass the resulting `grid` to an engine scene as `irradianceGrid`.

## Scene data and transport

- Use indexed opaque triangles with consistent counter-clockwise front faces and one constant linear RGB Lambert albedo per mesh. Optional emission specifies linear outgoing radiance. Backfaces occlude and contribute light when `doubleSided` is enabled. Give an opaque plane physical thickness where both sides need distinct materials.
- The producer traces probe-to-surface visibility, then traces separate visibility to each contributing direct light. The hit's outgoing radiance toward the probe is the engine's dielectric diffuse lobe, direct irradiance times `(1 − 0.04)(1 − (1 − V·H)^5) × albedo / π` with V pointing back to the probe and H halfway between V and the light, plus emission. The 0.04 is the glTF dielectric's F0, and the Schlick term removes at most about 0.2% under overhead light and a few percent at grazing light, so a surface sends the same diffuse light into the grid as the renderer draws for a camera at the probe. Point lights use inverse-square falloff with a close-distance regularization at 0.01 world units. A finite range fades by `(1 - (distance/range)^4)^2`. Directional light intensity is irradiance at perpendicular incidence.
- An axis-aligned probe grid includes the endpoints of its bounds. Each probe samples deterministic spherical directions with cosine weights for its six lobes. Normalization preserves constant incoming radiance in the E/π convention. Misses contribute black and a distance of `maxRayDistance`. The visibility payload also records the mean squared first-hit distance. Both moments use distances normalized by `maxRayDistance`.
- Put probes on the lit side of a wall. A ray that starts on a face and points into it hits at zero distance. A ray that leaves the face passes through the origin. The producer traces the original grid coordinates. For vertex positions supplied as `Float32Array`, it also checks whether rounding the local origin to the vertex precision places it on the triangle. Changing the grid spacing no longer changes the thickness of a region treated as coplanar.
- Rigid translations and rotations reuse each mesh's local-space BVH. Geometry and diffuse materials are copied at setup. Scaling, deformation, textures, transparency, specular transport, environment transport and additional indirect bounces are outside this solve.

The grid uses two to 32 probes along each axis and at most 4,096 in total, the same limit as the receiver. The producer accepts 16 to 1,024 rays per probe, up to 64 meshes with 32,768 triangles in total, and 32 direct lights. A 64-ray grid is the default. Each ray can add one shadow query per eligible light, so direct lighting adds CPU cost even when the probe count stays fixed.

## Updating

```ts
import { createDiffuseGi } from 'zorzajs/gi';

const gi = createDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });

// Made once: the update record and an upload descriptor over the producer's whole arrays.
const solved = { start: 0, count: 0, complete: false, rays: 0 };
const upload = { irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, firstProbe: 0, probeCount: 0 };

// When a rigid occluder moves, update a bounded number of probes each frame.
gi.setMeshTransform(0, nextPosition, nextRotation);
gi.update(4, solved);
if (solved.count > 0) {
  upload.firstProbe = solved.start;
  upload.probeCount = solved.count;
  scene.updateIrradianceGrid(upload);
}
```

`setLight(index, light)` and `setMeshTransform` invalidate the grid without resetting the scan cursor. New values publish one contiguous range at a time, and untouched probes retain the last solve until their turn. `update()` defaults to eight probes and reports the range, completion, and total ray queries.

The producer keeps every probe ray's primary hit, 4 bytes per ray allocated at creation (`probes × raysPerProbe × 4`: 351 KiB for 702 probes at 128 rays, 16 MiB at the 4,096-probe, 1,024-ray limit), plus 16 poses per mesh. After `setLight`, a probe re-runs only the lighting of its cached hits: its shadow rays and the shading. After `setMeshTransform`, a probe traces again only the rays that hit the moved mesh; rays that hit a mesh earlier in the scene list than the moved one when the moved mesh's root box at its new pose meets the ray before that hit; and misses or hits on a later mesh when the box at either the old or the new pose meets the ray out to `maxRayDistance`. Every other cached hit is the hit a fresh trace finds, so an incremental grid keeps the bits of a fresh `bake()` with the same poses and lights. A probe whose last solve is more than 16 moves of some mesh old traces all its rays, and setting an unchanged pose re-queues probes without invalidating hits. `rays` counts only the traced queries. A moving scene may contain probes from several recent updates. `bake()` computes a coherent full solve at the current pose. Use a higher ray count for an offline comparison and hold poses fixed until the update completes when measuring convergence.

`update(maxProbes)` without a second argument returns a new result snapshot, a convenience that allocates. A frame loop passes a record made once, as above, and `gi.update(maxProbes, out)` fills and returns it. `setMeshTransform`, `setLight` with an existing light object and `update` with a record allocate nothing per call, and neither does a ranged grid upload: with `probeCount`, `scene.updateIrradianceGrid` reads `firstProbe … firstProbe + probeCount − 1` directly from whole-grid `irradiance` and `visibility` arrays, so one descriptor serves every frame. Without `probeCount` the arrays hold exactly the replaced probes, for example `subarray` views.

The producer owns its probe arrays and reuses them across updates. Scene grid updates copy complete probe records. Destroy the scene to release receiver resources and let the standalone producer become unreachable when its scene data is no longer needed.

## Rendering the grid

`SceneOptions.irradianceGrid` copies the input grid into scene-owned storage during scene creation. The receiver accepts two to 32 probes per axis and up to 4,096 probes. It also accepts precomputed irradiance in the same layout as the runtime producer. Probes are ordered with X changing fastest. Each probe holds 18 linear RGB floats in six lobes ordered +X, −X, +Y, −Y, +Z, −Z. Optional visibility uses mean distance and mean squared distance per lobe, divided by `maxRayDistance` and its square respectively.

Stock opaque and masked PBR materials sample the grid with their shading normals. The resulting term contributes to diffuse light, so metallic and unlit surfaces receive no diffuse GI. Existing direct light, ambient light, and specular reflections retain their own paths. An instance with a baked lightmap uses its baked diffuse response. Outside the grid the added light is zero. Custom material shaders, hooks, impostors, glass and blended materials keep their existing shading.

The receiver uses the eight surrounding probes. A probe behind the surface's unperturbed normal loses weight over a transition of one tenth of the shortest grid spacing. Recorded distances can further reduce a corner's weight when they indicate an obstruction. The shader divides by the visible weight with a denominator floor of one eighth. Credible visible corners retain constant-field energy in a partially occluded cell, while a cell with no credible view of any corner fades out. Six directional moments approximate visibility and can miss fine occluders. Use enough probes to sample both sides of important partitions.

`scene.irradianceGridCaps` exposes support status, probe count, visibility mode, resident bytes and cumulative uploaded bytes. A missing or destroyed grid reports `null`. If a backend cannot fit the requested grid or its stock programs, the scene keeps its ordinary lighting and the caps report `supported: false` with a reason. Updates to a missing, destroyed or unsupported grid throw. `scene.updateIrradianceGrid` validates the complete range before changing stored values and copies the input synchronously. An update starts at `firstProbe` (0 by default), uses complete probes, and includes visibility whenever the grid was created with it. With `probeCount`, both arrays must hold the whole grid and only the named range is validated and copied. Bounds, dimensions and visibility mode stay fixed for the lifetime of the scene.
