# Vector paths and PixiJS Graphics

This test branch exposes the path and indexed mesh APIs through `zorzajs/2d`.
Their release depends on the image and cost checks in section 20.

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

No timing runs here. For subsequent CPU controls use fixture.draw(false, ...)
for reuse and fixture.draw(true, ...) for edits separately, through render
submission. Keep readback and diagnostics outside timed sections. The
edited case includes clearing, rebuilding, tessellation and stream writes.
A performance verdict still needs paired controls and a GPU regression check.
