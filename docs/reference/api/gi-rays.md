# GPU ray queries

`zorzajs/gi/rays` is experimental. It puts the tracing core's scene on the GPU: the same two-level tree, 32-byte nodes and 48-byte triangle records, traced by a WGSL compute shader. It needs a `GPUDevice`. WebGL 2 has no compute shaders, so `createGpuRays` rejects it.

```ts
import { buildBottomTree, createGpuRays, TraceScene } from 'zorzajs/gi/rays';

const tree = buildBottomTree(positions, indices);
const scene = new TraceScene([tree], [0, 0]);
scene.setTransform(1, [4, 0, 0], [0, 0, 0, 1], [1, 1, -1]);

const rays = await createGpuRays(device, scene);
// Eight floats per ray: origin, minimum distance, direction, maximum distance.
const hits = await rays.trace(new Float32Array([0, 1, 5, 0, 0, 0, -1, Infinity]));
const instance = hits.words[3] | 0; // −1 for a miss
const distance = hits.floats[0];

scene.setTransform(1, [5, 0, 0], [0, 0, 0, 1], [1, 1, 1]);
rays.update(); // uploads the moved instance and the changed top-tree nodes
rays.destroy();
```

A bottom tree is built once and any number of instances reuse it. `trace` calls `update`, so call it yourself only before `encode`. Distances are in units of the direction's length.

## Members

- `buildBottomTree(positions, indices, { doubleSided })` (`BottomTreeOptions`): `doubleSided` sets the flag on every triangle. The traversal reports the hit side either way.
- `createGpuRays(device, scene, options?)`. With `options.stats`, `GpuRayHits.stats` holds the node visits, triangle tests and deepest stack of every ray; that pipeline is for checks and has no `encode`.
- `update()` returns the number of bytes it wrote, 0 when nothing moved.
- `trace(rays, options?)` uploads, traces and reads back. `options` is `GpuRayTraceOptions`: `any: true` asks only whether something lies in the interval, so the record names a blocker and has no distance. `originFront: true` counts a front face through the origin as a hit at distance 0 when the minimum is 0, as GI probes need.
- `encode(encoder, rayBuffer, hitBuffer, count, options?)` records the same pass over your own storage buffers. An encoder takes any number of batches, each of at most 4,194,240 rays, and every `maximum` must be finite.
- `wgsl(group)`, `bindGroupLayout` and `bindGroup` are for a shader of your own. The text declares the structs, the scene's four bindings at `group`, and `rayClosest(ray, originFront) -> RayHit` and `rayAny(ray) -> bool`.
- `destroy()` releases the buffers.

A hit record is 32 bytes: `distance`, `u`, `v` (f32), `instance` (i32), `record`, `triangle` (the index in the source index list), `front` (1 for the front side, turned over for a mirrored instance) and `flags` (bit 0: double-sided).

## Where it differs from the CPU traversal

The CPU traversal computes in double precision over the same f32 records. The shader computes in f32, so these can differ:

- A ray that passes within a few units in the last place of an edge, a vertex or a distance limit. The shader counts a hit up to 2^-22 barycentric units outside a triangle, so that a ray through an edge two triangles share rarely slips between them. It is not watertight: rays aimed at the edges of a closed mesh can still leak.
- A ray that runs almost in a face's plane. Below a sine of about 1e-3, the hit can move along the plane or go to another face. A determinant within f32 rounding of zero is rejected.
- Two surfaces at the same distance, such as a box resting on a floor seen from inside the box. The least instance, then the least triangle record, wins among distances that are equal in the precision used.
- A face through the ray's origin. It is exact only where the f32 subtraction is, as for an axis-aligned face with coordinates f32 can hold.
- A scene whose coordinates span a range that the products of the triangle test leave f32 (beyond about 3.4e38).

`examples/gpu-rays-check` measures the difference on the GPU it runs on.
