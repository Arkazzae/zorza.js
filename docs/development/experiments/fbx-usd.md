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

## Set-up

Linux 6.18, 20 threads, Node 26.15, on a machine with other builds running (load average about 24), so every time
below is preliminary. Independent readers: Godot 4.7.2, headless, for FBX and GLB (its FBX reader is built on
ufbx); `USDLoader` of three.js 0.187 from `bench/.vendor` for USD and USDZ.

No Pixar tool was on the machine. A trial install of `usd-core` into a scratch virtualenv was refused by the
session's permission check and was not tried another way, so **no output was checked with `usdchecker`**, and none
was opened in Blender or Apple Quick Look. Babylon.js's USD loader needs browser workers and was not run.

```
node --test test/examples/fbx-usd-experiment.test.ts
```

The page `examples/fbx-usd-experiment/` converts a chosen file and lists the losses. It was built but not opened in
a browser. The corpus runs used throwaway scripts that are not in the repository.

## Files

None of these is in the repository.

| Set | Files | Source and licence |
| --- | --- | --- |
| Public FBX | 101 | `data/` of [ufbx](https://github.com/ufbx/ufbx), MIT or public domain by its `LICENSE`, with its `.obj` reference meshes |
| Local FBX | 178 paths, one of them a directory | Third-party asset packs already on the host, read in place; licences not checked |
| Public USD | 84 (70 `.usd`/`.usda`, 13 `.usdz`, 1 `.usdc`) | [usd-wg/assets](https://github.com/usd-wg/assets), Apache 2.0 at the repository root; single assets may carry their own terms |

## Results

### FBX

| | Public | Local |
| --- | --- | --- |
| Converted | 77 of 101 | 176 of 177 files |
| Refused | 22 of version 6100 or 7100, 2 deliberately broken | 1 of version 7300 |
| Compared with Godot (meshes present) | 72 | 176 |
| Within tolerance | 53 | 172 |

Tolerances: bounds and area 0.1 % of the size, mean UV 0.002, mean agreement of normals with faces 0.02. Among the
passing files the worst bounds difference was 8 × 10⁻⁶ of the size.

The 19 public differences:

| Files | Cause |
| --- | --- |
| 5 | Area differs by 0.3 to 0.4 % with equal bounds: another triangulation of non-planar polygons |
| 8 | Skinned meshes, which the subset places by their node; each is reported |
| 3 | Geometric transforms. The `.obj` reference shipped with each file agrees with this converter, not with Godot |
| 1 | Animated file; Godot measures a posed frame |
| 1 | Volume and mean UV differ slightly with equal bounds; not explained further |
| 1 | `InheritType` RrSs and Rrs under a non-uniform scale: the declared loss |

The 4 local differences are 1 skinned mesh (reported) and 3 triangulation differences.

Against the 24 `.obj` references, 23 have the same world bounds (worst 3 × 10⁻⁶ of the size); the other is the
`InheritType` file. They cover pivots, rotation orders, geometric transforms and the Z-up unit and axis settings.
The Blender-written references are in metres and Y up; the others are in the file's units and axes.

Material colour and alpha agree with Godot for 41 of 46 public and 142 of 152 local materials, matched by name. The
differences seen are textures the script's resolver did not find (it looks only beside the file), and opacity or
diffuse factors that the two readers combine differently. Opacity is the least reliable property of the format.

A binary 7500 file with 64-bit record headers is covered by the public set and by a test. 7700 was read in ASCII
and binary.

### USD

| | Files |
| --- | --- |
| Converted | 74 of 84 |
| Refused as usdc | 10 (9 of the 13 `.usdz`, and the one `.usdc`) |
| Geometry compared with three.js, all within 0.2 % on bounds and area | 23 |
| Converted to a scene without triangles (three.js finds none either) | 48 |
| three.js failed to read | 3 |

The 48 empty results are layers that only compose other layers, or hold materials, cameras or lights. They are the
normal shape of a production USD asset: the set gave 2266 loss entries for composition.

Of 96 materials in the compared files, 60 agree on factors. The other 36 are one asset with separate grey
roughness and metallic images, which would need the images to be decoded and packed again; they are reported. The
same asset writes normal maps with a flipped green scale (86 reports), which this converter does not apply.

The first run over the public files failed on 65 of 84 although the hand-written fixtures passed: namespaced
property names and properties without values were parsed wrongly. Test files written by the same person as the
parser do not stand in for other people's files.

### USDZ export

The input was the `.glb` of each converted FBX.

| | Result |
| --- | --- |
| Written and read by three.js | 253 of 253 |
| Triangles, bounds, area and UVs within tolerance | 247 of 248 with meshes; the other has a mean UV off by 0.002 on coordinates tiled nine times |
| Material factors and texture presence | 345 of 345 materials, 29 of them textured |
| 64-byte alignment, stored entries, default layer first | checked by a test |

The first read-back showed that three.js replaces a material's colour with a mesh's `displayColor`, so vertex colours
are now written only on meshes without a material, and reported otherwise.

### Malformed input

Tests cover truncation, wrong magic, unsupported versions, array counts of 2³² − 1, a compressed array that inflates
past its declared length, nesting of 100 levels, parent cycles, a USD shader connected to itself, out-of-range
indices, a zip cut short, and a glTF with a zero byte stride and a count of 10¹². Each fails with a message.

Memory is bounded by the input limit (256 MiB), the vertex and triangle limits over the whole scene, and a cap of
6 million vertices and indices in the USDZ writer. These bounds are not tight: the text parsers build an object for
every value, so a hostile 256 MiB `usda` or ASCII FBX could need several gigabytes. No fuzzing was done.

### Time per file

| | Median | 95th percentile | Largest file |
| --- | --- | --- | --- |
| FBX to GLB, public | 2 ms | 35 ms | 0.6 MB in 52 ms |
| FBX to GLB, local | 5 ms | 240 ms | 7.8 MB in 2.1 s (slowest 3.1 s) |
| USD to GLB | under 1 ms | 190 ms | 5.0 MB in 440 ms |
| GLB to USDZ | 1 ms | 60 ms | slowest 4.2 s |

### Size

Minified with esbuild, without and with the engine code each part pulls in.

| Part | Modules | Lines | Own minified (gzip) | With engine modules (gzip) |
| --- | --- | --- | --- | --- |
| FBX import | `fbx-read`, `fbx`, and `scene` | 810 | 18 260 (7 906) B | 40 930 (16 638) B |
| USD import | `usda`, `usd`, `matrix`, and `scene`, `usdz` | 959 | 20 689 (8 864) B | 43 278 (17 513) B |
| USDZ export | `usdz-export`, `usdz` | 426 | 11 359 (4 947) B | 13 032 (5 680) B |

`scene` (182 lines) and `usdz` (93 lines) are counted in both parts that use them. Tests are 376 lines. Nothing is in
a package entry, so no page downloads any of it.

## What is missing

- FBX: skins, blend shapes, animation, cameras, lights, versions before 7400, big-endian files, a texture search
  beyond the given resolver, second UV sets.
- USD: usdc, every composition arc, skeletons and animation, cameras, lights, UV transforms, packing separate
  roughness and metallic images, normal map scale.
- USDZ export: cameras, lights, skins, animation, morph targets, vertex colours under a material, second UV sets,
  texture transforms, KHR material extensions beyond emissive strength, ior and clearcoat factors. A node's mesh is
  copied, not instanced.
- Geometry passes through the engine's 16-bit vertex layout, so positions are exact to the mesh's extent / 65535.

## Decisions

These are proposals to the owner.

**FBX import: adopt later, as an offline converter tool for static meshes.** It agrees with two references on what
it claims, reads nearly every FBX file found on this host, and reports the rest. Before adoption: decide whether
skins and animation are needed, because characters are a large part of why games still receive FBX; without them
the tool is for props and levels. It should ship as a tool or a separate entry, never in a runtime start. The upkeep
risk is the format's undocumented corners (inherit types, opacity, exporter differences), which only a corpus finds.

**USD import: do not adopt.** The usda subset is correct on what it reads, but that is not what people have: 9 of
the 13 `.usdz` files hold usdc, and 48 of the 74 converted layers were empty because their content is composed from
other layers. A useful importer needs a crate reader and composition, which is a different size of work. Point users
at exporting glTF from their authoring tool.

**USDZ export: adopt later, for sharing a static model to AR viewers, after an official check.** It is small, and
an independent reader gets the geometry and materials back. Acceptance by Apple Quick Look or `usdchecker` has not
been shown, and that is the reason to have USDZ at all. Run both before adopting.
