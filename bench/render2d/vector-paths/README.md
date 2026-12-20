# Vector paths and PixiJS Graphics

The [2D entry](../../../docs/reference/api/2d.md) exports paths and indexed meshes. The comparison checks the same geometry after drawing, editing and undoing a change.

```ts
import { createMesh, createPath2D } from 'zorzajs/2d';

const path = createPath2D()
  .poly([0,0, 100,0, 100,100, 0,100])
  .poly([20,20, 80,20, 80,80, 20,80]);
const data = path.tessellate({
  fill: [0,1,1,1],
  stroke: { width: 2, color: [1,1,1,1] },
});
const mesh = createMesh(data);
// Include mesh in the scene's shapes and await scene.ready.
```

The cache holds one tessellation per path. Coordinates use local units.
Use moveTo, lineTo, quadraticCurveTo, bezierCurveTo and closePath to build
contours. The tolerance defaults to 0.25 local units. A new contour requires
moveTo. Fill closes open contours and applies even-odd. Strokes have butt
caps and miter joins with a bevel fallback. Paint can also be a linear
gradient with start, end and ordered [offset, Color2D] stops. Colors use
straight linear RGBA. Multiple edges in one vertical band can entail
quadratic intersection work. Curves stop at depth 16 with an error.

A static mesh borrows the cached arrays. For edits allocate a separate mesh
with enough positions, colors and indices for every pose. Call
updatePathMesh(mesh, path.tessellate(style)) from zorzajs/2d on
changes only. It sets indexCount, supports empty paths and rejects capacity
overflow before copying. The renderer uploads entire dirty streams.

## Functional comparison

Run tools/bench/pixi-vectors.ts through the shared h3 runner with the
absolute path of the installed pixi.js package as its first argument.
It bundles production code, checks PixiJS 8.23.0 and requires exact RGBA
at 448 × 224 on WebGL 2 and WebGPU for initial draw, reuse, edit and undo.
Each engine draws a concave polygon with a hole, a mitered outline, a
gradient and a closed quadratic/cubic curve. Only the quadratic control
point changes. The ramp uses the same browser Canvas gradient input at
256 texel centers, converted to linear light for vertex colors. The test
never feeds pixels from either renderer to the other. The curve uses
0.005 local tolerance and Pixi smoothness 0.995.

## Timed comparison

Run each combination of backend, workload and mode in its own empty output directory.
Use `webgl2` or `webgpu`, `edit` or `reuse`, and `cpu` or `gpu`.
The argument points at the installed package containing `dist/pixi.min.mjs`.

```sh
vendor=.shots/pixi823/node_modules/pixi.js
backend=webgl2
workload=edit
mode=cpu
out=.shots/vectors-$backend-$workload-$mode
for group in 1 2 3 4 5 6 7 8 9; do
  node tools/bench/pixi-vectors.ts "$vendor" --backend "$backend" --workload "$workload" --mode "$mode" --out "$out" --group "$group" || exit 1
done
node tools/bench/pixi-vectors.ts "$vendor" --backend "$backend" --workload "$workload" --mode "$mode" --out "$out" --summary
```

The CPU edit includes clearing, rebuilding, tessellation, updating the mesh and submitting the draw.
The GPU run times the resulting draw on one renderer at a time.
Image checks and readback run outside the timed interval. A launch without `--group` or `--summary`
is diagnostic. Keep all nine groups on the same revision and machine.
