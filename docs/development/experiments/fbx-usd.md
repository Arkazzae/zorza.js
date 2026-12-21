# FBX and USD import, USDZ export

Experiment for the 0.9.0 plan row [FBX and USD family import, USDZ export](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can small, explicit subsets of FBX and USD be converted to glTF offline with correct units, axes, hierarchy and
materials, with every omission reported, at a size and upkeep that is worth it? Can a static glTF scene be written as
a USDZ that independent readers accept?

The subsets below were fixed before the code was written. Base commit: `ccb79671`. Code:
`examples/fbx-usd-experiment/`. Nothing is in `src/` or in the package exports.

## Subsets

### FBX import

Accepted: binary FBX with version 7400 to 7700, and ASCII FBX 7.4 to 7.7. The plan names 7.4 and 7.5; 7.7 uses the
same node layout as 7.5. Other versions are refused.

| Converted | Rule |
| --- | --- |
| Triangle and polygon meshes | Positions, normals, the first UV set, the first colour set, one material per polygon |
| Model hierarchy | Translation, rotation, scale, rotation order, pre and post rotation, rotation and scaling offsets and pivots. The chain has one scale, so it is an exact translation, rotation and scale |
| Geometric transforms | Baked into that model's copy of the mesh, so children do not inherit them |
| Inherit types | RSrs as written. RrSs and Rrs are exact under a uniform parent scale; under a non-uniform one they are converted as RSrs and reported |
| Units and axes | `UnitScaleFactor` (default 1, meaning 1 cm) and the three axis settings, applied by one root node |
| Materials | Lambert and Phong diffuse, emissive and opacity; shininess becomes a roughness and specular colour is reported |
| Textures | Diffuse, emissive and normal map references, resolved from embedded content or through a caller's resolver; PNG and JPEG |
| Visibility | `Visibility` of a model becomes node visibility |

Reported as losses, not converted: skins, blend shapes, animation, cameras, lights, further UV and colour sets,
tangents, smoothing groups, line and NURBS geometry, layered textures and texture UV transforms. Skeletons and
animation are not part of this experiment; limb nodes stay as empty nodes.

### USD import

Accepted: `usda` text, and `usdz` whose first layer is `usda`. A `usdc` crate, alone or in a `usdz`, is refused with a
message that names the format.

| Converted | Rule |
| --- | --- |
| `Xform`, `Scope` and typeless prims | Hierarchy and `visibility` |
| `xformOps` | translate, scale, single-axis and three-axis rotations, orient, transform, `!invert!`, `!resetXformStack!`. Where the product has shear the ops become a chain of nodes; a sheared `transform` matrix is reported |
| `Mesh` | points, polygon faces, normals, the `st` primvar (or the first 2D texture coordinate), `displayColor`, `orientation`, `doubleSided`, face `GeomSubset`s for materials |
| `UsdPreviewSurface` | diffuse, emissive, metallic, roughness, opacity, opacity threshold, ior, clearcoat, normal and occlusion, with `UsdUVTexture` PNG and JPEG inputs |
| Stage metadata | `upAxis` (default Y), `metersPerUnit` (default 0.01), applied by one root node |

Reported: composition arcs (references, payloads, sublayers, inherits, specializes, variants), `over` and `class`
prims, time samples (the first sample is used where there is no default), subdivision surfaces (the control cage is
imported), skeletons, cameras, lights and other prim types, UV transforms, and metallic and roughness textures that
are not channels of one image.

### USDZ export

Input: a static glTF 2.0 binary (`.glb`), so the engine's scene content goes through `exportGltf` first. Output: an
uncompressed zip with 64-byte aligned data, a `usda` layer first and the textures beside it. Meshes, node transforms,
visibility, `UsdPreviewSurface` materials and PNG or JPEG textures. Cameras, lights, skins, animation, morph targets,
vertex alpha, further UV sets and other image types are reported.
