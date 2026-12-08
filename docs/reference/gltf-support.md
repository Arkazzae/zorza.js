# glTF support

The packer converts prepared glTF 2.0 `.glb` files into Zorza `.bin` packs. These tables describe what the current packer keeps, skips, or rejects. See [Assets and packs](../guides/assets-and-packs.md) for export settings and commands, and the [Khronos glTF 2.0 specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) for the file format.

## Core glTF 2.0

| Feature | Status | What the packer does |
| --- | --- | --- |
| Binary glTF 2.0 (`.glb`) | Supported | Reads GLB version 2 and its JSON and embedded BIN chunks. |
| Standalone `.gltf`, external files, and data URIs | Rejected | Export a GLB with the buffer and images embedded. |
| Scenes and node hierarchy | Supported | Packs the selected default scene, the first scene if none is selected, or all root nodes when no scenes are declared. Applies node TRS or matrix transforms and bakes static placements into geometry. |
| Selected nodes | Supported with limits | `--node <name>` or `--node '#<index>'` keeps a node addressable per placement, including an empty transform. Each selected node becomes a joint of the model's skeleton, and the geometry below it follows that joint. A model with no skin is then packed as one skinned mesh. In a skinned model, only joints of its first skin can be selected. Missing names, shared names, out-of-range indices, nodes outside the scene and repeated selections fail at pack time. A selected node cannot itself use `EXT_mesh_gpu_instancing`. A model with no selection keeps its static bake byte for byte. |
| Names and metadata | Supported with limits | Keeps names used for models, meshes, materials, joints, and clips. Reads selected `extras` for model and morph target names. Other application metadata is omitted. |
| Buffer views and accessors | Supported with limits | Reads tightly packed, interleaved, normalized, and sparse data for the consumed fields. Implicit zero bases are accepted for sparse accessors and zero morph targets. |
| Triangle meshes | Supported | Reads indexed and non-indexed triangles, strips, and fans. Strips and fans become triangle lists. |
| Points and line primitives | Supported with limits | Modes `POINTS`, `LINES`, `LINE_STRIP` and `LINE_LOOP` become the model's point and line sets (`TocModel.lines`): positions baked into model space as static geometry is, `COLOR_0` kept as linear RGBA, the file's own indices and order. A loop becomes a strip that returns to its first vertex, and an odd vertex at the end of a segment list is dropped with a warning. Other attributes are ignored with a warning. Sets under a skin or an animated node are drawn at rest. Size and width are chosen when they are drawn, not in the file. |
| Vertex attributes | Supported with limits | Reads `POSITION`, `NORMAL`, `TANGENT`, `TEXCOORD_0`, `TEXCOORD_1`, `COLOR_0`, and the skin joint and weight streams. Missing normals and tangents are generated. Generated tangents follow the glTF rule: MikkTSpace's frame, a unit tangent and bitangent at each vertex. Given a file without tangents, three.js and Babylon.js instead build the frame in the shader from screen-space derivatives, which keeps the stretch of the UV layout. Where a texture is stretched along one axis of the surface, their normal maps come out shallower along it than Zorza's. A file that supplies its tangents draws the same in all three ([quality suite, Known differences](../../bench/quality/README.md#known-differences)). An application attribute such as `_bend` is kept when selected with `--attribute bend`, as 1 to 4 `float32` values a vertex, never transformed (any component type, normalized integers scaled). Other vertex attributes are skipped with a warning. |
| Vertex color and lightmap UV | Supported with limits | `COLOR_0` uses the same packed vertex space as the lightmap UV. If both are present the packer keeps the color and warns that the mesh cannot take a lightmap. |
| Independent texture coordinates per material slot | Supported | Textures can select `TEXCOORD_0` or `TEXCOORD_1` independently, including transform overrides. UV sets above 1 are rejected. |
| Morph targets and weights | Supported with limits | Keeps position, normal, and tangent deltas and default and animated weights. A normal or tangent delta needs the corresponding base stream. Other morph attributes are dropped with a warning. |
| Skins | Supported with limits | Keeps inverse bind matrices and rest transforms. A skin can contain 256 joints. The packer keeps and renormalizes each vertex's four strongest influences. |
| Animation | Supported with limits | Keeps joint or rigid-mesh node TRS and morph-weight tracks with `STEP`, `LINEAR`, and `CUBICSPLINE` interpolation. A model cannot combine a skin with rigid node animation. `--no-node-animation` bakes rigid nodes at rest, and its clips then move no node, including selected ones. |
| Textures, images, and samplers | Supported with limits | Stores embedded PNG and JPEG bytes for browser decoding. Supports wrapping and minification, magnification, and mip filters. Each packed material has one sampler. |
| Metallic-roughness materials | Supported with limits | Keeps base color, metallic and roughness factors and maps, occlusion, emissive, normal mapping, double-sidedness, and `OPAQUE`, `MASK`, and `BLEND` alpha. Occlusion and metallic-roughness use a shared ORM texture. |
| Perspective and orthographic cameras | Unsupported | The packer skips camera definitions. Set up cameras in the game. |

## Extensions

The packer rejects an unsupported extension in `extensionsRequired`. It warns and continues when an unsupported name appears only in `extensionsUsed`. A compressed buffer or primitive can still fail when read. Embedded fallback images can be used when the unsupported image extension is optional.

| Extension | Status | What the packer does |
| --- | --- | --- |
| `EXT_mesh_gpu_instancing` | Supported | Expands translation, rotation, and scale into geometry parts. It ignores custom instance attributes and rejects skinned instanced meshes or animation on the instanced node itself. |
| `EXT_meshopt_compression` | Rejected | meshopt buffer compression. Export with uncompressed buffer views. |
| `EXT_texture_webp` | Supported | Stores embedded WebP bytes for browser decoding. |
| `KHR_animation_pointer` | Supported with limits | Keeps `KHR_texture_transform` offset, rotation, and scale channels for texture slots, including transmission and thickness. Other pointers, including scalar material factors and the clear coat's textures, are skipped with a warning. |
| `KHR_draco_mesh_compression` | Rejected | Draco mesh compression. Export uncompressed primitives. |
| `KHR_materials_clearcoat` | Supported with limits | Keeps the coat and roughness factors and the coat's strength (red channel), roughness (green channel), and normal maps, with their samplers, UV sets, transforms, and normal scale. A coat normal map gives its meshes tangents, as the base normal map does. A factor of zero means no coat and stores nothing, and an unlit material drops the coat with a warning. Animated coat texture transforms are skipped with a warning. WebGPU draws the coat (`MaterialDesc.clearcoat`): its own GGX highlight under every light and its reflection of the environment, with the coat's roughness and normal, over the material, which the coat's Fresnel term dims. One placement serves the three coat textures, and a coat texture on the second UV set, a coat over transmission and a coat normal map placed with a rotation or mirror are each left out or drawn approximately with a warning. Both backends draw the coat. The Khronos registry cases with a coat are `ClearCoatTest`, `CompareClearcoat`, `TextureTransformMultiTest`, and the copper pot in `PotOfCoalsAnimationPointer`. |
| `KHR_materials_dispersion` | Supported | Keeps dispersion for transmissive volumes. The exact glass path refracts red, green, and blue using separate IORs. See [G5](../design/20-custom-shaders.md#engine-glass-decisions-6-14-20). |
| `KHR_materials_emissive_strength` | Supported | Applies emissive strength to the material's emissive factor. |
| `KHR_materials_ior` | Supported | Packs the dielectric index of refraction for Fresnel reflectance and the transmission ray. Defaults to `1.5`. |
| `KHR_materials_specular` | Supported | Keeps the dielectric specular factor, color, and both texture slots. |
| `KHR_materials_transmission` | Supported | Keeps the factor and red-channel map. The renderer refracts the opaque scene capture and samples its mip chain for rough glass. Overlapping glass draws sample that same capture. See [G4](../design/20-custom-shaders.md#engine-glass-decisions-6-14-20) for the blur calculation. |
| `KHR_materials_unlit` | Supported | Draws base color and alpha without PBR lighting. |
| `KHR_materials_volume` | Supported with limits | On transmissive materials, keeps thickness, the green-channel thickness map, attenuation color, and attenuation distance. The renderer applies attenuation along the refracted path. |
| `KHR_mesh_quantization` | Supported | Decodes quantized integer vertex attributes and requantizes them into the packed vertex layout. |
| `KHR_meshopt_compression` | Rejected | meshopt buffer compression. Export with uncompressed buffer views. |
| `KHR_texture_basisu` | Rejected | KTX2/Basis Universal textures. Export embedded PNG, JPEG, or WebP, or supply an optional-extension fallback. |
| `KHR_texture_transform` | Supported with limits | Keeps the applicable texture coordinate set, offset, rotation, and scale through baking or draw-time transforms. Each slot can use either stored set. |
