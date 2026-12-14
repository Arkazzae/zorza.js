# Diffuse global illumination

> [!WARNING]
> Diffuse GI remains experimental. The 0.7.2 candidate adds opt-in spatial updates for rigid proxies. Matched-quality update cost remains unqualified on the release machine. `zorzajs/gi` and `irradianceGrid` may change in a later minor release. A scene without `irradianceGrid` is unaffected. [Release status](../../development/status-0.7.0.md)

Import `createDiffuseGi` from `zorzajs/gi`. The producer runs in a browser, worker or Node without an engine or graphics device. Pass the resulting `grid` to an engine scene as `irradianceGrid`.

## Scene data and transport

- Use indexed opaque triangles with consistent counter-clockwise front faces and one constant linear RGB Lambert albedo per mesh. Optional emission specifies linear outgoing radiance. Backfaces occlude and contribute light when `doubleSided` is enabled. Give an opaque plane physical thickness where both sides need distinct materials.
- The producer traces probe-to-surface visibility, then traces separate visibility to each contributing direct light. The hit's outgoing radiance toward the probe is the engine's dielectric diffuse lobe, direct irradiance times `(1 − 0.04)(1 − (1 − V·H)^5) × albedo / π` with V pointing back to the probe and H halfway between V and the light, plus emission. The 0.04 is the glTF dielectric's F0, and the Schlick term removes at most about 0.2% under overhead light and a few percent at grazing light, so a surface sends the same diffuse light into the grid as the renderer draws for a camera at the probe. Point lights use inverse-square falloff with a close-distance regularization at 0.01 world units. A finite range fades by `(1 - (distance/range)^4)^2`. Directional light intensity is irradiance at perpendicular incidence.
- An axis-aligned probe grid includes the endpoints of its bounds. Each probe samples deterministic spherical directions with cosine weights for its six lobes. Normalization preserves constant incoming radiance in the E/π convention. A ray that finds no surface within `maxRayDistance` leaves the scene: it contributes the `sky` radiance, one linear RGB value for every direction (black by default), and a distance of `maxRayDistance`. Set `maxRayDistance` beyond the largest enclosed space, or rays inside it read the sky. The visibility payload also records the mean squared first-hit distance. Both moments use distances normalized by `maxRayDistance`.
- Put probes on the lit side of a wall. A ray that starts on a face and points into it hits at zero distance. A ray that leaves the face passes through the origin. The producer traces the original grid coordinates. For vertex positions supplied as `Float32Array`, it also checks whether rounding the local origin to the vertex precision places it on the triangle. Changing the grid spacing no longer changes the thickness of a region treated as coplanar.
- Rigid translations and rotations reuse each mesh's local-space BVH. Geometry and diffuse materials are copied at setup. Scaling, deformation, textures, transparency, specular transport, a sky that varies with direction and additional indirect bounces are outside this solve.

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

`setLight(index, light)`, `setSky(radiance)` and `setMeshTransform` invalidate the grid without resetting the scan cursor. New values publish one contiguous range at a time, and untouched probes retain the last solve until their turn. `update()` defaults to eight probes and reports the range, completion, and total ray queries.

The producer keeps every probe ray's primary hit, 4 bytes per ray allocated at creation (`probes × raysPerProbe × 4`: 351 KiB for 702 probes at 128 rays, 16 MiB at the 4,096-probe, 1,024-ray limit), plus 16 poses per mesh. After `setLight` or `setSky`, a probe re-runs only the lighting of its cached hits and misses: its shadow rays and the shading. After `setMeshTransform`, a probe traces again only the rays that hit the moved mesh; rays that hit a mesh earlier in the scene list than the moved one when the moved mesh's root box at its new pose meets the ray before that hit; and misses or hits on a later mesh when the box at either the old or the new pose meets the ray out to `maxRayDistance`. Every other cached hit is the hit a fresh trace finds, so an incremental grid keeps the bits of a fresh `bake()` with the same poses and lights. A probe whose last solve is more than 16 moves of some mesh old traces all its rays, and setting an unchanged pose re-queues probes without invalidating hits. `rays` counts only the traced queries. A moving scene may contain probes from several recent updates. `bake()` computes a coherent full solve at the current pose. Use a higher ray count for an offline comparison and hold poses fixed until the update completes when measuring convergence.

`update(maxProbes)` without a second argument returns a new result snapshot, a convenience that allocates. A frame loop passes a record made once, as above, and `gi.update(maxProbes, out)` fills and returns it. `setMeshTransform`, `setLight` with an existing light object, `setSky` and `update` with a record allocate nothing per call, and neither does a ranged grid upload: with `probeCount`, `scene.updateIrradianceGrid` reads `firstProbe … firstProbe + probeCount − 1` directly from whole-grid `irradiance` and `visibility` arrays, so one descriptor serves every frame. Without `probeCount` the arrays hold exactly the replaced probes, for example `subarray` views.

The producer owns its probe arrays and reuses them across updates. Scene grid updates copy complete probe records. Destroy the scene to release receiver resources and let the standalone producer become unreachable when its scene data is no longer needed.

## Spatial updates

Use `createDynamicDiffuseGi` to skip probes outside a change's influence. It accepts the same rigid proxy and adds one option, `stale`. The ordinary producer above keeps its existing schedule and single upload range.

```ts
import { createDynamicDiffuseGi } from 'zorzajs/gi';

const gi = createDynamicDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights, stale: 'dark' });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });
const upload = { firstProbe: 0, probeCount: 0, irradiance: gi.grid.irradiance, visibility: gi.grid.visibility };

function tick() {
  if (!scene.irradianceGridCaps?.supported) return;
  // Call gi.setMeshTransform or gi.setLight before this step when the proxy changes.
  const step = gi.update(8);
  for (let r = 0; r < step.rangeCount; r++) {
    upload.firstProbe = step.starts[r];
    upload.probeCount = step.counts[r];
    scene.updateIrradianceGrid(upload);
  }
}
```

Each solved probe stores world bounds for its primary and shadow rays and separate bounds for diffuse bounce points. Only a mesh can block a shadow ray, so the bounds end where the ray leaves the scene box, the box around every pose any mesh has held. A directional light's shadow rays therefore stay as local as the scene's height allows, and under a low sun one moving mesh re-queues only the probes near it. A moving mesh invalidates paths intersecting its old or new world box, including shadows beyond `maxRayDistance`. A mesh placed outside the scene box grows it, and each face that grows re-queues every probe with a shadow ray cut at that face: lifting a mesh above the scene re-queues every sunlit probe once, while sinking one below the ground re-queues none of them. The box never shrinks, so after a tall or distant pose the recorded shadow paths stay longer. A changed point light tests its old and new ranges against the bounce points. A changed sky re-queues only the probes with a ray that left the scene. Directional and unlimited lights can affect every probe with a diffuse hit. Unchanged poses and lights leave the schedule alone. These conservative boxes can invalidate the entire grid. Storage grows by about 100 bytes per probe. Each change scans the probe bounds and each update scans the upload flags.

- `isProbeValid(index)` is false before a probe's first solve and while it needs a refresh. `pendingProbes` counts those probes. Updates cycle through them so new changes cannot starve the end of the field.
- `stale: 'keep'` (default) retains the previous solve. `'dark'` immediately zeros stale irradiance in the producer. Visibility moments stay in place until the next solve. This suppresses stale light, at the cost of temporary darkening because the receiver keeps those corners in the interpolation weights.
- `update(maxProbes)` solves at most that many probes (default eight). `count` counts solves, `rays` counts queries and `complete` means no probes remain pending. A solve budget bounds neither CPU time nor upload bytes. `changed` counts the distinct probes to upload, including blackouts. Use `update(0)` to submit blackouts without tracing. A blackout and solve in the same step require just one upload for that probe.
- The result and both range arrays are reused. Upload all reported ranges before the next update, even when `count` is zero. For a regional grid supply its `gridId` too. A full `bake()` clears pending ranges. Upload the entire grid when replacing a live field this way.

## Rendering the grid

`SceneOptions.irradianceGrid` copies the input grid into scene-owned storage during scene creation. The receiver accepts two to 32 probes per axis and up to 4,096 probes. It also accepts precomputed irradiance in the same layout as the runtime producer. Probes are ordered with X changing fastest. Each probe holds 18 linear RGB floats in six lobes ordered +X, −X, +Y, −Y, +Z, −Z. Optional visibility uses mean distance and mean squared distance per lobe, divided by `maxRayDistance` and its square respectively.

Stock opaque and masked PBR materials sample the grid with their shading normals. The resulting term contributes to diffuse light, so metallic and unlit surfaces receive no diffuse GI. Existing direct light, ambient light, and specular reflections retain their own paths, so a sky given to both the producer and the scene's ambient hemisphere counts twice. An instance with a baked lightmap uses its baked diffuse response. Outside the grid the added light is zero. Custom material shaders, impostors, glass and blended materials keep their existing shading.

A lit opaque or masked hook can opt in on WebGPU and WebGL 2. Set `receiveIrradianceGrid: true` on its descriptor. The receiver runs once after surface evaluation, selects lobes with the resulting shading normal and tests visibility with the unperturbed normal. The same metallic, occlusion and lightmap rules apply. The flag defaults to false. Leave it off for a hook that already supplies its own indirect light through emissive.

```ts
const hook = {
  name: 'stone',
  receiveIrradianceGrid: true,
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }',
};
// Materials with hook: 'stone' now share the stock receiver.
const scene = await engine.createScene(content, { hooks: [hook], irradianceGrid: gi.bake() });
```

The receiver uses the eight surrounding probes. A probe behind the surface's unperturbed normal loses weight over a transition of one tenth of the shortest grid spacing. Recorded distances can further reduce a corner's weight when they indicate an obstruction. The shader divides by the visible weight with a denominator floor of one eighth. Credible visible corners retain constant-field energy in a partially occluded cell, while a cell with no credible view of any corner fades out. Six directional moments approximate visibility and can miss fine occluders. Use enough probes to sample both sides of important partitions.

`scene.irradianceGridCaps` exposes support status, probe count, visibility mode, resident bytes and cumulative uploaded bytes. A missing or destroyed grid reports `null`. If a backend cannot fit the requested grid or its stock programs, the scene keeps its ordinary lighting and the caps report `supported: false` with a reason. Updates to a missing, destroyed or unsupported grid throw. `scene.updateIrradianceGrid` validates the complete range before changing stored values and copies the input synchronously. An update starts at `firstProbe` (0 by default), uses complete probes, and includes visibility whenever the grid was created with it. With `probeCount`, both arrays must hold the whole grid and only the named range is validated and copied. Bounds, dimensions and visibility mode stay fixed for the lifetime of the scene.

## Overlapping regions

A single grid retains its original layout and full strength up to its boundary. To fade at the edges or join regions, supply a set of one to four grids. Each keeps its own bounds, dimensions, optional visibility and 4,096-probe limit. Give each a unique nonempty string ID and a positive `fade` in world units. The optional relative `weight` ranges from 0 to 1 and defaults to 1.

```ts
const scene = await engine.createScene(content, { irradianceGrid: { grids: [
  { ...valley.bake(), id: 'valley', fade: 2, weight: 0.5 },
  { ...islands.bake(), id: 'islands', fade: 1 },
] } });
if (scene.irradianceGridCaps?.supported) {
  // Probe indices and whole-array payloads belong to the named region.
  scene.updateIrradianceGrid({ gridId: 'islands', firstProbe: 0, probeCount: 4,
    irradiance: islands.grid.irradiance, visibility: islands.grid.visibility });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0 });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0.5 });
}
```

For each enabled grid, coverage is `smoothstep(0, fade, distanceToNearestFace)` inside and zero outside. The receiver averages the regions by `coverage × weight` then multiplies by the sum of coverages capped at one. Where only one grid contributes, every positive weight yields the same intensity. For a seam between parallel faces, allow at least the larger fade width of overlap to keep constant irradiance across the join. Narrower overlaps or corners can dim. Outside all regions the result is zero. Setting a weight to zero disables the region with one 16-byte upload and keeps its probes for later. Update weights and probe ranges in separate calls.

The allocation uses 64 bytes per grid plus 128 bytes per probe, with another 16 bytes per grid for a set. WebGPU uses one storage buffer. WebGL 2 uses one RGBA32F texture rounded up to 4,096-byte rows and one fragment sampler, including for hooked materials. Check `byteLimit`, `requestedGrids`, `supportedGrids` (the leading grids fitting the allocation), `allocatedGrids` and `activeGrids` (allocated with nonzero weight). `probes` counts all requested probes and `visibility` reports whether any member has moments. An oversized set or a sampler shortage disables the whole receiver and reports a reason.

For an offline path see the [versioned bake example and measured controls](../../../bench/gi/README.md#weighted-grids-and-reusable-bakes). The example stays separate from the asset pack. A loaded bake retains the illumination of its source until you update the probes or load a replacement.
