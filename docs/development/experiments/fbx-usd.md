# FBX and USD import, USDZ export

Experiment for the 0.9.0 plan row [FBX and USD family import, USDZ export](../plan-0.9.0-3d.md#c--experiments-and-decisions-by-090).

## Question

Can small, explicit subsets of FBX and USD be converted to glTF offline with correct units, axes, hierarchy and
materials, with every omission reported, at a size and upkeep that is worth it? Can a static glTF scene be written as
a USDZ that independent readers accept?

The subsets below were fixed before the code was written. Base commit: `ccb79671`. Code: the FBX import is in
[`tools/fbx.ts`](../../../tools/fbx.ts) and [`tools/fbx/`](../../../tools/fbx/), the USD import and the USDZ export in
[`test/examples/fbx-usd/`](../../../test/examples/fbx-usd/). That code is kept for reference: no build and no
package holds it.

## Subsets

### FBX import

Accepted: binary FBX with version 7400 to 7700, and ASCII FBX 7.4 to 7.7. The plan names 7.4 and 7.5; 7.7 uses the
same node layout as 7.5. Other versions are refused.

| Converted | Rule |
| --- | --- |
| Triangle and polygon meshes | Positions, normals, the first UV set, the first colour set, one material per polygon |
| Model hierarchy | Translation, rotation, scale, rotation order, pre and post rotation, rotation and scaling offsets and pivots. The chain has one scale, so it is an exact translation, rotation and scale |
| Geometric transforms | Baked into that model's copy of the mesh, so children do not inherit them |
| Inherit types | RSrs as written. Rrs divides by the parent's `Lcl Scaling`. RrSs and Rrs are converted as RSrs and reported under a non-uniform scale |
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

Linux 6.18, 20 threads, Node 26.15. Other builds ran at the same time (load average 24 to 45), so every time below
is preliminary. Base commit `ccb79671`. Independent readers: Godot 4.7.2, headless, for FBX and glTF (its FBX reader
is built on ufbx); `USDLoader` of three.js 0.187 from `bench/.vendor` for USD and USDZ.

No Pixar tool was on the machine and none was installed. **No output was checked with `usdchecker`**, and none was
opened in Blender or Apple Quick Look. Babylon.js's USD loader needs browser workers and was not run.

```
node --test test/examples/fbx-usd-experiment.test.ts test/tools/fbx.test.ts
node test/examples/fbx-usd-corpus.ts <list of files> <output folder>
```

The second command gives the conversion counts, the losses and the times of the USD and USDZ sets; it converted FBX
too before the adoption. The comparisons with Godot and three.js were throwaway scripts and are not in the repository.
The experiment had a page that converted a chosen file and listed the losses. It was built and type-checked, not
opened in a browser, and was removed with the adoption.

`git diff --stat ccb79671 -- src package.json` is empty, so no page downloads any of this. The package's first-frame
measure was not run.

## Files

None of these is in the repository.

| Set | Files | Source and licence |
| --- | --- | --- |
| Public FBX | 101 | [ufbx](https://github.com/ufbx/ufbx) tree `29903ab5`, MIT or public domain by its `LICENSE` |
| Local FBX | 178 | Third-party asset packs on the host, read in place; licences not checked |
| Public USD | 84: 70 `.usd`/`.usda`, 13 `.usdz`, 1 `.usdc` | [usd-wg/assets](https://github.com/usd-wg/assets) tree `091bb5c6`, Apache 2.0 at the root; single assets may carry their own terms |
| Local GLB | 200 | `.glb` files in project folders on the host, read in place; licences and authors not checked |

The public FBX files are those under `data/` below 600 kB whose name matches one of these, with their `.obj` files:
`maya_pivots`, `maya_rotation_order`, `maya_cube_7`, `maya_hidden_cube`, `maya_textured_cube`, `maya_parented_cubes`,
`maya_scale_no_inherit`, `maya_node_attribute_zoo`, `maya_axes`, `maya_game_sausage_7500_binary`, `maya_slime`,
`synthetic_geometric`, `synthetic_geometry_transform`, `synthetic_truncated`, `blender_293_instancing`,
`blender_293_textures`, `blender_293_embedded`, `blender_293_material_mapping`, `blender_suzanne_multimaterial_7`,
`blender_340_mirrored`, `blender_279_default`, `blender_282_suzanne`, `max_geometry_transform`, `max_transformed`,
`max_nurbs_to`, `max_quote`, `zbrush_vertex_color`, and the folder `blender_axes`.

The USD files are those below 6 MB in the first 420 USD and image files of `test_assets/`, `intent-vfx/scenes` and
the `McUsd`, `Teapot`, `Vehicles` and `StandardShaderBall` folders of `full_assets/`, then every `.usdz` below 6 MB
and `.usdc` below 2 MB. The GLB files are up to four below 15 MB from each folder, then 200 drawn at random.

## Results

Tolerances: bounds and area 0.1 to 0.2 % of the size, mean UV 0.002 to 0.005, mean agreement of normals with faces
0.02, node origins 0.1 % of the size.

### FBX

| | Public | Local |
| --- | --- | --- |
| Converted | 77 of 101 | 177 of 178 |
| Refused | 22 of version 6100 or 7100, 2 deliberately broken | 1 of version 7300 |
| Geometry compared with Godot | 72 | 177 |
| Within tolerance | 53 | 172 |
| Hierarchy compared, files without skeletons | 119 nodes, all match | 566 nodes, all match |

Hierarchy means each node's parent and world origin, matched by name. Files with a skeleton were left out (13 and
8), because Godot turns bones into something other than nodes. Among the passing files the worst bounds difference
was 8 × 10⁻⁶ of the size.

The 19 public differences:

| Files | Difference and cause |
| --- | --- |
| 5 | Area differs by 0.3 to 0.4 % with equal bounds; probably another triangulation of non-planar polygons |
| 8 | Skinned meshes, which the subset places by their node; each is reported |
| 3 | Geometric transforms. The `.obj` file shipped with each agrees with this converter, not with Godot |
| 1 | Animated file; Godot appears to measure a posed frame |
| 1 | Volume and mean UV differ slightly with equal bounds; cause not found |
| 1 | `InheritType` RrSs and Rrs under a non-uniform scale: the declared loss |

The 5 local differences are 2 skinned meshes (reported), 2 small mean UV differences and 1 area difference. The
causes of the last three were not checked.

Against the 24 `.obj` references, 23 have the same world bounds (worst 3 × 10⁻⁶ of the size); the other is the
`InheritType` file. They cover pivots, rotation orders, geometric transforms and the Z-up unit and axis settings.

Material colour and alpha, matched by name, agree with Godot for 41 of 46 public and 146 of 153 local materials.
All 7 local differences and 1 public one have a diffuse texture that was not loaded: Godot then shows white, this
converter keeps the file's colour. One public material has `Opacity` 0.456, which this converter applies and Godot
does not. Three have alpha 0.8 in Godot and 1 here, with a `TransparentColor` texture that is reported as not
converted; the link between the two was not checked. Opacity is the least reliable property of the format.

Binary 7500 files, with 64-bit record headers, are in the public set and in a test. 7700 was read in ASCII and
binary.

### USD

| | Files |
| --- | --- |
| Converted | 74 of 84 |
| Refused as usdc | 10: 9 of the 13 `.usdz`, and the one `.usdc` |
| Compared with three.js | 23, all within tolerance on bounds and area |
| Also on volume, mean UV and normals | 21; for the other 2 three.js gives no number for the UVs |
| Converted to a scene without triangles (three.js finds none either) | 48 |
| three.js failed to read | 3 |

In the 23 compared files, 157 nodes match on parent and world origin, and 2 have no partner by name, probably
because three.js joins a node with its only mesh.

The 48 empty results are layers that only compose other layers, or hold materials, cameras or lights. That is the
normal shape of a production USD asset: the set gave 2266 loss entries for composition.

Of 96 used materials in the compared files, 60 have a three.js material in the same file with the same factors;
textured slots were compared by presence only. The other 36 each carry the loss for separate grey roughness and
metallic images, which would need the images to be decoded and packed again. The same asset writes normal maps with
a flipped green scale (86 reports), which this converter does not apply.

### USDZ export

| | GLB from the converted FBX | GLB files of the host |
| --- | --- | --- |
| Written and read by three.js | 254 of 254 | 140 of 200 |
| Refused | 0 | 40 meshopt, 14 GPU instancing, 6 Draco |
| With meshes, matching on geometry | 248 of 249 | 131 of 135, and see below |
| Node parent and world origin | not measured | 4806 of 4806 |
| Material factors | 346 of 346 used materials | not measured |

The files of the host have byte strides, node matrices, normalised integers and unindexed primitives, which the
first set does not. Their reference for geometry is Godot reading the source `.glb`; their hierarchy reference is
the source file's JSON. The 4 geometry differences are in mean V only: one file's mean from its own accessors equals
the value three.js reads from the USDZ, and in the other three the difference equals the share of the area that has
no UVs, which the measure counts differently. So they are faults of the comparison. The one difference in the first
set is a mean V off by 0.002 on coordinates tiled nine times; not checked.

Material factors were compared with any material of the same file, and textured slots by presence only. Python's
`zipfile` confirms for all 394 written files that entries are stored, pass their checksums and start at multiples of
64 bytes, with the `usda` layer first.

### Faults the independent files found

Hand-written fixtures passed while these were wrong:

- The `usda` parser failed on 65 of 84 public files: namespaced property names, and properties without a value.
- `InheritType` Rrs divided by the parent's adjusted scale, wrong for two such nodes in a row. Found in review and
  confirmed against Godot on a small file written for it.
- Vertex colours written beside a material: three.js replaces the material's colour with them. They are now
  written only for meshes without a material, and reported otherwise.
- Separate grey roughness images were dropped.

### Omissions

Completeness of the loss list was **not measured**. For USD, every authored attribute of a converted node, mesh,
surface shader and texture shader that the converter does not read is listed by name. Prim metadata is not. For FBX,
unknown object kinds, unread geometry records and the features in the subset are listed; properties of models,
materials and textures that are not read are not. Examples that go unreported: a texture's UV set name, blend mode
and cropping, and a mesh's subdivision preview settings.

### Malformed input

Tests cover truncation, wrong magic, unsupported versions, array counts of 2³² − 1, a compressed array that inflates
past its declared length, nesting of 100 levels, parent cycles, a USD shader connected to itself, out-of-range
indices, a zip cut short, a text file with too many values, and a glTF with a zero byte stride and a count of 10¹².
Each fails with a message.

The bounds are: input of 256 MiB; the vertex and triangle limits over the whole scene; one eighth of the byte limit
as the number of values in a text file; 6 million vertices and indices in the USDZ writer. They are bounds, not
tight ones: a hostile text file at the default limit could still use several gigabytes. Peak memory was not measured,
and no fuzzing was done.

### Time per file

One run of the corpus command on a loaded machine. An earlier run was up to four times slower.

| | Median | 95th percentile | Slowest |
| --- | --- | --- | --- |
| FBX to GLB, public (largest 0.6 MB) | 1 ms | 15 ms | 25 ms |
| FBX to GLB, local (largest 7.8 MB) | 4 ms | 170 ms | 890 ms |
| USD to GLB (largest 5.0 MB) | under 1 ms | 90 ms | 210 ms |
| GLB of the host to USDZ (below 15 MB) | 23 ms | 270 ms | 900 ms |

### Size

Minified with esbuild, without and with the engine code each part pulls in.

| Part | Modules | Lines | Own minified (gzip) | With engine modules (gzip) |
| --- | --- | --- | --- | --- |
| FBX import | `fbx-read`, `fbx`, `scene` | 835 | 19 260 (8 224) B | 41 933 (16 952) B |
| USD import | `usda`, `usd`, `matrix`, `scene`, `usdz` | 987 | 21 799 (9 248) B | 44 390 (17 878) B |
| USDZ export | `usdz-export`, `usdz` | 434 | 11 844 (5 110) B | 13 517 (5 848) B |

`scene` (182 lines) and `usdz` (93 lines) are counted in both parts that use them. The test file is 408 lines.

## What is missing

- FBX: skins, blend shapes, animation, cameras, lights, versions before 7400, big-endian files, second UV sets,
  texture wrap and UV settings.
- USD: usdc (reading it was not attempted), every composition arc, skeletons and animation, cameras, lights, UV
  transforms, packing separate roughness and metallic images, normal map scale.
- USDZ export: cameras, lights, skins, animation, morph targets, vertex colours under a material, second UV sets,
  texture transforms, most KHR material extensions, compressed geometry and GPU instancing. A node's mesh is copied,
  not instanced.
- Geometry passes through the engine's 16-bit vertex layout, so positions are exact to the mesh's extent / 65535.

## Decisions

Owner's decision, 2026-12-23: the FBX import is adopted in 0.9.0 as experimental, as the command
[`zorzajs fbx`](../../reference/tools.md#fbxts). This overrides "adopt later" below. USD import is not adopted, and
USDZ export waits until after 0.9.0.

What changed in the FBX import since the experiment:

- It is a command of the CLI, with `--strict`, `--textures`, `--json` and a first line that names skeletons, skins,
  animation, blend shapes, cameras and lights. It is not a package entry and no page downloads it.
- The loss list names every authored property of a model, material, texture, video or geometry that differs from its
  template's value and is not read, and the unread records of the same objects. Without a template, 0 and the empty
  string count as the default.
- UVs that span more than 16 tiles in one mesh are reported, with the precision the 16-bit layout leaves.
- A refused version names the exporter setting to change.
- Ear clipping is bounded for a whole file, in `src/exchange/polygon.ts`, so the OBJ and PLY importers have the same
  bound.
- Bounds: 500,000 records, 200,000 arrays, 2,000,000 vertices and triangles, 128 characters of a name, 2,000 loss
  entries, and a budget for geometry that models repeat. Compressed arrays are inflated with
  `node:zlib`.
- An animation stack without curves is not reported as animation.

The comparison of this record was repeated for the adopted code on the same files (Godot 4.7.2 headless, the same
measures): 77 of 101 public and 177 of 178 local files converted; geometry within tolerance for 53 of 72 and 172 of
177; hierarchy for 119 of 119 and 566 of 566 nodes; 23 of 24 `.obj` bounds. All 254 `.glb` files pack with
`zorzajs pack` and open with `openPack`. Six of them, packed, were drawn by the engine on WebGPU and
WebGL 2 without GPU errors. The material figure for the local files was 142 of 153 with the comparison
script of this run, for the experiment's code and for the adopted code alike.

The causes of the three local differences, which the results section leaves open:

- One mean UV: the reference cuts quads along another diagonal. Cutting them along the shorter one gives its value.
- One area: a mesh with polygons of 6 to 13 corners that are not planar, which the two readers cut differently.
- One mean UV: the converter's output gives the reference's value, 3.8875 by 9.1839. The difference is in the
  reference's reading of the `.glb`, on a mesh whose UVs span hundreds of tiles.

Worst cases measured on Node 26.15 with files built at the bounds: 7.5 s and 1.2 GB for 2,000,000 triangles with
every attribute, 1.2 GB for 248,000 models, 13 s for 260 MB of empty text lines. About 330,000 mutated files found one
unhandled error, an object kind named like a property of JavaScript objects; it is fixed.

The proposals of the experiment:

**FBX import: adopt later, as an offline converter tool for static meshes.** Geometry and hierarchy agree with the
references apart from the listed cases, and nearly every local file is read. Before adoption: decide whether skins
and animation are needed, because characters are a large part of why games still receive FBX; without them the tool
is for props and levels. Finish the loss list for properties. It should ship as a tool or a separate entry, never in
a runtime start. The upkeep risk is the format's undocumented corners (inherit types, opacity, exporter
differences), which only a corpus finds.

**USD import: do not adopt.** The `usda` subset is right on what it could be compared on, but that is not what
people have: 9 of the 13 `.usdz` files hold usdc, and 48 of the 74 converted layers were empty because their content
is composed from other layers. A useful importer needs a crate reader and composition. That is probably several
times this work; it was not tried. Point users at exporting glTF from their authoring tool.

**USDZ export: adopt later, for sharing a static model to AR viewers, after an official check.** It is small, and
three.js gets geometry and hierarchy back. Acceptance by Apple Quick Look or `usdchecker` has not been shown, and
that is the reason to have USDZ at all. Run both before adopting.
