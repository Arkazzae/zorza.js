# Model files

`zorzajs/exchange` reads OBJ, PLY and STL files into [scene content](content-and-geometry.md) and writes scene meshes back to them. It runs in Node, in a worker and in the page, and needs no renderer.

> [!WARNING]
> Experimental: names, options and the content of `losses` may change.

```ts
import { createEngine } from 'zorzajs';
import { importObj } from 'zorzajs/exchange';

const get = async (path: string) => new Uint8Array(await (await fetch(`models/${path}`)).arrayBuffer());
const chair = await importObj(await get('chair.obj'), { resolve: get });
for (const loss of chair.losses) console.warn(loss.element, loss.detail);

const engine = await createEngine(document.querySelector('canvas')!);
const scene = await engine.createScene({
  meshes: chair.meshes,
  materials: chair.materials,
  textures: chair.textures,
  statics: chair.meshes.map((_, mesh) => ({ mesh })),
});
```

## Importers

| Function | Input | Result |
| --- | --- | --- |
| `importObj(input, options?)` | Text or bytes, with `resolve` for MTL libraries and textures | A mesh per `o` or `g`, a submesh per `usemtl` |
| `importPly(input, options?)` | ASCII, binary little endian or binary big endian | One mesh |
| `importStl(input, options?)` | Binary or ASCII | One mesh; ASCII gives a mesh per `solid` |

`input` is a `Uint8Array` or a string. Every importer returns a promise of an `ImportResult`: `meshes`, `materials`, `textures` and `losses`. Lists are ready for `createScene`; no instances are placed. A file with more than one mesh gives unique names (`part`, `part.2`). A mesh keeps all its vertices: above 65 535 it has 32-bit indices.

`ImportOptions`:

<!-- members: zorzajs/exchange ImportOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `name` | none | Mesh name where the file has none; without it `obj`, `ply` or `stl` |
| `unit` | `1` | Metres per file unit, or `'m'`, `'cm'`, `'mm'`, `'in'` |
| `up` | `'y'` | `'z'` rotates a Z-up file to Y up: (x, y, z) becomes (x, z, -y) |
| `limits` | none | `ExchangeLimits`: `bytes` (input and side files together), `vertices`, `triangles`. Without it 256 MiB, 6 000 000 and 2 000 000 |
| `signal` | none | An `AbortSignal`. With one, the parse gives the event loop a turn about every 12 ms; the promise rejects with the signal's reason |

Some work is not interrupted: cutting one polygon into triangles (some tens of milliseconds at the most) and building the meshes after the parse.

None of the three formats states a unit, and OBJ and STL state no up axis, so nothing is converted unless you ask. STL files from CAD and slicers are usually millimetres with Z up: `{ unit: 'mm', up: 'z' }`.

In every text format (OBJ, MTL, ASCII PLY and ASCII STL, and the header of a binary PLY) a line ends at LF, CR LF or a lone CR.

Malformed input throws an `EngineError` that names the line, or the byte offset of a binary file. Counts a header declares are checked against the limits and against the bytes left before anything is allocated.

### OBJ

`ObjImportOptions.resolve` is a `ResolveFile`: `(path, signal) => bytes, text or undefined`, or a promise of one. It receives the paths the files name, with `/` separators. Without it, libraries and textures are losses.

- Faces may be polygons, concave ones included. Negative indices count back from the last element so far.
- A concave polygon of more than 2048 corners is cut as a fan from its first corner, which may fold outside the outline. A polygon that is not simple is cut as a fan in part or whole. Both are listed in the losses, each with its own message. This holds for PLY too.
- A material name is all that follows `usemtl` or `newmtl`, without the spaces around it. Spaces inside and `#` belong to the name (`Material #25`), so a comment cannot follow a name on its line: `usemtl red # old` names the material `red # old`.
- Vertices without `vn` take a normal from their `s` smoothing group, which goes on across `g` and ends at `o`. Without `s`, or with `s off`, faces are flat. `s on` and a bare `s` are group 1.
- A second `o` with a used name starts a mesh of its own, named `part.2`.
- An OBJ or MTL whose bytes are not valid UTF-8 is read as windows-1252 (Latin-1).
- A library without any `newmtl`, such as a server's error page, is listed in the losses and the model loads without it. So is a colour with two numbers.
- `vt` has its origin at the bottom left; it is flipped to the engine's top left.
- MTL: `Kd`, `Ke`, `d`, `Tr`, `Ni`, `Pr`, `Pm`, `map_Kd`, `map_Ke`, `map_Bump` (or `bump`, `norm`) with `-bm` and `-clamp`. `Ni 1` on an opaque material is not applied. Colours are read as linear. Without `Pr`, roughness is estimated from `Ns` and `Ks`.
- `map_Bump` is read as a tangent-space normal map. A grayscale PNG or JPEG there is a height map: it is not converted, and is listed in the losses.
- `map_Pr`, `map_Pm` and other statements, curves, lines, points and vertex colours are listed in the losses.

### PLY

`PlyImportOptions.colorSpace` is `'srgb'` or `'linear'`. By default integer colour properties are sRGB and float ones linear. An alpha below 1 makes the material `blend`.

Positions, normals (`nx ny nz`), UVs (`u v`, `s t`, `texture_u texture_v`, `texture_s texture_t`; origin at the bottom left), colours and the `vertex_indices` or `vertex_index` list of any integer type are read. Other properties and elements are skipped and listed; what is skipped is not checked, so it may hold `nan`. Element `face` may be declared before `vertex`. A file without faces gives no mesh. A MeshLab `comment TextureFile` line is listed in the losses: the texture is not loaded.

A `uchar` or `char` colour is read over 0 to 255, a `ushort` or `short` one over 0 to 65 535. An `int` or `uint` colour is read over 0 to 255 too: scripts that write their default integer type give such values, and common programs write no colours over the whole 32-bit range. A value above 255 is taken as 255 and listed in the losses.

### STL

`StlImportOptions.weld` (default `false`) merges vertices: `true` for equal positions, a number to snap positions to a grid of that size in file units first. Unwelded, each triangle has three vertices and the file's normal (or the winding's, where the file's is zero), so it looks faceted. Welded meshes are shaded smooth.

A file whose length is `84 + 50 × triangles` is read as binary, even if its header starts with `solid`. The colour Materialise Magics writes into the header (`COLOR=`) and the per-triangle attribute bytes are not read; both are listed in the losses.

## Exporters

| Function | Result |
| --- | --- |
| `exportObj(content, options?)` | `{ obj, mtl, files, losses }`; `files` holds the textures the MTL names |
| `exportPly(content, options?)` | `{ bytes, losses }`, binary little endian |
| `exportStl(content, options?)` | `{ bytes, losses }`, binary |

`content` is an `ExportContent`: `meshes`, `materials` and `textures` of scene content, or an `ImportResult`. Meshes need vertex bytes, as `buildMesh` and the importers make them. Each mesh is written in its own space: `statics` and `lights` are not written and are listed.

`ExportOptions` has `unit` and `up` of the written file, with the importers' defaults. `ObjExportOptions.name` (default `'scene'`) names the library the OBJ refers to, `<name>.mtl`, and the texture files.

`exportObj` gives every object and material a name of its own: a second `part` is written as `part.2`. An object name loses `#`, `\` and runs of spaces; a material name loses line ends and a trailing `\`. Each name written differently is listed in the losses.

A mesh with `MeshDesc.placements` is written once for each copy, where the copy stands in the model.

Only static geometry is written. Skin, morph targets, lightmap and secondary UVs, custom attributes and tangents are listed in the losses, as is whatever the format cannot hold. [`exportGltf`](exchange.md#gltf-export) reports in the same `ExchangeLoss` records.

## Precision

Scene meshes store positions and UVs as 16-bit values over the mesh's range, so a round trip moves a position by at most the mesh's extent / 65 535 on each axis, and likewise for UVs. Normals are octahedral 16-bit (within 0.001 radians), vertex colours 8-bit linear. OBJ and PLY round trips of one mesh keep vertex and index order.

Where two faces mirror a UV map onto one vertex, the mesh builder splits it, which adds a vertex. STL has no shared vertices: a round trip keeps the triangles' corners, not the indices.

## Cost

Measured in December 2026 under Node on a desktop that was also building other things, for 1 002 528 triangles:

| File | Parse | Parse and build meshes |
| --- | --- | --- |
| Binary STL, 50 MB | 25–45 ms | 0.8–1.3 s (3 million vertices) |
| Binary STL, `weld: true` | | 0.35–0.5 s |
| Binary PLY, 29 MB, 502 681 vertices | 0.12–0.27 s | 0.85 s |

The time after the parse is `buildMesh`: tangents and quantisation for every vertex. A signal does not interrupt it. The binary STL import peaked at 412 MiB of process memory, so lower `limits` where memory is tight, and run large imports in a worker.
