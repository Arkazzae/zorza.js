// Package entry `zorzajs/geometry` (ARCHITECTURE §10): meshes built in code without the renderer. The primitive
// generators with three.js's names, parameters and defaults (primitives.ts), a box with rounded edges, hard edges
// as line segments, projected decals, flat and extruded meshes from 2D
// outlines with holes (outline.ts), the curves a tube follows (curves.ts), models built from placed parts
// (model.ts) and the mesh builder they end in (mesh-builder.ts).
// `zorzajs` exports the same as the namespace `geometry` (src/engine.ts), so `geometry.box(1, 1, 1)` there;
// here the names are bare, and `zorzajs/physics` has a `box`, `sphere`, `capsule`, `cylinder` and `plane` of its
// own (collision shapes, half extents): import one module as a namespace when a file needs both.
//
// Only re-exports: nothing here runs at module load. Pure code: it imports under Node and in a worker.

export {
  box, capsule, circle, cone, cylinder, dodecahedron, icosahedron, lathe, octahedron, plane, polyhedron, ring, sphere, tetrahedron,
  torus, torusKnot, tube,
  type BoxOptions, type CapsuleOptions, type CircleOptions, type ConeOptions, type CylinderOptions, type LatheOptions,
  type PlaneOptions, type PolyhedronOptions, type RingOptions, type SphereOptions, type TorusKnotOptions, type TorusOptions, type TubeOptions,
  type Geometry, type GeometryGroup, type Vec2Like,
} from './primitives.ts';
export { roundedBox, type RoundedBoxOptions } from './rounded-box.ts';
export { edges } from './edges.ts';
export { decal, type DecalOptions } from './decal.ts';
export { path, shape, type Path, type OutlineShape } from './shape.ts';
export { extrude, outline, type ExtrudeOptions, type OutlineOptions, type RingInput, type OutlineInput } from './outline.ts';
export { catmullRomCurve, cubicBezierCurve, quadraticBezierCurve, type CatmullRomCurve, type Curve, type CurveType, type Vec3Like } from './curves.ts';
export {
  createModel,
  type BakedMeshInput, type BuildOptions, type ColorLike, type EulerOrder, type GeometryInput, type Model, type PartOptions, type Transform,
} from './model.ts';
export {
  createTessellationController, tessellate, type HeightDisplacement, type TessellationOptions, type TessellationProjection,
  type TessellationController, type TessellationControllerOptions,
} from './tessellate.ts';
export { buildMesh, buildMeshes, type MeshInput, type MeshRanges, type SubmeshInput } from './mesh-builder.ts';
export { buildAlignedMesh, buildAlignedMeshes } from './aligned-mesh.ts';
export type { MeshDesc, SubmeshDesc } from '../scene-contract/content-types.ts';
export type { VertexAttributeInput } from './vertex-attributes.ts';
export { compactAttributes } from './vertex-attributes.ts';
export type { VertexAttributeFormat } from '../scene-contract/content-types.ts';
export type { IndexFormat, VertexAttributeDesc, VertexLayoutName } from '../scene-contract/content-types.ts';
