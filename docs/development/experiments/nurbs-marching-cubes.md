# NURBS surfaces and Marching Cubes

Experiment for the 0.9.0 plan row [NURBS and Marching Cubes](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can NURBS surfaces and Marching Cubes give ordinary engine meshes with identical patch seams, correct normals, closed
surfaces and a bounded output? What do they cost beside the generators the engine already has?

## What the engine already covers

Checked by searching `src`, `docs`, `examples` and `bench`: there is no NURBS, B-spline surface or isosurface code.

- `sphere`, `torus`, `cylinder`, `lathe` and `tube` in `zorzajs/geometry` already build surfaces of revolution and
  swept tubes, with analytic or profile normals. Rational surfaces add nothing for those shapes.
- `curves.ts` has Catmull-Rom and Bézier curves for `tube`. It has no weights and no surfaces.
- `tessellate` subdivides an existing triangle mesh and displaces it. It has the `maxTriangles` limit followed here.
  It does not change which parts of a mesh are connected.
- `VolumeObject` density is fog that is drawn, not a surface that is meshed.

## Set-up

Base commit `5258be72`. Code at the time: `examples/nurbs-marching-cubes-experiment/`, nothing in `src/` or in the
package exports. Since the decision below, NURBS is in `examples/nurbs-experiment/` and Marching Cubes in
`src/asset/marching-cubes.ts`; the commands name the present files. Linux 6.18, 20 threads, RTX 4070 SUPER, Node 26.15, other builds running at the same time (load average 22 to 25), so every
time below is preliminary.

```
node --test test/examples/nurbs-experiment.test.ts test/asset/marching-cubes.test.ts
node examples/nurbs-experiment/measure.ts
node tools/build.ts
node tools/shot.ts --page examples/nurbs-experiment/index.html --url-params "backend=webgl2"
node tools/shot.ts --page examples/marching-cubes-check/index.html --url-params "backend=webgl2"
```

## Rules

Both produce the `Geometry` that `zorzajs/geometry` returns, which `buildMesh` takes.

### NURBS

- Degree 1 to 7 in each direction, clamped knot vectors, interior knots repeated at most degree times, positive
  weights. Anything else is refused by name. Trimming curves are out of scope.
- Derivatives are analytic: the B-spline derivative on homogeneous coordinates, then the quotient rule.
- The normal is `du × dv`. Where that vanishes, such as at a sphere's pole, it is the normal a step of 10⁻⁶ towards
  the middle of the domain: the limit from inside the patch. A patch with no normal there either is refused.
- **Seam rule:** the samples on a patch side depend only on that side's curve (degree, knots, control points,
  weights) and its segment count. A strip of triangles joins the side to the interior grid, so the interior density
  is free. The curve is read in a fixed direction, so a neighbour that stores it backwards gets the same numbers.
  Several patches tessellated together give a shared side the larger of the counts asked for. Knots are rounded to
  multiples of 2⁻³² after normalising.
- A side whose control points are equal is one point, and the triangles it would flatten are left out.
- Output is bounded by `maxTriangles`. The count is computed from the densities and refused before allocation.
  Densities are limited to 4096 segments.

### Marching Cubes

- Inside is `value > iso`. The surface is closed when no sample on the outer cell layer is inside.
- The 256-case table is built when the module loads, from one rule. Each face is walked counter-clockwise from
  outside; a segment starts where the walk goes inside and ends where it leaves. Two diagonal inside corners on a
  face are cut off separately, always. Segments chain into loops, and each loop is triangulated without a diagonal
  lying in a face. All 256 cases have such a triangulation.
- Vertices are shared through the lattice edge they lie on. A crossing is kept 1/1024 of a cell away from a sample,
  so a value equal to `iso` cannot collapse a triangle.
- Normals are the negated field gradient (central differences). Where it vanishes, the mean of the surrounding
  triangles.
- Triangles and vertices are counted first and `maxTriangles` is refused before the output is allocated. A field may
  hold at most 2²⁶ samples.
- Chunks give a lattice offset, not another origin, so that shared points are computed from the same integers. One
  margin layer of samples makes the normals on the shared layer identical too.
- Not handled: ambiguity inside a cell. The mesh stays closed but may join or separate differently from the
  trilinear field there.

## Results

### Checks

The 14 tests pass. Their expected values come from the analytic surfaces, finite differences, the Bernstein sum,
Euler's formula and a second statement of the face rule.

| Plan item | Evidence |
| --- | --- |
| Exact shapes | Sphere, torus and cylinder points are within 10⁻¹² of the surface at 41 × 41 parameters; normals match, poles included |
| Derivatives | Within 10⁻⁴ of central differences at 200 random points on each of three rational surfaces |
| Patch seams | Bit-identical positions for four density pairs, three edge counts, with the neighbour stored both ways; no unmatched edge on the seam |
| Closed surfaces | Every directed edge used once with its reverse once. Euler characteristic: sphere 2, torus 0, merged blobs 2, separate blobs 4, two diagonal samples 4 |
| Ambiguous cases | All 4095 non-empty patterns of two neighbouring cells, and 20 seeded random 10³ fields with more than 1000 ambiguous faces, are closed with positive volume |
| Chunks | Two chunks have the triangle count of the whole field, close up by position, and have equal positions and normals on the shared layer |
| Bounds | Limits one below the need are refused with the needed count |

### On the GPU

The page draws the results as ordinary meshes, lit from the camera with back faces culled, and reads the canvas back.
All 20 checks pass on WebGPU and on WebGL 2 (Chrome 158, RTX 4070 SUPER under gamescope), with no GPU errors and no
late compiles. No background pixel shows inside either sphere, in the torus ring, between two chunks or on the NURBS
seam, as one mesh or two. Three controls fail as they should: reversed winding draws the unlit far side, a removed cap
leaves a hole, and a seam sampled with 5 and 31 segments leaves a crack of about 340 pixels.

The mesh with reversed winding is not black: ambient light still reaches it (108 of 255 at the centre, against 219).

### A finding about seams between meshes

Equal `Float32Array` positions are not enough. `buildMesh` quantises positions to 16 bits over each mesh's own box, so
two patches or two chunks built as separate meshes get different stored positions on their seam. Either put them in
one mesh or give both the same `ranges`; the tests show both the difference and the cure on the stored bytes. Sharing
ranges spreads the 16 bits over the whole box, so large chunked terrains would lose precision.

### Size and time at equal error

The error is the largest distance from the analytic surface over points inside every triangle. Sphere radius 1; torus
radii 1 and 0.4. Times are the median of 15 runs after 3 warm-up runs. "Mesh" is the vertex and index bytes after
`buildMesh`. The Marching Cubes time includes sampling the field.

| Shape, error | Generator | Triangles | Geometry bytes | Mesh bytes | Time, ms |
| --- | --- | --- | --- | --- | --- |
| Sphere 0.01 | `sphere()` | 960 | 29 472 | 19 224 | 0.12 |
| Sphere 0.01 | NURBS | 960 | 29 472 | 19 224 | 0.89 |
| Sphere 0.01 | Marching Cubes | 1 340 | 37 584 | 24 168 | 0.69 |
| Sphere 0.003 | `sphere()` | 3 248 | 95 616 | 61 968 | 0.43 |
| Sphere 0.003 | NURBS | 3 248 | 95 616 | 61 968 | 3.46 |
| Sphere 0.003 | Marching Cubes | 4 796 | 134 352 | 86 376 | 2.64 |
| Sphere 0.001 | `sphere()` | 9 800 | 282 432 | 182 424 | 0.70 |
| Sphere 0.001 | NURBS | 9 800 | 282 432 | 182 424 | 10.12 |
| Sphere 0.001 | Marching Cubes | 14 300 | 400 464 | 257 448 | 8.53 |
| Torus 0.01 | `torus()` | 1 620 | 47 408 | 30 696 | 0.18 |
| Torus 0.01 | NURBS | 1 620 | 47 408 | 30 696 | 1.96 |
| Torus 0.01 | Marching Cubes | 3 888 | 108 864 | 69 984 | 1.47 |
| Torus 0.003 | `torus()` | 5 120 | 146 976 | 94 872 | 0.31 |
| Torus 0.003 | NURBS | 5 478 | 157 128 | 101 412 | 6.16 |
| Torus 0.003 | Marching Cubes | 13 024 | 364 672 | 234 432 | 7.79 |
| Torus 0.001 | `torus()` | 15 680 | 445 344 | 286 968 | 1.54 |
| Torus 0.001 | NURBS | 16 302 | 462 888 | 298 260 | 12.55 |
| Torus 0.001 | Marching Cubes | 40 160 | 1 124 480 | 722 880 | 25.54 |

At equal error the NURBS mesh is the built-in mesh, to within a few percent: both place a grid of points on the same
surface. Marching Cubes needs 1.4 to 1.5 times the triangles for the sphere and 2.4 to 2.6 times for the torus,
because its triangles follow the lattice and not the surface, and many are slivers.

NURBS generation is several times slower than the primitives: each point is evaluated on its own, with small arrays
allocated each time. Caching the basis per grid row and column is the obvious work before adoption; it was not done.
Primitive timings from two runs under this load differed by up to a factor of two.

### Code size

Minified with esbuild: `nurbs.ts` 7.0 kB (3.3 kB gzip), `marching-cubes.ts` 4.3 kB (2.1 kB gzip). No page of the
engine imports either, so no download changes.

## What is missing

- NURBS: trimming, adaptive density from an error target, shared edges that are only part of a neighbour's side
  (T-junctions), shared edges given with rescaled weights or refined knots, tangents beyond what `buildMesh`
  generates from uv, and any import format. Nothing authored by a modelling tool was tried.
- Marching Cubes: interior ambiguity, sharp edges and corners (a box field is rounded to the lattice), mesh
  simplification, material or colour fields, uv, unequal spacing per axis, incremental re-meshing and a GPU version.
- Normals along a shared NURBS edge come from each patch. Where the patches meet smoothly they agree up to rounding,
  not bit for bit.
- A Marching Cubes mesh above 65,535 vertices needs `wideIndices` or `buildMeshes`. Splitting by `buildMeshes` was
  not tried on these results.

## Decisions

**Owner's decision, 2026-12-23: adopted in 0.9.0 as experimental** (Marching Cubes only; NURBS is not adopted). The
entry is [`zorzajs/marching-cubes`](../../reference/api/marching-cubes.md), its tests
[`test/asset/marching-cubes.test.ts`](../../../test/asset/marching-cubes.test.ts) and its check page
[`examples/marching-cubes-check/`](../../../examples/marching-cubes-check/main.ts). The NURBS code and tests stay in
[`examples/nurbs-experiment/`](../../../examples/nurbs-experiment/main.ts). What changed since the experiment:

- Editable chunks: `createFieldChunk`, `editFieldChunks` and `chunkMeshInput`, re-meshed with `replaceMesh`. No engine
  code was needed.
- The seam rule below is answered by `chunkRanges`: equal chunks, a power-of-two step, at most 2^24 steps from the
  origin. A shared point then decodes to one float32 position. The precision that sharing one box over a whole terrain
  would lose is not lost: each chunk keeps its own box.
- Meshing is faster and keeps its scratch buffers. One edit of a 32-cell chunk takes about 2.5 ms in Node, so there is
  no worker entry.
- Still open: ambiguity inside a cell, levels of detail, material fields and a game that uses it.

The proposals as they were made:

**NURBS: do not adopt.** It works, but no game need is on record, the shapes games build in code are already covered
by the primitives, `lathe` and `tube` at the same triangle count and a lower cost, and glTF (the engine's input)
carries triangles, so an authoring tool tessellates before export. Revisit if a game has to generate free-form
surfaces at run time, and keep the edge-owned seam rule then.

**Marching Cubes: adopt later, for surfaces that a game changes or generates at run time** (digging, blobs, caves).
No existing function covers it. It should be its own entry, never in a start. Before adoption: a game that needs it;
a measure of re-meshing one edited chunk against a frame budget, in a worker; and an answer for chunk quantisation.
It should not replace the primitives for known shapes.
