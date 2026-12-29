# Asset exchange

`zorzajs/exchange` writes and reads asset files without a renderer, in a browser, a worker or Node.

## glTF export

`exportGltf` writes a static scene as a `.glb`, or as `.gltf` JSON with a buffer and images.

```ts
import { exportGltf, gltfInputFromContent } from 'zorzajs/exchange';

const input = gltfInputFromContent(content, [{ id: 'door', mesh: 'door', position: [1, 0, 0] }], {
  cameras: [{ position: [0, 2, 6], target: [0, 1, 0] }],
});
const { files, losses } = exportGltf(input, { format: 'glb', name: 'room' });
```

`files[0]` is the `.glb` or the `.gltf`. A `.gltf` is followed by its `.bin` and its images, which it names by relative URI. `losses` lists what the file does not hold, or holds changed, as `ExchangeLoss` records of `element` and `detail`, the same list the [model file exporters](model-files.md#exporters) return. `element` names the object and its field, such as `light 'sun'.castShadows`.

### `exportGltf(input, options?)`

`exportGltf(input: GltfExportInput, options?: GltfExportOptions): GltfExport` writes the input as glTF 2.0. It allocates, so call it outside the frame loop. It throws `EngineError` and writes nothing in these cases:

- two nodes share an id;
- a `parent` names no node, or parents form a cycle;
- a node names a mesh, camera or light that the input does not hold;
- a mesh or material names a missing material or texture;
- a number is not finite, a rotation has length 0, or an index lies past the vertices.

The message names the node id, or the mesh, material, texture, camera or light.

<!-- members: zorzajs/exchange GltfExportOptions -->
| Option | Default | Meaning |
| --- | --- | --- |
| `format` | `'glb'` | `'glb'` for one file, `'gltf'` for JSON with a buffer and images |
| `name` | `'scene'` | Base name of the files, without a path or extension |

`GltfExportInput` is plain data. `meshes`, `materials` and `textures` are the records `createScene` takes. `cameras` and `lights` hold lenses and lamps without a pose. `losses` found before the export come first in the result. Each element and detail is listed once.

### Nodes

<!-- members: zorzajs/exchange GltfNode -->
| Field | Meaning |
| --- | --- |
| `id` | Required. A string or number, unique in the export. |
| `name` | The glTF node name. |
| `parent` | The parent's `id`. Absent or `null` for a root. |
| `position` | Local position in metres, `[0, 0, 0]` when absent. |
| `rotation` | Local quaternion `[x, y, z, w]`, the identity when absent. |
| `scale` | One number or three, 1 when absent. A negative axis mirrors. |
| `visible` | `false` hides the node and its children (`KHR_node_visibility`). |
| `mesh` | Index into `meshes`. |
| `materials` | One material index per submesh, in place of the mesh's own. |
| `tint` | Linear RGBA that multiplies base colour and alpha, written as a material of its own. |
| `camera` | Index into `cameras`. |
| `light` | Index into `lights`. |
| `alternatives` | Names of finishes that are not active. Each is reported in `losses`. |

A camera looks along its node's −Z with +Y up. A spot or directional light shines along −Z.

### `gltfInputFromContent(content, placements?, options?)`

`gltfInputFromContent` turns `createScene` content and a list of placements into a `GltfExportInput`. Meshes and materials may be named, as in `createScene`. Each static, placement, light and camera becomes a node. The default ids are `static/0`, `placement/0`, `light/0` and `camera/0`.

A placement is a static with optional `id`, `name`, `parent`, `visible` and `alternatives`. `options.cameras` takes camera options or live cameras. Pass the scene's `particles` and `volumes` options too, so that they appear in `losses`.

`options` is `GltfContentOptions`:

<!-- members: zorzajs/exchange GltfContentOptions -->
| Field | Meaning |
| --- | --- |
| `cameras` | Camera options or live cameras; each becomes a root node at its pose |
| `particles` | The scene's `particles`; glTF has none, so each kind is reported |
| `volumes` | The scene's `volumes`, reported the same way |

A camera (`GltfCameraDesc`) is a lens; its pose is the node's.

<!-- members: zorzajs/exchange GltfCameraDesc -->
| `GltfCameraDesc` field | When left out | Meaning |
| --- | --- | --- |
| `name` | none | Name of the camera |
| `projection` | `'perspective'` | `'perspective'` or `'orthographic'` |
| `fovY` | 50° | Vertical field of view in radians (perspective) |
| `near` | `0.05` | Near plane |
| `height` | `10` | View height in world units (orthographic) |
| `far` | `1000` | Far plane (orthographic) |
| `aspect` | `1` | Width over height (orthographic) |
| `zfar` | infinite | Far plane of an imported perspective camera |
| `aspectRatio` | the viewer's | Aspect of an imported perspective camera |
| `safeArea` | none | Not written; reported in `losses` |
| `mask` | every bit | Not written; reported in `losses` |

<!-- members: zorzajs/exchange GltfLightDesc -->
| `GltfLightDesc` field | When left out | Meaning |
| --- | --- | --- |
| `kind` | required | `'point'`, `'spot'` or `'directional'` |
| `name` | none | Name of the light |
| `color` | white | Linear RGB |
| `intensity` | `1` | Candela for point and spot lights, lux for directional ones |
| `range` | no limit | Reach of the light; an infinite one is the same |
| `innerAngle` | `0` | Spot inner half angle in radians |
| `outerAngle` | π/4 | Spot outer half angle in radians; above π/2 it is clamped and reported |
| `visible` | `true` | Whether the light is on |
| `castShadows` | `false` | Not written; reported in `losses` |
| `radius` | `0` | Not written; reported when not 0 |
| `channels` | every channel | Not written; reported when not every channel |
| `layer` | `0` | Not written; reported when not 0 |

### What the file holds

- Meshes: positions, normals, UVs, the second UV set, vertex colours and custom attributes (as `_name`). Tangents are written where a material has a normal map or anisotropy; a mesh with an anisotropic material and no tangents is listed in `losses`.
- Materials: metallic-roughness factors and textures, normal, occlusion, emissive, alpha modes, double-sidedness, unlit and samplers.
- Extensions, where the material has the value: emissive strength, IOR, specular, transmission, volume, dispersion, clearcoat, sheen, anisotropy, iridescence, diffuse roughness (`KHR_materials_diffuse_roughness`, a draft) and texture transform. A sheen, iridescence, anisotropy or diffuse roughness that draws nothing (black, or zero) is not written; on an unlit material they are listed in `losses`, which glTF does not allow them on.
- Perspective cameras without a far plane unless the input gives `zfar`, and orthographic cameras.
- Point, spot and directional lights (`KHR_lights_punctual`).

PNG, JPEG, WebP and AVIF bytes are copied as they are. RGBA pixels are encoded to PNG. For a pixel normal map the export rebuilds the blue channel from red and green, as the engine does when drawing. A block-compressed texture, a view target and an `ImageBitmap` or canvas have no bytes to copy, so they are reported.

Light intensity is written unchanged: candela for point and spot lights, lux for directional ones, as the packer reads it. A colour above 1 is divided down, and the intensity is multiplied by the same factor. Spot angles are cone half-angles in radians. glTF limits them to π/2, and the inner angle is kept at least 0.001 below the outer one.

The export does not write skins, morph targets, hooks, custom shaders, impostors, particles, volumes, lightmaps, light shadows or channels. A skinned mesh is written at its bind pose. An `additive`, `multiply` or `premultiplied` material is written as `BLEND`. Each case is listed in `losses`.

A camera's safe area and visibility mask are not written and are listed. Depth bias, `depthTest: false`, the depth write of a blended material, alpha to coverage and alpha hash have no place in the file and are listed too. `MaterialDesc.reactive` is not written and not listed: it changes only how the engine's own temporal resolve treats the surface.

A texture transform with shear has no glTF form and is left out. Alpha and colour factors outside 0 to 1 are clamped, and so is a negative emissive. All are reported.

A node of a mesh with `MeshDesc.placements` shows one copy, as a static of it does. Such a node is reported unless `placeSharedModel` placed it.

### Precision

Vertex data is decoded from the engine's quantised layout to float32. The error against the arrays the mesh was built from is:

| Attribute | Largest error |
| --- | --- |
| Position | mesh extent / 131070 on each axis, about 0.08 mm on a 10 m mesh |
| UV 0 | UV range / 131070 |
| Normal and tangent | under 0.01° |
| Vertex colour | 1 / 510 |
| Second UV set and custom attributes | none |

Packing the file again with `buildPack` quantises positions once more, over the packed mesh's own box.

`test/exchange/gltf-reimport.test.ts` reads one export with Zorza's packer, three.js 0.187.0 and Babylon.js 9.38.0. It allows 1e-6 on transforms and factors, and 0.2 mm on packed bounds over 12 m. three.js 0.187.0 does not read `KHR_node_visibility`, so it shows hidden nodes.

Babylon.js needs `scene.useRightHandedSystem = true` before loading, or it mirrors the scene under its root node.
