# Diffuse global illumination

> [!WARNING]
> Diffuse GI is experimental. It first shipped in 0.7.0 outside that release's milestones, and its update cost has not qualified against a matched-quality alternative on the release machine. `zorzajs/gi` and `irradianceGrid` may change in a later minor release. A scene without `irradianceGrid` is unaffected. [Known limits in 0.7.2](../development/release-notes-0.7.2.md#experimental-and-known-limits)

Use a world-space probe grid to carry light reflected by opaque surfaces. A coloured wall can tint a nearby diffuse surface while the camera faces away from the wall. The producer traces on the CPU the light that direct lights, emissive meshes and an optional constant sky leave at each probe ray's hit, weighted like the engine's own dielectric diffuse. The `bounces` option adds up to eight further generations of light bounced off that field. The renderer samples the result on WebGPU or WebGL 2. For scenes where a change reaches only part of the grid, `createDynamicDiffuseGi` re-solves only the probes the change can affect ([Spatial updates](../reference/api/gi.md#spatial-updates)).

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
  bounds: { min: [-2.4, 0.05, -2.7], max: [2.4, 2.8, 2.7] },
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

The initial bake is synchronous. Run it before interactive work or solve the producer's grid in a worker and send the completed records to the renderer. The same producer can run in Node to make a pre-baked grid.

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

## Budget and inspect

The producer holds 120 bytes per probe for six RGB lobes and six two-component visibility moments. The receiver packs them into 128 bytes per probe plus a 64-byte grid header. WebGL 2 pads its resident texture to whole rows. A 16-probe update submits 2,048 packed bytes. Check `scene.irradianceGridCaps` for actual resident and cumulative uploaded bytes.

The producer also keeps each probe ray's primary hit, 4 bytes per ray, allocated when it is created: 351 KiB for 702 probes at 128 rays and at most 16 MiB at the 4,096-probe, 1,024-ray limit. A light change then re-runs only each hit's lighting, and a moved mesh traces only the rays it can affect, so probe updates after a change cost a fraction of the initial bake while producing the same grid.

Start with a small grid and around 16 probes per update. In the 702-probe room diagnostic on the Ryzen 9 9900X h3 host, 128 rays per probe took about 35 ms for the initial CPU bake. Updating 72 probes had a median of 3.08 ms and a maximum of 3.79 ms across 50 update ranges. It took ten updates to refresh the grid after a change. Those figures cover the standalone CPU solve. Browser drawing and upload costs are separate, and the fixture does not establish a release-machine timing. The room fixture and producer samples are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), as `bench/results/070-gi-producer-h3.json`.

Stock opaque and masked PBR surfaces receive diffuse GI. Metal-only, unlit, baked-lightmapped and outside-grid controls keep their existing light response. Glass, blended materials and custom material hooks keep their usual shading. Existing direct light, ambient light and specular reflections retain their own paths. Place probes on both sides of important walls and compare received light across thin partitions.

If a backend cannot fit the requested grid alongside the scene materials, the caps report `supported: false` and provide a reason. The scene keeps rendering its ordinary lighting. Destroy it to release the grid with the scene resources.

[Producer and receiver API](../reference/api/gi.md)
