# glTF support

The packer converts prepared glTF 2.0 `.glb` files into Zorza `.bin` packs. These tables describe what the current packer keeps, skips, or rejects. See [Assets and packs](../guides/assets-and-packs.md) for export settings and commands, and the [Khronos glTF 2.0 specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) for the file format.

To write glTF files from engine content, see [glTF export](api/exchange.md#gltf-export).

## Core glTF 2.0

| Feature | Status | What the packer does |
| --- | --- | --- |
| Binary glTF 2.0 (`.glb`) | Supported | Reads GLB version 2 and its JSON and embedded BIN chunks. |
| Standalone `.gltf`, external files, and data URIs | Supported with limits | Convert JSON with [glbFromGltf](../guides/json-gltf.md) and supply a resolver for external resources. The CLI and loadGlb take binary GLB. |
| Scenes and node hierarchy | Supported | Packs the requested scene index, the default scene, the first scene if none is selected, or all root nodes when no scenes are declared. Applies node TRS or matrix transforms and bakes static placements into geometry. |
| Selected nodes | Supported with limits | `--node <name>` or `--node '#<index>'` keeps a node addressable per placement, including an empty transform. Each selected node becomes a joint of the model's skeleton, and the geometry below it follows that joint. A model with no skin is then packed as one skinned mesh. In a skinned model, only joints of its first skin can be selected. Missing names, shared names, out-of-range indices, nodes outside the scene and repeated selections fail at pack time. A selected node cannot itself use `EXT_mesh_gpu_instancing`. A model with no selection keeps its static bake byte for byte. |
| Names and metadata | Supported with limits | Keeps names used for models, meshes, materials, joints, and clips. Reads selected `extras` for model and morph target names. Other application metadata is omitted. |
| Buffer views and accessors | Supported with limits | Reads tightly packed, interleaved, normalized, and sparse data for the consumed fields, from plain or meshopt-compressed buffer views. Implicit zero bases are accepted for sparse accessors and zero morph targets. |
| Triangle meshes | Supported | Reads indexed and non-indexed triangles, strips, and fans. Strips and fans become triangle lists. |
| Points and line primitives | Supported with limits | Modes `POINTS`, `LINES`, `LINE_STRIP` and `LINE_LOOP` become the model's point and line sets (`TocModel.lines`): positions baked into model space as static geometry is, `COLOR_0` kept as linear RGBA, the file's own indices and order. A loop becomes a strip that returns to its first vertex, and an odd vertex at the end of a segment list is dropped with a warning. Other attributes are ignored with a warning. Sets under a skin or an animated node are drawn at rest. Size and width are chosen when they are drawn, not in the file. |
| Vertex attributes | Supported with limits | Reads `POSITION`, `NORMAL`, `TANGENT`, `TEXCOORD_0`, `TEXCOORD_1`, `COLOR_0`, and the skin joint and weight streams. Missing normals and tangents are generated. Generated tangents follow the glTF rule: MikkTSpace's frame, a unit tangent and bitangent at each vertex. Given a file without tangents, three.js and Babylon.js instead build the frame in the shader from screen-space derivatives, which keeps the stretch of the UV layout. Where a texture is stretched along one axis of the surface, their normal maps come out shallower along it than Zorza's. A file that supplies its tangents draws the same in all three ([quality suite, Known differences](../../bench/quality/README.md#known-differences)). An application attribute such as `_bend` is kept when selected with `--attribute bend`, as 1 to 4 values a vertex, never transformed (any component type, normalized integers scaled). From 0.9.0 they are stored as `unorm8x4` when the file holds two or more of them a vertex as normalized unsigned bytes, as the format named in `--attribute bend:float16x2` when one is given, and as `float32` otherwise ([compact formats](api/shaders-and-hooks.md#compact-attribute-formats)). Other vertex attributes are skipped with a warning. |
| Vertex color and lightmap UV | Supported with limits | `COLOR_0` uses the same packed vertex space as the lightmap UV. If both are present the packer keeps the color and warns that the mesh cannot take a lightmap. |
| Independent texture coordinates per material slot | Supported | Textures can select `TEXCOORD_0` or `TEXCOORD_1` independently, including transform overrides. UV sets above 1 are rejected. |
| Morph targets and weights | Supported with limits | Keeps position, normal, and tangent deltas and default and animated weights. A normal or tangent delta needs the corresponding base stream. Other morph attributes are dropped with a warning. |
| Skins | Supported with limits | Keeps inverse bind matrices and rest transforms. A skin can contain 256 joints. The packer keeps and renormalizes each vertex's four strongest influences. |
| Animation | Supported with limits | Keeps joint or rigid-mesh node TRS and morph-weight tracks with `STEP`, `LINEAR`, and `CUBICSPLINE` interpolation. A model cannot combine a skin with rigid node animation. `--no-node-animation` bakes rigid nodes at rest, and its clips then move no node, including selected ones. |
| Textures, images, and samplers | Supported with limits | Stores embedded PNG and JPEG bytes for browser decoding. KTX2 images of Basis Universal data are decoded and stored as PNG (`KHR_texture_basisu` below). Supports wrapping and minification, magnification, and mip filters. Each packed material has one sampler. |
| Metallic-roughness materials | Supported with limits | Keeps base color, metallic and roughness factors and maps, occlusion, emissive, normal mapping, double-sidedness, and `OPAQUE`, `MASK`, and `BLEND` alpha. Occlusion and metallic-roughness share an ORM texture; a separate occlusion map is merged into it or keeps a binding of its own (not on transmissive materials). |
| Perspective and orthographic cameras | Opt-in | Use `authored: true` to preserve the projection and each lens placement. See [authored cameras](api/pack-reader.md#authored-scenes). |

## Extensions

Opt-in extensions require `authored: true` or `--authored`. Without it, the packer treats them as unsupported.

The packer rejects an unsupported extension in `extensionsRequired`. It warns and continues when an unsupported name appears only in `extensionsUsed`. A compressed buffer or primitive can still fail when read. Meshopt buffer views, Draco geometry, decoder scratch arrays and accessor copies all count toward the [budget for their input file](api/packer.md#budget). The default limits grow with file size up to 2 GiB and 2^30 steps. Embedded fallback images can be used when the unsupported image extension is optional.

| Extension | Status | What the packer does |
| --- | --- | --- |
| `EXT_mesh_gpu_instancing` | Supported | Expands translation, rotation, and scale into geometry parts, or keeps one mesh and the transforms with [`--shared-geometry`](api/packer.md#shared-geometry). It ignores custom instance attributes and rejects skinned instanced meshes or animation on the instanced node itself. |
| `EXT_meshopt_compression` | Supported | Decodes compressed buffer views with the packer's own decoder, then packs the model as if it were stored uncompressed: attribute streams (version 0), triangle and index streams, and the octahedral, quaternion and exponential filters. A fallback buffer without bytes is accepted and never read, whether it is tagged `fallback: true` or the extension is required. A stream that breaks the specification fails, naming the file and the buffer view. |
| `EXT_materials_bump` | Supported with limits | Experimental: the extension is a draft (KhronosGroup/glTF 1901df9). Keeps the factor, the height space and the texture with its placement, sampler and UV set; drawn on WebGPU and WebGL 2. Not drawn with transmission or `KHR_materials_unlit` (dropped with a warning). An animated transform is not applied. See [a height map](api/content-and-geometry.md#a-height-map). |
| `EXT_texture_avif` | Supported with limits | Stores embedded AVIF bytes for browser decoding. See [AVIF textures](#avif-textures). |
| `EXT_texture_webp` | Supported | Stores embedded WebP bytes for browser decoding. |
| `KHR_animation_pointer` | Supported with limits | Keeps `KHR_texture_transform` offset, rotation, and scale channels for texture slots, and the properties under [Animation pointer](#animation-pointer). Other pointers are named in a warning and skipped. A malformed pointer and a wrong value type are refused. |
| `KHR_draco_mesh_compression` | Supported | Decodes Draco 2.2 meshes (sequential and EdgeBreaker connectivity, all mesh prediction schemes and transforms, integer/quantized/normal/float attributes; metadata skipped) into `TRIANGLES`. See [Draco and clearcoat notes](#draco-and-clearcoat-notes) below. |
| `KHR_lights_punctual` | Opt-in | With `authored: true`, preserve point, spot and directional lights. The runtime supplies a finite range for unbounded local lights. |
| `KHR_node_visibility` | Opt-in | With `authored: true`, preserve local visibility. Use `addAuthoredModel` to apply hidden ancestors to drawing and picking. |
| `KHR_materials_clearcoat` | Supported with limits | Keeps coat/roughness factors and coat strength (R), roughness (G), and normal maps with samplers, UV sets, transforms, and normal scale; drawn on both WebGPU and WebGL 2. See [Draco and clearcoat notes](#draco-and-clearcoat-notes) below. |
| `KHR_materials_dispersion` | Supported | Keeps dispersion for transmissive volumes. The exact glass path refracts red, green, and blue using separate IORs. See [G5](../design/20-custom-shaders.md#engine-glass-decisions-6-14-20). |
| `KHR_materials_emissive_strength` | Supported | Applies emissive strength to the material's emissive factor. |
| `KHR_materials_ior` | Supported | Packs the dielectric index of refraction for Fresnel reflectance and the transmission ray. Defaults to `1.5`. |
| `KHR_materials_specular` | Supported | Keeps the dielectric specular factor, color, and both texture slots. |
| `KHR_materials_transmission` | Supported | Keeps the factor and red-channel map. The renderer refracts the opaque scene capture and samples its mip chain for rough glass. Overlapping glass draws sample that same capture. See [G4](../design/20-custom-shaders.md#engine-glass-decisions-6-14-20) for the blur calculation. |
| `KHR_materials_unlit` | Supported | Draws base color and alpha without PBR lighting. |
| `KHR_materials_variants` | Supported | The pack keeps [variant names and mappings](pack-format.md#material-variants). From 0.9.0, [`zorzajs/variants`](api/variants.md) selects them; without it the default materials are drawn. Points and lines keep their default. |
| `KHR_materials_volume` | Supported with limits | On transmissive materials, keeps thickness, the green-channel thickness map, attenuation color, and attenuation distance. The renderer applies attenuation along the refracted path. |
| `KHR_materials_sheen` | Supported with limits | Keeps the colour and roughness factors and both textures with one placement; drawn on WebGPU and WebGL 2. Not drawn with transmission or `KHR_materials_unlit` (dropped with a warning). A texture on `TEXCOORD_1` or an animated transform is not applied. See [material lobes](api/content-and-geometry.md#material-lobes). |
| `KHR_materials_diffuse_roughness` | Supported with limits | A Khronos draft, so a later change to it may change what a file means. Keeps the factor and its texture; drawn as energy-preserving Oren-Nayar on WebGPU and WebGL 2. Not drawn with transmission or `KHR_materials_unlit` (dropped with a warning). A texture on `TEXCOORD_1` or an animated transform is not applied. See [material lobes](api/content-and-geometry.md#material-lobes). |
| `KHR_materials_iridescence` | Supported with limits | Keeps the strength, film index and thickness range and both textures with one placement; drawn on WebGPU and WebGL 2. The film's colour is taken at the view angle and is the same for every light. Not drawn with transmission or `KHR_materials_unlit` (dropped with a warning). A texture on `TEXCOORD_1` or an animated transform is not applied. See [material lobes](api/content-and-geometry.md#material-lobes). |
| `KHR_materials_anisotropy` | Supported with limits | Keeps the strength, the rotation and the texture with its placement; drawn on WebGPU and WebGL 2. The environment is read once, in a bent direction, not filtered along the highlight. Not drawn with transmission or `KHR_materials_unlit` (dropped with a warning). A texture on `TEXCOORD_1` or an animated transform is not applied. See [material lobes](api/content-and-geometry.md#material-lobes). |
| `KHR_mesh_quantization` | Supported | Decodes quantized integer vertex attributes and requantizes them into the packed vertex layout. |
| `KHR_meshopt_compression` | Supported | As `EXT_meshopt_compression`, and also version 1 attribute streams and the color filter. |
| `KHR_texture_basisu` | Supported | Decodes embedded KTX2 images of BasisLZ/ETC1S or UASTC data with the packer's own decoders, UASTC stored whole or supercompressed with Zstandard or zlib, and stores level 0 as a PNG of its pixels. That PNG gets mip levels and `--compress` variants as any PNG texture does. A texture that also names a PNG, JPEG, or WebP source packs from that image instead, stored as it is. One-channel textures decode to red, two-channel textures to red and green, such as a normal map's X and Y. Cube maps, texture arrays, 3D textures, and animations are rejected, naming the image. |
| `KHR_texture_transform` | Supported with limits | Keeps the applicable texture coordinate set, offset, rotation, and scale through baking or draw-time transforms. Each slot can use either stored set. |

### AVIF textures

The packer takes the AVIF source, then the WebP source, then `source`. The pack holds one image, so a PNG or JPEG fallback is not stored. To pack the fallback, export without the extension.

Neither the CLI nor the browser packer decodes AV1. Both copy the bytes and read the size from the file, and a truncated file is refused. The browser decodes the image when the scene is created, through `createImageBitmap`. A browser that cannot decode it throws an error that names the texture and `image/avif`.

`--compress` and impostor baking need PNG pixels, so they leave an AVIF image as it is and say so.

### Animation pointer

| Object | Properties | Needs |
| --- | --- | --- |
| Material | `baseColorFactor`, `metallicFactor`, `roughnessFactor`, `emissiveFactor`, `emissiveStrength`, normal `scale`, occlusion `strength` | Nothing |
| Light | `color`, `intensity`, `range`, `spot/innerConeAngle`, `spot/outerConeAngle` | `authored: true` |
| Camera | `perspective/yfov`, `orthographic/ymag` | `authored: true` |
| Node | `KHR_node_visibility/visible`, `STEP` only | `authored: true` |

An unlit material animates its base colour only. The normal scale needs a normal map, and the occlusion strength needs an occlusion map in the ORM texture. The alpha of an `OPAQUE` material is ignored, as glTF says. `alphaCutoff`, `orthographic/xmag`, clip planes, node transforms and morph weights given as pointers are skipped with a warning. [Property tracks](../guides/animation.md#property-tracks) shows how to play them.

### Draco and clearcoat notes

- **Draco (`KHR_draco_mesh_compression`).** Decoded indices and attributes are written in each accessor's component type while preserving other attributes, morph targets, and sparse storage. Primitives must be `TRIANGLES` or `TRIANGLE_STRIP` with a 3-index-per-triangle accessor (`TRIANGLE_STRIP` packs as decoded triangles). Invalid streams or mismatched accessors fail naming the file and primitive — even if the extension is only in `extensionsUsed` alongside uncompressed fallback accessors.
- **Clearcoat (`KHR_materials_clearcoat`).** A coat normal map generates mesh tangents like a base normal map. A zero factor stores nothing; unlit materials drop the coat with a warning, and animated coat texture transforms are skipped with a warning. Both backends draw the coat's GGX highlight and environment reflection over the Fresnel-dimmed base material, transmission included: over glass the coat dims the refracted light, the volume's attenuation and the glass's own reflection. One placement serves all three coat textures; coat textures on `TEXCOORD_1` and rotated/mirrored coat normal maps are omitted or approximated with a warning.
