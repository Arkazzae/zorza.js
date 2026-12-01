# Content, Geometry, Models, and Normal Maps API

Exported from `zorzajs` (with primitives under `geometry.*`) and `zorzajs/geometry` (bare primitive, curve, model, and builder names; runs under Node as well).

## Scene content (`SceneContent`)

```ts
interface SceneContent {
  meshes: readonly MeshDesc[];
  textures: readonly TextureDesc[];
  materials: readonly MaterialDesc[];
  statics: readonly StaticInstanceDesc[];
  lights: readonly LightDesc[];
  lightmaps?: LightmapSetDesc;
}
```

| Descriptor | Fields |
| --- | --- |
| `StaticInstanceDesc` | `mesh`, `position`, `rotation` (unit quat), `scale` (number or `[sx, sy, sz]`, non-zero), optional `materials`, `tint`, `lightmap`, `lightMask`, `castShadows`, `morphWeights` |
| `MaterialDesc` | Required: `name`, `baseColorFactor`, `emissiveFactor`, `roughnessFactor`, `metallicFactor`, `normalScale`, `occlusionStrength`, `alphaMode` (`'opaque' \| 'mask' \| 'blend' \| 'additive'`), `alphaCutoff`, `doubleSided`. Optional: `baseColorTexture`, `normalTexture`, `ormTexture`, `emissiveTexture`, `unlit`, `specular` (`MaterialSpecular`), `fog`, `wrap` (`'repeat' \| 'clamp'`), `sampler` (`MaterialSampler`), `uvScaleOffset`, `normalUv`, `ormUv`, `emissiveUv`, `uvBaked`, `animatedUv` (`TextureSlot[]`: the slots `Scene.setTextureTransform` may move, fixed at scene build), `baseColorUv` (the starting base-color placement, only when `'baseColor'` is animated) |
| `TextureDesc` | `name`, `usage` (`'baseColor' \| 'emissive' \| 'normal' \| 'orm' \| 'specular'`), `colorSpace` (`'srgb' \| 'linear'`), optional `mipmaps` (`true`), plus either `image` (`ImageBitmap \| HTMLCanvasElement \| OffscreenCanvas \| ImageData \| TexturePixels`) or `bytes` + `mime` |
| `LightDesc` | `kind` (`'point' \| 'spot' \| 'directional'`), `position`, `range`, `color`, `intensity`, `layer` (`0–7`), optional `direction` (`[0, -1, 0]`), `innerAngle`, `outerAngle`, `channels`, `castShadows`, `shadow` (`ShadowDesc`) |
| `MeshDesc` | Quantized `static` (24 B) or `skinned` (32 B) vertex buffer, indices (`uint16`/`uint32`), `aabbMin`/`aabbMax`, `uvMin`/`uvMax`, `submeshes`, optional `boundsMin`/`boundsMax`, `vertexColors`, `morph` (`MorphDesc`), `indicesChecked` |

## Mesh builders (`buildMesh`, `buildMeshes`)

| Export | Signature | Behavior |
| --- | --- | --- |
| `buildMesh` | `(input: MeshInput) => MeshDesc` | Encodes static/skinned mesh (`uint16` ≤ 65,535 verts; set `wideIndices: true` for `uint32`). Preserves vertex/triangle order. |
| `buildMeshes` | `(input: MeshInput) => MeshDesc[]` | Splits > 65,535 vertices into `<name>/0`, `<name>/1`, ... sharing one quantization box and UV range. |

### `MeshInput`

| Field | Type / Length | Default | Notes |
| --- | --- | --- | --- |
| `name` | `string` | required | Used in errors and `scene.spawn(name)` |
| `positions` | `ArrayLike<number>` (`3n`) | required | Meters |
| `indices` | `ArrayLike<number>` (`3k`) | required | CCW triangles |
| `normals` | `3n` | auto smooth | Normalized; zero normal throws |
| `uvs` | `2n` | `0` | Top-left origin |
| `tangents` | `4n` | generated | `(x, y, z, sign)`; splits mirrored UV seams when auto-generated |
| `lightmapUvs` | `2n` | `0` | In `[0, 1]`; not with `colors` |
| `colors` | `4n` | none | Linear RGBA (`Uint8Array` `0..255` or floats `[0, 1]`); not with `lightmapUvs` |
| `joints`, `weights` | `4n` each | none | Both required for skinned layout; joints `0..255` |
| `submeshes` | `readonly SubmeshInput[]` | single range | `{ firstIndex, indexCount, material }`; not with `material` |
| `material` | `number` | `0` | Single-submesh material index |
| `wideIndices` | `boolean` | `false` | `buildMesh` only |

## Primitives and curves (`geometry.*` / `zorzajs/geometry`)

Parameters, order, and defaults match Three.js r187 (with `v = 1 - three.v`). Every primitive returns `Geometry` (`{ positions, normals, uvs, indices, groups }`).

| Export | Signature |
| --- | --- |
| `box` | `(width = 1, height = 1, depth = 1, widthSegments = 1, heightSegments = 1, depthSegments = 1)` |
| `sphere` | `(radius = 1, widthSegments = 32, heightSegments = 16, phiStart = 0, phiLength = 2π, thetaStart = 0, thetaLength = π)` |
| `cylinder` | `(radiusTop = 1, radiusBottom = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `cone` | `(radius = 1, height = 1, radialSegments = 32, heightSegments = 1, openEnded = false, thetaStart = 0, thetaLength = 2π)` |
| `capsule` | `(radius = 1, height = 1, capSegments = 4, radialSegments = 8, heightSegments = 1)` |
| `plane` | `(width = 1, height = 1, widthSegments = 1, heightSegments = 1)` (XY plane facing `+Z`) |
| `circle` | `(radius = 1, segments = 32, thetaStart = 0, thetaLength = 2π)` |
| `ring` | `(innerRadius = 0.5, outerRadius = 1, thetaSegments = 32, phiSegments = 1, thetaStart = 0, thetaLength = 2π)` |
| `torus` | `(radius = 1, tube = 0.4, radialSegments = 12, tubularSegments = 48, arc = 2π, thetaStart = 0, thetaLength = 2π)` |
| `torusKnot` | `(radius = 1, tube = 0.4, tubularSegments = 64, radialSegments = 8, p = 2, q = 3)` |
| `lathe` | `(points: Vec2Like[] = [[0, -0.5], [0.5, 0], [0, 0.5]], segments = 12, phiStart = 0, phiLength = 2π)` |
| `tube` | `(path: Curve, tubularSegments = 64, radius = 1, radialSegments = 8, closed = false)` |
| `tetrahedron`, `octahedron`, `icosahedron`, `dodecahedron` | `(radius = 1, detail = 0)` |
| `polyhedron` | `(vertices, indices, radius = 1, detail = 0)` |
| `catmullRomCurve` | `(points: Vec3Like[], closed = false, curveType = 'centripetal', tension = 0.5)` |
| `quadraticBezierCurve`, `cubicBezierCurve` | `(v0, v1, v2)`, `(v0, v1, v2, v3)` |

## Models (`createModel`)

- `createModel() => Model`
- `Model.add(part: GeometryInput | Model, options?: PartOptions) => Model` (chainable)
- `Model.group(options?: Transform) => Model`
- `Model.toMeshInput(name, options?: BuildOptions) => BakedMeshInput`
- `Model.build(name, options?: BuildOptions) => MeshDesc`

`Transform` accepts `position`, `rotation` (`[x, y, z]` or `[x, y, z, order]`), `quaternion` (`[x, y, z, w]`), and `scale` (number or `[sx, sy, sz]`, non-zero). `PartOptions` extends `Transform` with `material` (`number | number[]`), `color` (`0xRRGGBB | '#rrggbb' | '#rgb' | [r,g,b,a?]`), and `flat`. `BuildOptions` accepts `flat` (`false`), `colors` (auto-enabled if any part is colored), and `wideIndices` (`false`).

## Normal maps (`normalMapFromHeight`)

```ts
normalMapFromHeight(height: HeightSource, options: NormalMapOptions): TexturePixels
```

`HeightSource` accepts `{ width, height, data }` (`Float32Array` 1/texel, `Uint8Array` 1/texel or 4/texel RGBA), `ImageData`, `HTMLCanvasElement`, `OffscreenCanvas`, or `ImageBitmap`. `NormalMapOptions` takes `strength` (required relief depth as a fraction of texture width), `wrap` (`'repeat' | 'clamp'`, default `'repeat'`), `channel` (`'r' | 'g' | 'b' | 'a'`, default `'r'`), and `invertY` (`false`, keeping +Y green up).
