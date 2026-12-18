# Diffuse global illumination

> [!WARNING]
> Diffuse GI remains experimental. 0.7.2 adds opt-in spatial updates for rigid proxies. Matched-quality update cost remains unqualified on the release machine. `zorzajs/gi` and `irradianceGrid` may change in a later minor release. A scene without `irradianceGrid` is unaffected. [Release status](../../development/status-0.7.0.md)

Import `createDiffuseGi` from `zorzajs/gi`. The producer runs in a browser, worker or Node without an engine or graphics device. Pass the resulting `grid` to an engine scene as `irradianceGrid`.

## Scene data and transport

- Use indexed opaque triangles with consistent counter-clockwise front faces and one constant linear RGB Lambert albedo per mesh. Optional emission specifies linear outgoing radiance, and `setMeshEmission(index, emission)` replaces it later. Backfaces occlude and contribute light when `doubleSided` is enabled. Give an opaque plane physical thickness where both sides need distinct materials.
- The producer traces probe-to-surface visibility, then traces separate visibility to each contributing direct light. The hit's outgoing radiance toward the probe is the engine's dielectric diffuse lobe, direct irradiance times `(1 − 0.04)(1 − (1 − V·H)^5) × albedo / π` with V pointing back to the probe and H halfway between V and the light, plus emission. The 0.04 is the glTF dielectric's F0, and the Schlick term removes at most about 0.2% under overhead light and a few percent at grazing light, so a surface sends the same diffuse light into the grid as the renderer draws for a camera at the probe. Point lights use inverse-square falloff with a close-distance regularization at 0.01 world units. A finite range fades by `(1 - (distance/range)^4)^2`. Directional light intensity is irradiance at perpendicular incidence.
- An axis-aligned probe grid includes the endpoints of its bounds. Each probe samples deterministic spherical directions with cosine weights for its six lobes. Normalization preserves constant incoming radiance in the E/π convention. A ray that finds no surface within `maxRayDistance` leaves the scene: it contributes the `sky` radiance, one linear RGB value for every direction (black by default), and a distance of `maxRayDistance`. Set `maxRayDistance` beyond the largest enclosed space, or rays inside it read the sky. A producer given `sky`, even black, marks its grid `includesSky: true` so that the receiver replaces the scene's ambient with it (see Rendering the grid); the mark is fixed when the producer is made, and `setSky` does not set it. The visibility payload also records the mean squared first-hit distance. Both moments use distances normalized by `maxRayDistance`.
- **Probe relocation.** A probe whose rays mostly hit back faces of single-sided meshes sits inside geometry. The producer nudges it past its nearest back-face hit (up to `0.45` grid spacing per axis in `1/254` steps) and stores the world-space offset in `grid.offsets` (3 floats per probe; +36 B/probe). Probes that still remain inside publish zero distance moments and are excluded by the receiver. Because offsets are recomputed from the current scene on each solve, incremental grids match a fresh `bake()` bit for bit. Double-sided meshes have no inside.
- Put probes on the lit side of a wall. A ray that starts on a face and points into it hits at zero distance. A ray that leaves the face passes through the origin. The producer traces the original grid coordinates against triangles kept in f32, as a GPU tracer reads them: each first vertex and the two edges from it rounded to f32. Where that rounding moves a mesh (vertex positions supplied as `Float32Array`, or numbers f32 cannot hold), it also checks whether rounding the probe's local position to f32 places it on a triangle, and traces that mesh from there. Changing the grid spacing no longer changes the thickness of a region treated as coplanar. A probe exactly on an edge where faces meet, at coordinates f32 cannot hold, may see either face at zero distance, pass both, or meet one a rounding off its plane: author such geometry at coordinates f32 holds, or keep probes off its edges. Where faces of two meshes lie in one plane, rounding decides which one a ray meets first, so a probe inside one of those meshes may see either.
- Rigid translations and rotations reuse each mesh's bounding volume hierarchy, built once in its own space; a move rebuilds only the small tree over the meshes' placed boxes. Geometry and diffuse materials are copied at setup. Scaling, deformation, textures, transparency, specular transport and a sky that varies with direction are outside this solve. Further bounces are optional, see [Bounced light](#bounced-light).

The grid uses two to 32 probes along each axis and at most 4,096 in total, the same limit as the receiver. The producer accepts 16 to 1,024 rays per probe, up to 64 meshes with 262,144 triangles in total and vertex coordinates below 2^126 in magnitude, and 32 direct lights. A 64-ray grid is the default. Each ray can add one shadow query per eligible light, so direct lighting adds CPU cost even when the probe count stays fixed.

The grid must reach every floor, wall and ceiling, or go slightly past it. Without a sky, the receiver reads zero outside the bounds. A surface outside the grid then gets no light from the grid and reflects none in later bounces.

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

A detailed scene costs several times more per bake and per light change than a few boxes, and the worker producers share that work. In `bench/gi/furnished.ts times` on h3, on one thread with 2,025 probes × 160 rays and 3 bounces, a 182,152-triangle room took 1,630 ms for its first bake and 972 ms per light change. Ten boxes took 478 ms and 356 ms (medians of nine processes, 2026-12-17).

| Option | Type | Default | Effect |
| --- | --- | --- | --- |
| `dynamic` | `readonly string[]` | `[]` | Mesh names to keep as entries of their own, for `setMeshTransform`. |
| `albedo` | `Record<string, ArrayLike<number>>` | none | Linear RGB, each channel 0 to 1, for every material of that name. |
| `onWarning` | `(message: string) => void` | `console.warn` | Receives each warning. |

An unknown name in `dynamic` or `albedo` throws, and the error lists the valid names. An `albedo` value outside 0 to 1 throws. Content without `materials` uses one default material at index 0, as `createScene` does, and an empty list throws.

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

`setLight(index, light)`, `setSky(radiance)`, `setMeshEmission(index, emission)` and `setMeshTransform` invalidate the grid without resetting the scan cursor. New values publish one contiguous range at a time, and untouched probes retain the last solve until their turn. `update()` defaults to eight probes and reports the range, completion, and total ray queries.

**Caching & memory.** The producer caches every probe ray's primary hit (`probes × raysPerProbe × 4` bytes, up to 16 MiB at the 4,096-probe / 1,024-ray limit), 16 poses per mesh, and ~113 bytes per triangle (f32 tracing triangles + BVH nodes + shading normals).

- After `setLight`, `setSky`, or `setMeshEmission`, probes re-run only shadow rays and shading for cached hits/misses.
- After `setMeshTransform`, probes re-trace only rays that hit the moved mesh, hits earlier in the scene list whose ray intersects the moved mesh's new box, or misses/later hits intersecting the old or new box out to `maxRayDistance`. Probes older than 16 moves of a mesh re-trace all rays.
- `rays` counts traced queries. Incremental grids match a fresh `bake()` bit for bit at the same poses and lights; call `bake()` for a coherent full solve.

`update(maxProbes)` without a second argument returns a new result snapshot, a convenience that allocates. A frame loop passes a record made once, as above, and `gi.update(maxProbes, out)` fills and returns it. `setMeshTransform`, `setLight` with an existing light object, `setSky`, `setMeshEmission` and `update` with a record allocate nothing per call, and neither does a ranged grid upload: with `probeCount`, `scene.updateIrradianceGrid` reads `firstProbe … firstProbe + probeCount − 1` directly from whole-grid `irradiance`, `visibility` and `offsets` arrays, so one descriptor serves every frame. Without `probeCount` the arrays hold exactly the replaced probes, for example `subarray` views.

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
| `settle(): Promise<DiffuseGiGrid>` | Completes the pending field, including bounce generations. If it completed work, the next `update(0)` returns a full-grid range for the static producer. The dynamic producer returns the accumulated upload ranges. |
| `update(maxProbes?, out?)` | With live workers, publishes finished work in dispatch order and queues further work without waiting for replies. `out` applies to the single-range producer. The dynamic producer reuses its result and range arrays. |
| `dispose()` | Detaches the pool and rejects pending promises. Terminate or close the supplied workers and ports in application code. |

`DiffuseGiWorkerPort` is a structural message port. A dedicated browser `Worker` can be passed directly. For a Node worker or a custom channel, adapt `postMessage` and the message and failure subscriptions to the port interface. The worker-side entry `zorzajs/gi/worker` serves the dedicated browser scope when loaded there. Its `serveDiffuseGi(scope)` export accepts a `DiffuseGiWorkerScope` adapter for other message channels.

The application creates, supplies and terminates each worker. Each worker builds its own copy of the scene and acceleration structures and keeps hits for a fixed subset of probe indices. The main thread retains its own scene and hit cache for fallback. Rigid transforms rebuild only the top-level tree in each copy.

The pool sends effective changes to poses, lights, sky and emission to every worker. It discards the results of any batch still in flight after such a change and retries work against the current scene. The static producer resumes its direct sweep from the last direct cursor. The dynamic producer uses spatial invalidation to revisit only affected settled probes and propagates changes to dependent bounce gathers.

At a bounce boundary the workers receive values from the previous generation before gathering the next one. When bounces are enabled, a probe keeps its previous published irradiance or its `stale: 'dark'` blackout until its final gather. A direct solve can publish new visibility moments and offsets sooner.

`DiffuseGiWorkerOptions.onWorkerError(index, error)` is called once for a failed port; an error it throws goes to the console. If a port reports an error, a message cannot be decoded, or a request exceeds `timeoutMs` (30 seconds by default), its work returns to the main-thread producer. The pending field can still settle. Main-thread work can add CPU time to updates during fallback. Port adapters should forward host failures, including premature exit in Node.

See the [guide](../../guides/global-illumination.md#solve-on-application-owned-workers) for worker creation and range uploads.

## Bounced light

`bounces` (0 by default, at most 8) adds generations of light bounced off the previous field. Generation 0 is the solve above: lights, sky and emission at each probe ray's hit. Generation k lights every front-facing hit of nonzero albedo by `albedo × E/π`, where E/π is what the receiver reads from generation k − 1 at that point along the hit normal: the same eight probes, trilinear weights, side test, distance-moment visibility and weight floor as the shader. The reading point sits one thousandth of the smallest probe spacing off the surface, so a wall lying on the grid's bounds stays inside them. With `bounces: 0` the producer keeps every bit of earlier releases.

A closed room of albedo 0.5 whose faces all emit 1 reads 1, 1.5, 1.75, … 2 − 2^−n after n generations, within 3.1% of the limit 2 from four generations on. Bounced light inherits the receiver's leaks: six lobe-averaged distance moments can let a floor point beside a thin wall read a probe across it. In a test with a lit room beside a dark one, 0.5% of the lit room's brightest lobe reached the dark room. A probe placed exactly on the edge of a solid slab can see the slab's end face at zero distance and read outside the grid; keep probes off slab edges. Bounce gathers read moved probes from their offsets, as the receiver does.

Each generation is one gather per probe: it replays the probe's cached hits, traces no ray and evaluates the receiver at every hit. Storage is 288 bytes per probe for the direct and last bounce layers plus 72 bytes per probe for each generation's source. Each source keeps eight mantissa bits of every lobe, a relative step of 2^−8, so a stored value is within 0.2% of the field it stands for and a bounce within 0.2% of its exact value. The rounding is what ends a cascade: a change that leaves a probe's stored values the same does not reach its neighbors. Because the rounding is a fixed function, an incremental field still equals a fresh `bake()` with the same generations bit for bit.

- `createDiffuseGi` sweeps generation 0 over every probe, then each bounce generation in turn; `update` returns one range within one generation, and ranges of generations before the last change no published value. A setter restarts the sweep at its next generation 0, so a full update after a change can take up to two sweeps.
- `createDynamicDiffuseGi` gathers only what changed. A solved probe re-queues its own generations; its neighbors, whose bounce points lie within one cell of it, are re-queued at generation 1, or at every generation when its distance moments changed. A gather that changes a probe's source re-queues the neighbors at the next generation. Gathers wait until no direct solve is pending, run the lowest generation first and count against the same `update` budget, one per probe and generation. `count` includes them; `changed` counts only probes whose published values changed. A solve publishes the new direct light with the bounce last gathered until its generations catch up.

## Rendering the grid

`SceneOptions.irradianceGrid` copies the input grid into scene-owned storage during scene creation. The receiver accepts two to 32 probes per axis and up to 4,096 probes. It also accepts precomputed irradiance in the same layout as the runtime producer. Probes are ordered with X changing fastest. Each probe holds 18 linear RGB floats in six lobes ordered +X, −X, +Y, −Y, +Z, −Z. Optional visibility uses mean distance and mean squared distance per lobe, divided by `maxRayDistance` and its square respectively. Optional `offsets` (three floats per probe, each within half a probe spacing) place probes away from their lattice points, as the producer does for probes it moves out of geometry; the receiver stores them in steps of 1/254 of the spacing.

Stock opaque and masked PBR materials sample the grid with their shading normals. The resulting term contributes to diffuse light, so metallic and unlit surfaces receive no diffuse GI. Existing direct light and specular reflections retain their own paths. By default the grid adds to the ambient light (the ambient hemisphere and the environment's diffuse), and outside the grid it adds nothing. A grid with `includesSky: true` holds the sky's light already, as a producer given a `sky` marks it, so it replaces the ambient instead of adding to it, and the sky counts once: the forward pass takes `ambient × (1 − α) + grid`. α is 1 where the probes see the point, falls by the same factor as the weight floor below dims the grid, so the ambient fills exactly the light the floor removes, and past the bounds the grid reaches one probe spacing further, fading its light and α out to the ambient. In a set each grid's α follows its own fade and weight. An instance with a baked lightmap uses its baked diffuse response. Custom material shaders, impostors, glass and blended materials keep their existing shading.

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

The receiver uses the eight surrounding probes. A probe behind the surface's unperturbed normal loses weight over a transition of one tenth of the shortest grid spacing. Recorded distances can further reduce a corner's weight when they indicate an obstruction. A probe with all-zero moments on its ±X lobes is inside geometry: the receiver leaves it out of the interpolation and its trilinear weight out of the floor below. A moved probe is tested from its offset position, with the trilinear weights of its lattice point. The shader divides by the visible weight with a denominator floor of one eighth of the weight of the corners not left out. Credible visible corners retain constant-field energy in a partially occluded cell, while a cell with no credible view of any corner fades out. Six directional moments approximate visibility and can miss fine occluders. Use enough probes to sample both sides of important partitions.

`scene.irradianceGridCaps` exposes support status, probe count, visibility mode, resident bytes and cumulative uploaded bytes. A missing or destroyed grid reports `null`. If a backend cannot fit the requested grid or its stock programs, the scene keeps its ordinary lighting and the caps report `supported: false` with a reason. Updates to a missing, destroyed or unsupported grid throw. `scene.updateIrradianceGrid` validates the complete range before changing stored values and copies the input synchronously. An update starts at `firstProbe` (0 by default), uses complete probes, and includes visibility whenever the grid was created with it. `offsets` is optional in any update; without it the range keeps its stored offsets, so pass the producer's offsets with each update of a live producer, whose probes can move as meshes do. With `probeCount`, every array must hold the whole grid and only the named range is validated and copied. Bounds, dimensions and visibility mode stay fixed for the lifetime of the scene.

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

For each enabled grid, coverage is `smoothstep(0, fade, distanceToNearestFace)` inside and zero outside. The receiver averages the regions by `coverage × weight` then multiplies by the sum of coverages capped at one. Where only one grid contributes, every positive weight yields the same intensity. For a seam between parallel faces, allow at least the larger fade width of overlap to keep constant irradiance across the join. Narrower overlaps or corners can dim. Outside all regions the result is zero. Setting a weight to zero disables the region with one 16-byte upload and keeps its probes for later. Update weights and probe ranges in separate calls.

The allocation uses 64 bytes per grid plus 128 bytes per probe, with another 16 bytes per grid for a set. WebGPU uses one storage buffer. WebGL 2 uses one RGBA32F texture rounded up to 4,096-byte rows and one fragment sampler, including for hooked materials. Check `byteLimit`, `requestedGrids`, `supportedGrids` (the leading grids fitting the allocation), `allocatedGrids` and `activeGrids` (allocated with nonzero weight). `probes` counts all requested probes and `visibility` reports whether any member has moments. An oversized set or a sampler shortage disables the whole receiver and reports a reason.

For an offline path see the [versioned bake example and measured controls](../../../bench/gi/README.md#weighted-grids-and-reusable-bakes). The example stays separate from the asset pack. A loaded bake retains the illumination of its source until you update the probes or load a replacement.
