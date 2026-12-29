# Diffuse global illumination

A world-space probe grid carries light reflected by opaque surfaces. A colored wall can tint a nearby floor even when the camera faces away from the wall. The CPU traces the rays and WebGPU or WebGL 2 samples the grid.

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
  materials: parts.map((part, i) => ({ name: `matte-${i}`, color: part.albedo })),
  statics: parts.map((part, mesh) => ({ mesh, position: part.position })),
  lights: [{ ...lamp, castShadows: true }],
}, { irradianceGrid: gi.bake() });

const camera = engine.createCamera({ position: [2.8, 2.2, 4], target: [0, 0.7, 0] });
requestAnimationFrame(now => engine.frame(scene, camera, now));
```

End the grid on the faces of the floor, walls and ceiling. With solid walls it may go past them by less than half their thickness: the producer moves those probes into the room. Behind a wall that is a single face, probes stay dark and darken the wall.

Without a sky, surfaces outside the grid receive no light from it and reflect none in later bounces.

Use [`bounces`](../reference/api/gi.md#bounced-light) for up to eight additional generations of reflected light.

The initial bake above is synchronous. Run it before interactive work, or use the worker-backed producer below. The synchronous producer can also run in Node to make a pre-baked grid.

## Make the producer's input from the scene

`diffuseGiMeshes` turns `SceneContent` into the producer's meshes. It places every static, reads each triangle's colour from its textures and groups the triangles into entries.

To pass the same content to `diffuseGiMeshes` and `createScene`, store meshes and materials in arrays and refer to them by numeric index. You can still select a dynamic mesh by its `name`, as with the door below.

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
- The call counts all placements against `maxTriangles`, up to 262,144 triangles. For [cluster meshes](../reference/api/cluster-lod.md), load the complete hierarchy and match `raysPerProbe` to the producer. A GI proxy can then reduce geometry independently of the camera.
- Compressed textures and view targets cannot be read. In Node, images and encoded bytes cannot be read either, because Node has no 2D canvas.
- An unreadable texture counts as half its factor, and you get a warning. Set that material's colour with `options.albedo`.
- `setMeshTransform` moves and turns a dynamic mesh. Nothing scales or deforms it.
- Blended, glass and unlit materials are left out, and so are masked materials that are mostly empty.

[Reference](../reference/api/gi.md#from-scene-content)

## Light a room with a moving lamp

1. Give the walls separate UV2 charts. [Bake lightmaps](../reference/api/gi.md#baking-lightmaps) with the stationary lights and sky. Keep the sun in the scene for direct light and shadows. Only its reflected light belongs in the bake.
2. Build a second grid for the moving lamp. Leave out the sky and stationary lights. A spot uses the same position, direction and cone angles in the scene and the GI producer. The producer's first generation already picks up the reflection from a lit wall.
3. Set `addToLightmaps: true` on the lamp's grid when you pass it to the scene. When a door moves, update its pose in both places. The lamp's bounce changes when the grid updates. Moving a wall used in the original bake requires a new bake.
4. Check the [room example](../../examples/cluster-gi-check/README.md) with the spot on, turned away and behind a blocker. Switching the lamp off should restore the original baked colour on the receiver.

## Update after a light or object moves

Send each light or pose change to both the scene and the producer. Solve a few probes before each frame. Reuse the update record and upload descriptor to avoid allocating them per frame.

```ts
function moveLamp(position: readonly [number, number, number]): void {
  lamp = { ...lamp, position };
  scene.lights[0].set({ ...lamp, castShadows: true });
  if (scene.irradianceGridCaps?.supported) gi.setLight(0, lamp);
}

const solved = { start: 0, count: 0, complete: false, rays: 0 };
const upload = { irradiance: gi.grid.irradiance, visibility: gi.grid.visibility, offsets: gi.grid.offsets, firstProbe: 0, probeCount: 0 };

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

Use the synchronous producer’s options as `definition`. For [spatial updates](../reference/api/gi.md#spatial-updates), the dynamic producer skips probes outside the affected area.

Call `updateGi()` before drawing each frame. A call dispatches work and can return zero completed ranges, even with probes still pending. Consume every range it returns, including blackouts with `stale: 'dark'`. With bounces enabled, a probe retains its previous irradiance or blackout until its final gather.

Use `await gi.settle()` when a capture or export needs the converged field. An initial `bake()` or a re-bake produces a whole grid for upload. Call `disposeGi()` after the last update.

Serve the worker script from the application's origin. A sandboxed iframe needs a non-opaque origin and a policy that permits the script. The producer uses transferable buffers and works without cross-origin isolation. Each worker builds its own scene and acceleration structures and keeps hits for its assigned probes. The main thread also keeps a scene and hit cache for fallback, so budget memory for both.

The [worker check](../../examples/gi-worker-check/README.md) compares settled images on WebGPU and WebGL 2. For a fixed-schedule producer use `createWorkerDiffuseGi`, and for Node workers or custom message channels call `serveDiffuseGi(scope)` from `zorzajs/gi/worker`. See the [API reference](../reference/api/gi.md#worker-backed-producers) for scheduling and failure recovery.

## Budget and inspect

Each probe stores 120 bytes of irradiance and visibility plus 12 bytes of offsets. The receiver packs them into 128 bytes per probe plus a 64-byte grid header. WebGL 2 pads its resident texture to whole rows. A 16-probe update submits 2,048 packed bytes. Check `scene.irradianceGridCaps` for actual resident and cumulative uploaded bytes.

The producer also keeps each probe ray's primary hit, 4 bytes per ray, allocated when it is created: 351 KiB for 702 probes at 128 rays and at most 16 MiB at the 4,096-probe, 1,024-ray limit. A light change then re-runs only each hit's lighting, and a moved mesh can reuse unaffected hits.

Start with a small grid and around 16–72 probes per update so CPU ray tracing stays within your frame budget. Larger scenes or higher ray counts should run on a worker via `zorzajs/gi/worker` to move tracing off the main thread. See [bench/results](../../bench/results/README.md) for measured hardware diagnostics.

Stock opaque and masked PBR surfaces receive diffuse GI. Fully metallic and unlit surfaces keep their existing lighting.

A lightmapped surface can opt into a separate grid with `addToLightmaps: true` for a moving lamp. Leave sky and baked lights out of that grid. Glass and blended materials keep their usual shading. Lit opaque and masked hooks can [opt in](../reference/api/gi.md#rendering-the-grid). When you pass `sky`, the grid replaces [ambient light](../reference/api/gi.md#rendering-the-grid) where probes see the surface. Place probes on both sides of important walls and compare received light across thin partitions.

If a backend cannot fit the requested grid alongside the scene materials, the caps report `supported: false` and provide a reason. The scene keeps rendering its ordinary lighting. Destroy it to release the grid with the scene resources.

[Producer and receiver API](../reference/api/gi.md)

## Light a level of many rooms

A grid lies along the world axes, and a set holds at most four. A level of many rooms takes [probe boxes](../reference/api/probe-boxes.md) instead: one box for each room, each with its own turn and spacing, added and removed with its zone.

Let the boxes of two rooms overlap at their doorway by their fade width. Boxes that only touch leave a dark line there, or let the ambient light through.

## Choose geometry and lighting for a room

Use [baked HDR lightmaps](../reference/api/gi.md#baking-lightmaps) for fixed walls with unique UV2 coordinates. Keep direct sunlight and its shadow map live. Capture reflected light in a regular probe grid for moving objects. Keep a moving spotlight in its own producer when the room already has baked lighting. Deploy the main bundle and `zorzajs/gi/worker` together so their protocol versions match.

Supply [cluster meshes](../reference/api/cluster-lod.md) and pass the same `raysPerProbe` to `diffuseGiMeshes` and the producer. Set `clusterProxy: false` to compare a full-resolution reference. Thin walls and small openings deserve this check before shipping a room.
