# Diffuse global illumination

The producer computes diffuse lighting on the CPU in a browser, worker or Node.

```ts
import { createDiffuseGi } from 'zorzajs/gi';

const gi = createDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });
```

## Scene data and transport

- Use indexed opaque triangles with consistent counter-clockwise front faces and one constant linear RGB Lambert albedo per mesh. Optional emission specifies linear outgoing radiance, and `setMeshEmission(index, emission)` replaces it later. Backfaces occlude and contribute light when `doubleSided` is enabled. Give an opaque plane physical thickness where both sides need distinct materials.
- For each hit, the producer traces shadows toward each contributing light. It multiplies direct irradiance by `(1 − 0.04)(1 − (1 − V·H)^5) × albedo / π` and adds emission. V points toward the probe, H bisects V and the light direction, and 0.04 is the glTF dielectric F0.
- Spotlights (`kind: 'spot'`) use a position and an outward `direction`. Set `innerAngle` and `outerAngle` to cone half-angles in radians. The intensity follows the renderer's squared cosine ramp. A shadow ray blocks the reflected contribution behind opaque geometry. Moving a finite cone invalidates probes in range of the old or new pose.
- Point lights use inverse-square falloff with a minimum distance of 0.01 world units. A finite range fades by `(1 - (distance/range)^4)^2`. Directional light intensity is irradiance at perpendicular incidence.
- The grid includes both endpoints on each axis. Probes sample deterministic spherical directions with cosine weights for six lobes. Normalization preserves constant incoming radiance in the E/π convention.
- Rays that miss within `maxRayDistance` sample `sky` (black by default) at that distance. Supply one linear RGB triplet for a constant sky, or six consecutive triplets in world order +X, −X, +Y, −Y, +Z, −Z. A ray selects one triplet per axis by sign and weights it by the squared direction component. Both forms work with `setSky`, including on workers. Set the distance beyond the largest enclosed space to avoid sampling the sky indoors.
- Passing `sky`, even black, sets `includesSky: true` at creation. If the scene starts dark and will light up later, pass `sky: [0, 0, 0]` at creation. Calling `setSky` leaves that flag unchanged. See [Rendering the grid](#rendering-the-grid) for the effect on ambient light.
- When most rays hit single-sided back faces, the producer tries to move the probe past its nearest back face. Each axis allows up to 0.45 grid spacings in steps of 1/254. The producer recomputes `grid.offsets` on each solve. Probes still inside geometry get zero distance moments and the receiver skips them.
- Place probes on the lit side of a wall. A ray pointing into a face from the face itself hits at zero distance. A ray pointing away escapes.
- The tracer rounds each triangle’s first vertex and two edges to float32. If rounding moves the mesh, the tracer also checks for contact at the rounded local probe position. A probe on the edge or corner of faces counts as lying on each of them, also where the rounding opens a gap between the records. At shared edges or coplanar faces, rounding can still change which face a ray hits first.
- Rigid translations and rotations reuse each mesh's bounding volume hierarchy, built once in its own space; a move rebuilds only the small tree over the meshes' placed boxes. Geometry and diffuse materials are copied at setup. Scaling, deformation, textures, transparency and specular transport are outside this solve. Further bounces are optional, see [Bounced light](#bounced-light).

Use 2 to 32 probes per axis, up to 4,096 total. Each probe traces 16 to 1,024 rays (default 64). Each ray can add one shadow query per eligible light.

The producer accepts up to 64 meshes, 262,144 triangles in total and 32 direct lights. Vertex coordinates must have magnitude below 2^126.

The grid must reach every floor, wall and ceiling: end it on their faces. With solid walls it may go past them by less than half their thickness: the producer moves those probes into the room. Behind a wall that is a single face, probes stay dark and darken the wall.

Without a sky, the receiver reads zero outside the bounds. A surface outside the grid then gets no light from the grid and reflects none in later bounces. A bounce point outside a bound by less than a thousandth of the smallest probe spacing counts as on it, so rounding does not lose a wall that lies on a bound.

## From scene content

`diffuseGiMeshes(content, options?)` makes the producer's `meshes` from the `SceneContent` you pass to `createScene`.

```ts
import { createDiffuseGi, diffuseGiMeshes } from 'zorzajs/gi';

const meshes = await diffuseGiMeshes(content, { dynamic: ['door'], albedo: { glassBrick: [0.6, 0.7, 0.7] } });
const gi = createDiffuseGi({ bounds, size, maxRayDistance: 12, meshes, lights });
// The lamp's entry holds the triangles of its material that emit.
const lamp = meshes.findIndex(m => m.materials.includes(lampMaterial) && m.emission.some(c => c > 0));
gi.setMeshEmission(lamp, [4, 3.6, 3]);
gi.setMeshTransform(meshes.length - 1, doorPosition, doorRotation);
```

It resolves to an array of `DiffuseGiContentMesh`. That is a `DiffuseGiMesh` with two more fields:

- `materials`: the indices into `content.materials` of the triangles the entry holds. A material that emits can appear in two entries: one with the triangles that emit, one or more with the rest.
- `mesh`: the index into `content.meshes` of a dynamic entry, or −1 for static geometry.

Pass the array to `createDiffuseGi` or a worker producer as it is. The worker producers copy only the `DiffuseGiMesh` fields. A page that does not call `diffuseGiMeshes` does not load its code.

For scenes with detailed geometry, [worker-backed producers](#worker-backed-producers) split probe tracing across workers.

<!-- members: zorzajs/gi DiffuseGiContentOptions -->
| Option | Type | Effect |
| --- | --- | --- |
| `raysPerProbe` | `number` | Match the producer's ray count. Defaults to 64. |
| `clusterProxy` | `number \| false` | Maximum object-space error as a fraction of the mesh radius. Set to `false` for full detail. |
| `maxTriangles` | `number` | Hard total across all placements, up to 262,144. A cut over budget throws. |
| `dynamic` | `readonly string[]` | Keeps one entry per mesh name for `setMeshTransform`. Defaults to an empty list. |
| `albedo` | `Readonly<Record<string, ArrayLike<number>>>` | Overrides linear RGB by material name, each channel 0 to 1. Defaults to no overrides. |
| `onWarning` | `(message: string) => void` | Receives each warning. Defaults to `console.warn`. |

An unknown name in `dynamic` or `albedo` throws, and the error lists the valid names. An `albedo` value outside 0 to 1 throws. Content without `materials` uses one default material at index 0, as `createScene` does, and an empty list throws.

For [cluster meshes](cluster-lod.md), the default error fraction is 1/128 at 64 rays and 2⁻⁹·⁵ at 256 rays. Other ray counts keep full detail. The cut comes from the source mesh independently of the visible camera. Count each placement against `maxTriangles`, including the entries in `dynamic`. A smaller budget never relaxes the requested error.

### Geometry

The function decodes every static as the renderer does: both vertex layouts, uint16 and uint32 indices, and `baseVertex`. It places each static with its position, rotation and scale, per-axis and mirrored scale included. A mirrored placement reverses the winding. A skinned mesh takes its rest pose. A morphed mesh takes its static's `morphWeights`, else the mesh's default weights.

Triangles without area after placement are left out, in double and in float32. These are the triangles the producer would refuse or skip.

The kept triangles, dynamic entries included, count against the producer's bound of 262,144. The call throws as soon as they pass it, before it converts the rest. Pass content with fewer statics.

### Materials

Blended, additive, glass, unlit and impostor materials are left out. A masked material is left out when less than half of its area passes its `alphaCutoff`. A static's `materials` replace the submesh materials, as in the renderer.

### Colour

For `color` and `emissive`, three numbers are linear and a hex string such as `'#808000'` is sRGB. The material's `alpha` defaults to 1 and multiplies the coverage mask.

A triangle's albedo is a product of linear values, clamped to 0 to 1:

- the mean of the base colour texture over the triangle's UV area;
- `color`;
- the vertex colours;
- the static's `tint`;
- 1 − metalness, where metalness is `metallic` × the ORM texture's blue channel.

Each texture is reduced once to linear levels. Level 0 has at most 1,024 texels on its longer side: a larger image is box-filtered from its bytes. A triangle reads four points on the level where its UV area is at most four texels. A mesh painted from a palette texture keeps the colours of its cells, and a tiled floor takes the mean of the whole texture.

The function honours `uvScaleOffset`, the `colorUv` of an animated base colour and the slot placements of the ORM and emissive textures. It reads those slots through the secondary UV set when the material asks for it, and it follows the sampler's address modes. `uvBaked` is already in the stored UVs.

Emission is `emissive` × the emissive texture's mean over the triangle. Emission below 1/256 of the factor counts as none, because a compressed black texel is seldom exactly 0.

`albedo` replaces the factor, the textures and metalness of a material. Vertex colours and `tint` still apply.

### Textures

`TexturePixels` and `ImageData` are read anywhere. An `ImageBitmap`, a canvas or encoded bytes need a 2D canvas: `OffscreenCanvas`, and `createImageBitmap` for bytes. A browser or a worker has one; Node does not. Compressed textures and view targets cannot be read.

An unreadable base colour or emissive texture counts as 0.5 × its factor. The warning names the material and `options.albedo`.

### Grouping

The producer takes 64 entries with one albedo each, so the function groups triangles. It starts with one group per material. While entries are free, it splits the group whose colours differ most in two, at its widest colour channel. It splits only a group whose area-weighted variance is above 0.001.

With more groups than entries, it merges the two closest colours, weighted by area. The area-weighted mean colour of the scene stays the same. An entry's emission is the area-weighted mean of its triangles' emission.

The triangles of a material that emit keep an entry of their own. The material's other triangles join the grouping. Single-sided and double-sided triangles never share an entry. When the emitting materials, the two sidednesses and `dynamic` need more than 64 entries, the call throws.

### Dynamic meshes

Each name in `dynamic` gives one entry, and a repeated name gives one more. These entries come last, in the order given. Each holds every opaque submesh of the mesh, in the mesh's own space. A dynamic entry has one albedo and one emission, the area-weighted means of its triangles. It is double-sided when most of its area is. Statics of such a mesh still count as static geometry as well.

## Updating

```ts
import { createDiffuseGi } from 'zorzajs/gi';

const gi = createDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });

// Made once: the update record and an upload descriptor over the producer's whole arrays.
const solved = { start: 0, count: 0, complete: false, rays: 0 };
const upload = { irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, offsets: gi.grid.offsets, firstProbe: 0, probeCount: 0 };

// When a rigid occluder moves, update a bounded number of probes each frame.
gi.setMeshTransform(0, nextPosition, nextRotation);
gi.update(4, solved);
if (solved.count > 0) {
  upload.firstProbe = solved.start;
  upload.probeCount = solved.count;
  scene.updateIrradianceGrid(upload);
}
```

`setLight(index, light)`, `setSky(radiance)`, `setMeshEmission(index, emission)` and `setMeshTransform` invalidate the grid without resetting the scan cursor. The producer publishes one contiguous range at a time. Untouched probes retain their last values. `update()` defaults to eight probes and reports the range, completion, and total ray queries.

The primary hit cache uses 4 bytes per ray, up to 16 MiB at 4,096 probes and 1,024 rays per probe. The producer also stores 16 poses per mesh and about 113 bytes per triangle for tracing geometry, tree nodes and shading normals.

- After `setLight`, `setSky`, or `setMeshEmission`, probes re-run only shadow rays and shading for cached hits/misses.
- After `setMeshTransform`, probes retrace hits on the moved mesh. For earlier meshes in the list, they check the ray against the moved mesh’s new box. For misses or later hits they check both boxes out to `maxRayDistance`. After more than 16 moves since the last solve, probes retrace every ray.
- `rays` counts traced queries. Incremental grids match a fresh `bake()` bit for bit at the same poses and lights. Call `bake()` for a coherent full solve.

`update(maxProbes)` allocates a result. For allocation-free frames, reuse the record returned by `gi.update(maxProbes, out)`. The setters also avoid allocation when you reuse the light object.

With `probeCount`, `scene.updateIrradianceGrid` reads the specified range directly from whole-grid arrays without allocating. Without `probeCount`, supply only the replaced probes, for example as `subarray` views.

The producer owns its probe arrays and reuses them across updates. Scene grid updates copy complete probe records. Destroy the scene to release receiver resources and let the standalone producer become unreachable when its scene data is no longer needed.

## Spatial updates

Use `createDynamicDiffuseGi` to skip probes outside a change's influence. It accepts the same rigid proxy and adds one option, `stale`. The ordinary producer above keeps its existing schedule and single upload range.

```ts
import { createDynamicDiffuseGi } from 'zorzajs/gi';

const gi = createDynamicDiffuseGi({ bounds, size, maxRayDistance: 24, meshes, lights, stale: 'dark' });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });
const upload = { firstProbe: 0, probeCount: 0, irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, offsets: gi.grid.offsets };

function tick() {
  if (!scene.irradianceGridCaps?.supported) return;
  // Call gi.setMeshTransform, gi.setLight, gi.setSky or gi.setMeshEmission before this step when the proxy changes.
  const step = gi.update(8);
  for (let r = 0; r < step.rangeCount; r++) {
    upload.firstProbe = step.starts[r];
    upload.probeCount = step.counts[r];
    scene.updateIrradianceGrid(upload);
  }
}
```

**How invalidation bounds work.** Each solved probe stores world bounds for its primary/shadow rays and for diffuse bounce points (~110 B/probe extra storage).

- **Moving meshes** invalidate probes whose ray bounds intersect the mesh's old or new world box (including shadows past `maxRayDistance`). Shadow ray bounds clip against the scene's overall bounding box (which grows when a mesh moves outside it and never shrinks).
- **Point lights** test old and new ranges against probe bounce points; directional/unlimited lights can affect all probes with diffuse hits.
- **Sky and emission.** Sky changes re-queue only probes with a ray that escaped the scene; emission changes re-queue only probes that hit the emitting face of that mesh. Unchanged poses, lights, skies, and emissions leave the schedule untouched.

- `isProbeValid(index)` is false before a probe's first solve and while it needs a refresh. `pendingProbes` counts those probes, plus any bounce gathers still owed. Updates cycle through them so new changes cannot starve the end of the field.
- `stale: 'keep'` (default) retains the previous solve. `'dark'` immediately zeros stale irradiance in the producer. Visibility moments stay in place until the next solve. This suppresses stale light, at the cost of temporary darkening because the receiver keeps those corners in the interpolation weights.
- `update(maxProbes)` solves at most that many probes (default eight). `count` counts solves, `rays` counts queries and `complete` means no probes remain pending. A solve budget bounds neither CPU time nor upload bytes. `changed` counts the distinct probes to upload, including blackouts. Use `update(0)` to submit blackouts without tracing. A blackout and solve in the same step require just one upload for that probe.
- The result and both range arrays are reused. Upload all reported ranges before the next update, even when `count` is zero. For a regional grid supply its `gridId` too. A full `bake()` clears pending ranges. Upload the entire grid when replacing a live field this way.

## Worker-backed producers

The separate `createWorkerDiffuseGi(definition, ports, workerOptions?)` and `createWorkerDynamicDiffuseGi(definition, ports, workerOptions?)` factories keep the synchronous producer signatures intact. They return `WorkerDiffuseGi` and `WorkerDynamicDiffuseGi`. Both expose a stable `grid`, the corresponding producer's mutations and update result shape, and two asynchronous operations.

| Method | Behavior |
|---|---|
| `bake(): Promise<DiffuseGiGrid>` | Refreshes the whole grid for the current scene. Upload the entire returned grid if a receiver already exists. |
| `settle(): Promise<DiffuseGiGrid>` | Completes pending work, including bounce generations. After work completes, `update(0)` reports one full-grid range or the accumulated dynamic ranges. |
| `update(maxProbes?, out?)` | Publishes completed batches in dispatch order and queues more without waiting. Only the single-range producer takes `out`. The dynamic producer reuses its result and range arrays. |
| `dispose()` | Detaches the pool and rejects pending promises. Terminate or close the supplied workers and ports in application code. |

`DiffuseGiWorkerPort` is a structural message port. A dedicated browser `Worker` can be passed directly. For a Node worker or a custom channel, adapt `postMessage` and the message and failure subscriptions to the port interface. The worker-side entry `zorzajs/gi/worker` serves the dedicated browser scope when loaded there. Its `serveDiffuseGi(scope)` export accepts a `DiffuseGiWorkerScope` adapter for other message channels.

The application creates, supplies and terminates each worker. Each worker builds its own copy of the scene and acceleration structures and keeps hits for a fixed subset of probe indices. The main thread retains its own scene and hit cache for fallback. Rigid transforms rebuild only the top-level tree in each copy.

The pool sends effective changes to poses, lights, sky and emission to every worker. It discards the results of any batch still in flight after such a change and retries work against the current scene. The static producer resumes its direct sweep from the last direct cursor. The dynamic producer uses spatial invalidation to revisit only affected settled probes and propagates changes to dependent bounce gathers.

At a bounce boundary the workers receive values from the previous generation before gathering the next one. When bounces are enabled, a probe keeps its previous published irradiance or its `stale: 'dark'` blackout until its final gather. A direct solve can publish new visibility moments and offsets sooner.

`DiffuseGiWorkerOptions.onWorkerError(index, error)` is called once for a failed port; an error it throws goes to the console. If a port reports an error, a message cannot be decoded, or a request exceeds `timeoutMs` (30 seconds by default), its work returns to the main-thread producer.

The pending field can still settle. Main-thread work can add CPU time to updates during fallback. Port adapters should forward host failures, including premature exit in Node.

See the [guide](../../guides/global-illumination.md#solve-on-application-owned-workers) for worker creation and range uploads.

## Bounced light

`bounces` adds 0 to 8 generations of reflected light (default 0). Generation 0 captures direct lights, sky and emission. Each later generation adds `albedo × E/π` at front-facing hits using the previous field.

The producer samples that field along the hit normal with the [receiver’s interpolation](#rendering-the-grid). It samples one thousandth of the shortest grid spacing off the surface to keep walls on the boundary inside the grid.

In a closed room with albedo 0.5 and emission 1 on every face, the result after n bounces approaches 2 as `2 − 2^−n`. Four bounces give 1.9375.

Distance moments can let light leak across thin walls. A probe on a slab edge can hit the end face at zero distance and sample outside the grid. Keep probes off slab edges.

Each generation replays cached hits once per probe without tracing rays. The direct and last bounce layers use 288 bytes per probe. Each generation adds 72 bytes per probe for its source.

Each source retains eight mantissa bits per lobe, with a relative step of 2^−8. When rounding leaves a source unchanged, the change stops propagating. Incremental results match a fresh `bake()` bit for bit.

- `createDiffuseGi` sweeps all probes for each generation. Each update returns one range within one generation. With bounces enabled, a setter schedules a full cycle starting at the next generation 0. Convergence can take up to two cycles.
- `createDynamicDiffuseGi` requeues a solved probe’s generations. Neighbors with bounce points within one cell repeat generation 1, or every generation if distance moments changed. A changed source requeues neighbors at the next generation.
- After direct solves, gathers run in generation order. Each gather costs one unit of the update budget and counts toward `count`. Only published changes count toward `changed`. Synchronous producers combine updated direct light with the last gathered bounce until the final gather.

## Rendering the grid

At creation, the scene copies `SceneOptions.irradianceGrid` into its own storage. Precomputed grids use the producer’s layout and limits. X changes fastest.

- Each probe holds 18 linear RGB floats in six lobes ordered +X, −X, +Y, −Y, +Z, −Z.
- Optional visibility stores mean distance and mean squared distance per lobe, divided by `maxRayDistance` and its square respectively.
- Optional `offsets` contain three world-space floats per probe. Each component must stay within half a probe spacing. The receiver stores them in steps of 1/254 of that axis’s spacing.

<!-- members: zorzajs IrradianceGridDesc -->
| `IrradianceGridDesc` field | When left out | Meaning |
| --- | --- | --- |
| `bounds` | required | `{ min, max }` of the box, world units |
| `size` | required | Probe counts per axis; probes stand at both ends |
| `irradiance` | required | Linear RGB E/π, six lobes a probe, X changing fastest |
| `visibility` | none | Mean and mean square of first-hit distance per lobe |
| `maxRayDistance` | none | Distance that `visibility` is divided by |
| `includesSky` | `false` | The field holds the sky's light, so inside the grid it replaces the ambient diffuse |
| `addToLightmaps` | `false` | Adds a live indirect field to baked surfaces. All grids of a set must agree |
| `offsets` | on the lattice | World offset per probe, at most half a spacing on each axis |

<!-- members: zorzajs IrradianceGridSetDesc -->
| `IrradianceGridSetDesc` field | Meaning |
| --- | --- |
| `grids` | Grid descriptions, each with an `id`, a `fade` width and an optional `weight` (see [Overlapping regions](#overlapping-regions)) |

Stock opaque and masked PBR materials sample the grid with their shading normals. Fully metallic and unlit surfaces receive no diffuse GI. Lightmapped instances use baked diffuse light by default. To add a separate moving light, give its grid `addToLightmaps: true`. Leave out sky and any lights already present in the bake. A grid with `includesSky: true` cannot use this option. All grids in a set must agree on `addToLightmaps`. Custom shaders, impostors, glass and blended materials keep their existing shading.

By default, the grid adds to ambient light inside the bounds and contributes nothing outside. With `includesSky: true`, the forward pass uses `ambient × (1 − α) + grid` to count sky light once. Ambient includes the hemisphere and diffuse environment.

Where probes see the point, α is 1. It decreases with the visibility weight floor so ambient light fills the gap. A single sky grid fades to ambient over one probe spacing beyond the bounds. In a set, each grid has its own fade and weight.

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

The receiver interpolates the eight surrounding probes. A probe behind the unperturbed surface normal loses weight over one tenth of the shortest grid spacing. Distance moments reduce the weight of obstructed probes. For relocated probes the receiver tests visibility at the offset position and keeps the original trilinear weight.

Zero moments on both X lobes exclude a probe from interpolation. The receiver divides by the visible weight, with a minimum denominator of one eighth of the remaining trilinear weight. Cells with little visible weight fade out. Six directional moments can miss thin walls, so place probes on both sides.

`scene.irradianceGridCaps` reports support, probe count, visibility mode, resident bytes and cumulative uploaded bytes. A missing or destroyed grid reports `null`. If the grid or stock programs exceed backend limits, the scene keeps ordinary lighting and reports `supported: false` with a reason.

`scene.updateIrradianceGrid` throws for a missing, destroyed or unsupported grid. It validates the entire range before copying synchronously. Supply complete probes starting at `firstProbe` (default 0). Include visibility if the original grid has it. Dimensions and visibility mode stay fixed.

From 0.9.0 an update can carry new `bounds`, which move the grid, for example to the next zone of a streamed level. It must replace every probe, and probes without new `offsets` return to their lattice points. In a set, name the grid with `gridId`; the grid's header and probes are uploaded together.

Omitting `offsets` preserves previous positions. Include them whenever a live producer can move probes. See [Updating](#updating) for array lengths and `probeCount`.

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
    irradiance: islands.grid.irradiance, visibility: islands.grid.visibility, offsets: islands.grid.offsets });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0 });
  scene.updateIrradianceGrid({ gridId: 'valley', weight: 0.5 });
}
```

For each enabled grid, coverage is `smoothstep(0, fade, distanceToNearestFace)` inside and zero outside. The receiver averages the regions by `coverage × weight` then multiplies by the sum of coverages capped at one. Where only one grid contributes, every positive weight yields the same intensity.

For a seam between parallel faces, allow at least the larger fade width of overlap to keep constant irradiance across the join. Narrower overlaps or corners can dim. Outside all regions the result is zero. Setting a weight to zero disables the region with one 16-byte upload and keeps its probes for later. Update weights and probe ranges in separate calls.

The allocation uses 64 bytes per grid plus 128 bytes per probe, with another 16 bytes per grid for a set. WebGPU uses one storage buffer. WebGL 2 uses one RGBA32F texture rounded up to 4,096-byte rows and one fragment sampler, including for hooked materials.

Check `byteLimit`, `requestedGrids`, `supportedGrids` (the leading grids fitting the allocation), `allocatedGrids` and `activeGrids` (allocated with nonzero weight). `probes` counts all requested probes and `visibility` reports whether any member has moments. An oversized set or a sampler shortage disables the whole receiver and reports a reason.

For an offline path see the [versioned bake example and measured controls](../../../bench/gi/README.md#weighted-grids-and-reusable-bakes). The example stays separate from the asset pack. A loaded bake retains the illumination of its source until you update the probes or load a replacement.

## Baking lightmaps

`bakeLightmaps(content, options)` traces diffuse paths on the CPU. Run it in Node or a worker before loading a scene. Each receiver is a static placement with non-overlapping UV2 charts. Supply `lightmapUvs` when calling `buildMesh`. Give each island enough room for padding and give blockers real thickness.

```ts
import { bakeLightmaps } from 'zorzajs/gi';

const result = await bakeLightmaps(content, {
  receivers: [0, 1], tileSize: 64, padding: 2,
  samples: 768, bounces: 5, sky: [0.6, 0.8, 1], lights,
  probes: { bounds, size: [8, 4, 8], maxRayDistance: 24, raysPerProbe: 64 },
});
const scene = await engine.createScene(
  { ...content, statics: result.statics, lightmaps: result.lightmaps },
  result.grid ? { irradianceGrid: result.grid } : {},
);
```

`receivers` lists distinct indices into `content.statics` and defaults to all placements. Other placements still block rays. The baker uses full geometry. Load the complete hierarchy and resolve names to numeric material indices before converting geometry. Replacing an atlas clears old bindings even on omitted receivers. With `padding: 0` the tile endpoints move to texel centres to avoid sampling the next tile.

The baker keeps `content` intact and returns updated placements, two half-float RGBA layers per atlas, `coveredTexels` and `paths`. Layer zero holds unoccluded sky. Layer one holds visible emission and reflected light. Both store linear irradiance divided by π. Keep direct lights in the renderer.

The optional `probes` field also produces a grid for movable receivers. Zero bounces keep only the visible sky and emission in both outputs. A progress callback cannot change the probe lights after the bake starts.

`tileSize` defaults to 64 pixels including the gutter and `padding` to 2 pixels. `tilesPerSide` defaults to the smallest square that holds the receivers, capped at eight tiles per side. The output is limited to 8192 pixels per edge, 255 atlases and 67,108,864 pixels across atlases.

`samples` defaults to 64 paths per covered texel, `bounces` to 3 (0–8), `seed` to 1 and `bias` to 0.0001 world units. `sky` accepts the same three or eighteen values as the producer. Supply `signal` to cancel and `onProgress(finishedTiles, total)` to track completion. Rebuild the bake when a stationary blocker moves.
