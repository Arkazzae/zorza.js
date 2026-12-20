# Indexed 2D meshes

Import the mesh helpers from `zorzajs/2d`. Use a nearest RGBA texture. The mesh belongs to one scene, draws at its shape layer and releases its texture reference on scene destruction. Coordinates are in world units. The first UV pair starts at the top left. Each color is straight linear RGBA. Without a texture, the vertex colors supply the paint. The scene uses alpha blending and draws both windings. The transparent canvas mode excludes all shape batches, including meshes.

```ts
import { createMeshGrid, projectQuad } from 'zorzajs/2d';

const panel = createMeshGrid(texture, 33, 17);
const scene = engine.createScene({ shapes: [panel] });
await scene.ready;
projectQuad(panel, 33, [490, 200, 1430, 200, 1800, 920, 120, 920]);
panel.uvs[0] = 0.02;
panel.changed('uvs');
engine.render(scene, camera);
```

For a ribbon use a grid with two rows and one column per point. Call `updateRope(mesh, points, width)` with the centerline in order. Both helpers flag positions and leave UVs untouched. Perspective uses a homography sampled at grid vertices. More subdivisions reduce interpolation error.

For arbitrary triangles pass `createMesh({ positions, uvs, colors, indices, texture, layer })`. Only positions and indices are required. The mesh borrows fixed-length Float32Array streams and Uint32Array index triples. Keep every index in range, including the unused tail. Set `indexCount` to a multiple of three to draw a prefix, or zero to hide it. `clear()` sets it to zero. Call `changed('positions')`, `changed('uvs')`, `changed('colors')` or `changed('indices')` after edits. Plain `changed()` marks all four streams. The next visible draw uploads each marked stream once. Compare cumulative `uploadBytes` and `uploadWrites` before and after the frame. Engine instance bytes include these writes.

## PixiJS comparison

Use the [isolated PixiJS 8.23.0 install](../pixi-compare/README.md#production-comparison). Each output directory must be empty. Use the shared functional queue only for images. Reserve timing separately.

```sh
for mesh in rope grid quad; do
  node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --images --out ".shots/$mesh-images"
  node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --images --fallback --out ".shots/$mesh-fallback"
done
```

The rope has 129 points and uses MeshRope. The grid and perspective quad have 33 × 17 vertices and use MeshPlane and PerspectiveMesh. Both engines rewrite positions and normalized UV pairs on every update. Four phases and a replay require exact RGB and opaque alpha at 1920 × 1080. The comparison checks coverage and motion, then separately counts a changed frame. The WebGPU counter includes 16 bytes for the camera. WebGL 2 direct presentation requires an SRGB8_ALPHA8 drawing buffer, a single draw and no intermediate texture. The fallback run pre-opens an opaque context and requires a second draw plus an 8,294,400-byte presentation target. Check the reported drawing buffer format in the normal series before claiming direct coverage.

## CPU and GPU A/A procedure

Run only after the functional checks pass and timing is scheduled. Run each command in its own exclusive h3 slot on the same revision and hardware. Repeat the commands for `grid` and `quad` with fresh output directories. Never combine launches across runs or presentation paths.

```sh
mesh=rope
node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --controls --paints 32 --out ".shots/$mesh-cpu32"
node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --controls --paints 8 --out ".shots/$mesh-cpu8"
node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --controls --gpu webgpu --out ".shots/$mesh-gpu"
node tools/bench/pixi-tiling.ts --mesh "$mesh" --pixi .shots/pixi823 --controls --gpu webgl2 --out ".shots/$mesh-gl"
```

CPU uses nine groups of four fresh browsers per backend, with rotating A/B/C/D order. Each browser runs both engines with alternating submission order for 16 warmup and 48 measured pairs. The 32-update series decides CPU submission cost. Keep the 8-update series as a sensitivity check. GPU uses five launches per group, placing PixiJS beside A and alternating their order. Each launch covers a single engine during the timed window, with 16 warmup and 48 measured frames. WebGPU records pass busy time and WebGL records elapsed query time.

Inspect `machine.json`, individual reports and `summary.json` together. The shared controls use the first five Zorza B/A ratios to set the margin to the larger of 5% and p90 absolute deviation from one. Independent D/C checks at five and nine pairs must tie inside the margin. A failed control leaves the result incomplete. A win requires eight of nine PixiJS/A ratios above one and a median of at least one plus the margin. Check GPU regression separately, using the same presentation path. Keep Chrome version, flags, renderer, driver, build hashes, counters and the h3 load log with the results.

## Allocation check

```sh
node --expose-gc --no-concurrent-recompilation --no-concurrent-osr --no-concurrent-sparkplug test/2d/mesh-alloc-probe.ts
```

The V8 probe updates all three geometries and UV streams, then submits indexed draws through each backend. Driver operations are stubbed to exclude fake call logs. It measures the warmed JS mesh path, excluding canvas presentation, frame scheduling and native driver memory.
