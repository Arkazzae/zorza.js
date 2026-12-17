# Diffuse global illumination

> [!WARNING]
> Diffuse GI is experimental in 0.7.2. `zorzajs/gi` and `irradianceGrid` may change in a later minor release. A scene without `irradianceGrid` is unaffected. [Known limits in 0.7.2](../development/release-notes-0.7.2.md#experimental-and-known-limits)

Use a world-space probe grid to carry light reflected by opaque surfaces. A colored wall can tint a nearby diffuse surface while the camera faces away from the wall. The producer traces on the CPU the light that direct lights, emissive meshes and an optional constant sky leave at each probe ray's hit, weighted like the engine's own dielectric diffuse. The `bounces` option adds up to eight further generations of light bounced off that field. The renderer samples the result on WebGPU or WebGL 2. For scenes where a change reaches only part of the grid, `createDynamicDiffuseGi` re-solves only the probes the change can affect ([Spatial updates](../reference/api/gi.md#spatial-updates)).

## Make a scene and bake its first grid

Give the producer local-space triangles, a rigid pose and a constant linear albedo for each bounce surface. Reuse the same geometry, poses and lights in the renderer.

```ts
import { createEngine } from 'zorzajs';
import { box, buildMesh } from 'zorzajs/geometry';
import { createDiffuseGi } from 'zorzajs/gi';

const canvas = document.querySelector('canvas')!;
const engine = await createEngine(canvas, { tier: 'medium' });

const parts = [
  { geometry: box(6, 0.1, 6), position: [0, -0.05, 0], albedo: [0.7, 0.7, 0.7] },
  { geometry: box(0.1, 3, 5), position: [-2.5, 1.5, 0], albedo: [0.8, 0.08, 0.05] },
  { geometry: box(0.15, 1.1, 1), position: [-1.4, 1.05, 0.6], albedo: [0.06, 0.06, 0.06] },
] as const;
let lamp: { kind: 'point'; position: readonly [number, number, number]; intensity: number; range: number } = {
  kind: 'point', position: [-1.8, 2.2, 0.4], intensity: 22, range: 6,
};

const gi = createDiffuseGi({
  bounds: { min: [-3.01, -0.01, -3.01], max: [3.01, 3.01, 3.01] },
  size: [9, 5, 9],
  raysPerProbe: 64,
  maxRayDistance: 12,
  meshes: parts.map(part => ({ ...part.geometry, position: part.position, albedo: part.albedo })),
  lights: [lamp],
});
const scene = await engine.createScene({
  meshes: parts.map((part, material) => buildMesh({ ...part.geometry, name: `part-${material}`, material })),
  materials: parts.map((part, i) => ({ name: `matte-${i}`, baseColorFactor: [...part.albedo, 1] as const })),
  statics: parts.map((part, mesh) => ({ mesh, position: part.position })),
  lights: [{ ...lamp, castShadows: true }],
}, { irradianceGrid: gi.bake() });

const camera = engine.createCamera({ position: [2.8, 2.2, 4], target: [0, 0.7, 0] });
requestAnimationFrame(now => engine.frame(scene, camera, now));
```

The grid's bounds reach slightly past the floor, the wall and the wall's top. The grid must reach every floor, wall and ceiling, or go slightly past it. Without a sky, a surface outside the grid gets no light from the grid and reflects none in later bounces.

The initial bake above is synchronous. Run it before interactive work, or use the worker-backed producer below. The synchronous producer can also run in Node to make a pre-baked grid.

## Make the producer's input from the scene

`diffuseGiMeshes` turns the scene's own content into the producer's meshes. It places every static, reads each triangle's colour from its textures and groups the triangles into entries.

```ts
import { createDiffuseGi, diffuseGiMeshes } from 'zorzajs/gi';

const meshes = await diffuseGiMeshes(content, { dynamic: ['door'] });
const gi = createDiffuseGi({ bounds, size, maxRayDistance: 12, bounces: 3, meshes, lights });
const scene = await engine.createScene(content, { irradianceGrid: gi.bake() });

// The door is the last entry, in its own space: move it as the scene moves its instance.
gi.setMeshTransform(meshes.length - 1, doorPosition, doorRotation);
```

The result has these limits:

- Each entry has one albedo, and there are at most 64 entries. A scene with more colours is grouped by closest colour.
- The triangles of each emitting material that emit, and each dynamic mesh, keep an entry of their own.
- The call throws when the kept triangles pass the producer's bound of 262,144. Pass content with fewer statics.
- Compressed textures and view targets cannot be read. In Node, images and encoded bytes cannot be read either, because Node has no 2D canvas.
- An unreadable texture counts as half its factor, and you get a warning. Set that material's colour with `options.albedo`.
- `setMeshTransform` moves and turns a dynamic mesh. Nothing scales or deforms it.
- Blended, glass and unlit materials are left out, and so are masked materials that are mostly empty.

[Reference](../reference/api/gi.md#from-scene-content)

## Update after a light or object moves

Moving the renderer's light or a rigid instance does not change the producer's geometry. Send the corresponding mutation to the producer once, then solve a few probes before rendering each subsequent frame. Make the update record and the upload descriptor once: the frame then reuses them and the producer's own arrays, and allocates nothing.

```ts
function moveLamp(position: readonly [number, number, number]): void {
  lamp = { ...lamp, position };
  scene.setLight(0, { ...lamp, castShadows: true });
  if (scene.irradianceGridCaps?.supported) gi.setLight(0, lamp);
}

const solved = { start: 0, count: 0, complete: false, rays: 0 };
const upload = { irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, firstProbe: 0, probeCount: 0 };

function frame(now: number): void {
  if (scene.irradianceGridCaps?.supported && gi.pendingProbes > 0) {
    gi.update(16, solved);
    upload.firstProbe = solved.start;
    upload.probeCount = solved.count;
    scene.updateIrradianceGrid(upload);
  }
  engine.frame(scene, camera, now);
}

function tick(now: number): void {
  frame(now);
  request = requestAnimationFrame(tick);
}
let request = requestAnimationFrame(tick);
moveLamp([-1.9, 2.4, 0.9]);

function dispose(): void {
  cancelAnimationFrame(request);
  scene.destroy();
  engine.destroy();
}
```
For a rigid instance, update its renderer pose and call `gi.setMeshTransform(meshIndex, position, rotation)` with the matching pose. Use the index from the producer's mesh list. A probe update returns one contiguous range. It may stop at the end of the grid before using the entire budget, then resume at the beginning on the next call. The rest of the scene grid continues rendering with its last values.

## Solve on application-owned workers

Put the worker package entry in an application worker module. For example, with Vite, add `gi-worker.ts` alongside the code that starts it.

```ts
// gi-worker.ts
import 'zorzajs/gi/worker';
```

```ts
import { createWorkerDynamicDiffuseGi } from 'zorzajs/gi';

const workers = Array.from({ length: 2 }, () =>
  new Worker(new URL('./gi-worker.ts', import.meta.url), { type: 'module' }));
const gi = createWorkerDynamicDiffuseGi(definition, workers, {
  onWorkerError(index, error) { console.error(`GI worker ${index}`, error); },
});
const scene = await engine.createScene(content, { irradianceGrid: await gi.bake() });
const upload = { firstProbe: 0, probeCount: 0, irradiance: gi.grid.irradiance,
  visibility: gi.grid.visibility, offsets: gi.grid.offsets };

function updateGi(): void {
  if (!scene.irradianceGridCaps?.supported) return;
  const completed = gi.update(16);
  for (let r = 0; r < completed.rangeCount; r++) {
    upload.firstProbe = completed.starts[r];
    upload.probeCount = completed.counts[r];
    scene.updateIrradianceGrid(upload);
  }
}

function disposeGi(): void {
  gi.dispose();
  for (const worker of workers) worker.terminate();
}
```

Here `definition` is the GI options object used for a synchronous producer. Call `updateGi()` before drawing each frame. A call dispatches work and can return zero completed ranges, even with probes still pending. Consume every range it returns, including blackouts with `stale: 'dark'`. With bounces enabled, a probe retains its previous irradiance or blackout until its final gather. Use `await gi.settle()` when a capture or export needs the converged field. An initial `bake()` or a re-bake produces a whole grid for upload. Call `disposeGi()` after the last update.

Serve the worker script from the application's origin. A sandboxed iframe needs a non-opaque origin and a policy that permits the script. The producer uses transferable buffers and works without cross-origin isolation. Each worker builds its own scene and acceleration structures and keeps hits for its assigned probes. The main thread also keeps a scene and hit cache for fallback, so budget memory for both.

The [worker check](../../examples/gi-worker-check/README.md) compares settled images on WebGPU and WebGL 2. For a fixed-schedule producer use `createWorkerDiffuseGi`, and for Node workers or custom message channels call `serveDiffuseGi(scope)` from `zorzajs/gi/worker`. See the [API reference](../reference/api/gi.md#worker-backed-producers) for scheduling and failure recovery.

## Budget and inspect

The producer holds 120 bytes per probe for six RGB lobes and six two-component visibility moments. The receiver packs them into 128 bytes per probe plus a 64-byte grid header. WebGL 2 pads its resident texture to whole rows. A 16-probe update submits 2,048 packed bytes. Check `scene.irradianceGridCaps` for actual resident and cumulative uploaded bytes.

The producer also keeps each probe ray's primary hit, 4 bytes per ray, allocated when it is created: 351 KiB for 702 probes at 128 rays and at most 16 MiB at the 4,096-probe, 1,024-ray limit. A light change then re-runs only each hit's lighting, and a moved mesh traces only the rays it can affect, so probe updates after a change cost a fraction of the initial bake while producing the same grid.

Start with a small grid and around 16–72 probes per update so CPU ray tracing stays within your frame budget. Larger scenes or higher ray counts should run on a worker via `zorzajs/gi/worker` so updates never stall rendering. See [bench/results](../../bench/results/README.md) for measured hardware diagnostics.

Stock opaque and masked PBR surfaces receive diffuse GI. Metal-only, unlit, baked-lightmapped and outside-grid controls keep their existing light response. Glass, blended materials and custom material hooks keep their usual shading. Existing direct light, ambient light and specular reflections retain their own paths. Place probes on both sides of important walls and compare received light across thin partitions.

If a backend cannot fit the requested grid alongside the scene materials, the caps report `supported: false` and provide a reason. The scene keeps rendering its ordinary lighting. Destroy it to release the grid with the scene resources.

[Producer and receiver API](../reference/api/gi.md)
