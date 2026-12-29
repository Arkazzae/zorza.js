// CPU-side content the renderer accepts. The renderer knows nothing about
// files: the pack reader (src/asset/) produces exactly these records, and the
// procedural generators in examples/shared/ do the same until packs exist.
//
// Everything here is validated once in Renderer.createScene; the frame loop
// assumes it is valid.

import type { VertexAttributeFormat } from '../core/attribute-format.ts';
import type { CompressedLevels } from '../gpu/texture-levels.ts';

export type VertexLayoutName = 'static' | 'skinned';
export type IndexFormat = 'uint16' | 'uint32';

export interface SubmeshDesc {
  /** First index of this submesh inside MeshDesc.indices (in indices, not bytes). */
  readonly firstIndex: number;
  readonly indexCount: number;
  /** Added to every index of the range (drawIndexed baseVertex). Default 0. */
  readonly baseVertex?: number;
  /** Index into SceneContent.materials. */
  readonly material: number;
}

export type { VertexAttributeFormat };

/**
 * A mesh's own vertex attribute: `size` values a vertex, in vertex order (MeshInput.attributes), stored little-endian as
 * `format` says.
 */
export interface VertexAttributeDesc {
  readonly name: string;
  readonly size: 1 | 2 | 3 | 4;
  /** @default 'float32', `size` × 4 bytes a vertex. A compact format takes a whole element a vertex, whatever `size`. */
  readonly format?: VertexAttributeFormat;
  readonly data: Uint8Array;
}

/** One copy of a shared mesh, in model space (MeshDesc.placements). */
export interface MeshPlacement {
  readonly position: readonly [number, number, number];
  /** Unit quaternion x, y, z, w. */
  readonly rotation: readonly [number, number, number, number];
  /** Per axis, negative on a mirrored one; never 0. */
  readonly scale: readonly [number, number, number];
  /** The glTF node that places this copy. */
  readonly node: number;
  /** Its EXT_mesh_gpu_instancing instance, or −1 for a node that places the mesh itself. */
  readonly instance: number;
  /** The static's flags from PackInput.statics, as StaticInstanceDesc takes them; absent for the defaults. */
  readonly lightMask?: number;
  readonly castShadows?: boolean;
  readonly visibility?: number;
  /** The scene edit group the static is added in. */
  readonly group?: number;
}

/** A range of a mesh's indices that is one instance of an imported instanced node (MeshDesc.instanceSources). */
export interface InstanceSourceDesc {
  readonly firstIndex: number;
  readonly indexCount: number;
  /** The glTF node index. */
  readonly node: number;
  /** The instance within it, from 0. */
  readonly instance: number;
}

export interface MeshDesc {
  /** Indexed cuts supplied by buildClusterMesh from zorzajs/cluster-lod. */
  readonly clusterLod?: import('../core/cluster-lod.ts').ClusterLodData;
  /** A resident fixed cut awaiting a streamed hierarchy. Keep initial statics eligible for view-dependent draws. */
  readonly clusterStream?: boolean;
  readonly name: string;
  readonly layout: VertexLayoutName;
  readonly vertexCount: number;
  /**
   * vertexCount × stride bytes in the ARCHITECTURE §5 layout
   * (static 24 B, skinned 32 B; see src/render/vertex-layout.ts). uv.zw, the
   * lightmap UV, is plain unorm16 over [0, 1]; the instance's lightmap
   * placement maps it into the atlas.
   */
  readonly vertices: Uint8Array;
  /** Little-endian indices; uint16 when vertexCount ≤ 65 535, else uint32. */
  readonly indices: Uint8Array;
  readonly indexFormat: IndexFormat;
  /** Position dequantisation box: position = aabbMin + unorm16 × (aabbMax − aabbMin). */
  readonly aabbMin: ArrayLike<number>;
  readonly aabbMax: ArrayLike<number>;
  /**
   * Set when the positions are multiples of this step (buildAlignedMesh, PackInput.positionStep): aabbMin to
   * aabbMax is then 65,535 steps, far wider than the mesh, and boundsMin/boundsMax are the box it is culled by.
   */
  readonly positionStep?: number;
  /**
   * Box that holds the mesh wherever it can be drawn, when that is not
   * the box above: a skinned mesh under its clips (the packer measures every
   * clip pose, ARCHITECTURE.md §8), or a mesh with a position step, whose own
   * box is much tighter. Dynamic instances are culled with the
   * sphere around it; absent, with the sphere around the dequantisation box.
   * Both or neither. Code that moves a mesh with a position step by changing
   * aabbMin and aabbMax moves these with them. Joints moved beyond the clips (IK, look-at, springs,
   * blends and layers that reach poses no clip contains) are not known when
   * packing: a game that does that widens the box before createScene.
   */
  readonly boundsMin?: ArrayLike<number>;
  readonly boundsMax?: ArrayLike<number>;
  /** uv0 range: uv0 = uvMin + unorm16 × (uvMax − uvMin). */
  readonly uvMin: ArrayLike<number>;
  readonly uvMax: ArrayLike<number>;
  /**
   * uv.zw holds vertex colours instead of the lightmap UV: bytes 20–23 of every vertex are linear R, G, B, A
   * in unorm8 (glTF COLOR_0), multiplied into the base colour and alpha like a tint. Such a mesh draws with
   * pipeline variants of its own and cannot take a lightmap (createScene fails on a static that gives one).
   */
  readonly vertexColors?: boolean;
  /** Optional second set of material coordinates, two little-endian float32 values per vertex. */
  readonly secondaryUv?: Uint8Array;
  /**
   * The mesh's own vertex attributes, in order (MeshInput.attributes, TocMesh.attributes), read by name by shader hooks
   * and materials; names and sizes take part in pipeline and batch compatibility. In a scene with hooks, statics of meshes
   * whose attribute names, sizes and formats agree merge into static geometry like other statics, their attributes with
   * them; a `mutable` mesh with attributes stays instanced, so that updates reach it.
   */
  readonly attributes?: readonly VertexAttributeDesc[];
  /**
   * Morph targets (glTF primitive targets): per-vertex deltas the vertex shader adds, weighted by the
   * instance's morph weights, before skinning. A mesh with them draws with pipeline variants of its own
   * (ARCHITECTURE §6), is never merged, and is culled with boundsMin/boundsMax, which must hold every
   * shape its weights can give it.
   */
  readonly morph?: MorphDesc;
  readonly submeshes: readonly SubmeshDesc[];
  /**
   * Index ranges that are copies of an EXT_mesh_gpu_instancing node, as packs made from 0.9.0 say (each inside one
   * submesh). A pick that hits one reports MeshHit.sourceNode and sourceInstance. Triangles may be reordered within
   * a range.
   */
  readonly instanceSources?: readonly InstanceSourceDesc[];
  /**
   * The copies of a mesh a pack kept once (PackInput.sharedGeometry): the vertices are in the mesh's own space, and
   * each entry places one copy in the model's space. scene.add of the model, addAuthoredModel, placeSharedModel and a static
   * `{ model }` place them all; an instance or static of the mesh itself shows one copy where it is put. The renderer
   * does not read it.
   */
  readonly placements?: readonly MeshPlacement[];
  /**
   * Scene.pick and the pointer events of its instances (`on('pointerdown', …)`) can hit this mesh: its positions, uv0
   * and indices, and the statics placed with it, are copied while the scene loads, with a tree of boxes over the
   * triangles (Scene.pickBytes counts them). The mesh must be static, or skinned as rigid parts stored as joints
   * (every vertex of a triangle on one joint at full weight, as the packer stores animated and selected nodes), without
   * morph targets: createScene throws otherwise, unless it says 'posed'.
   *
   * 'posed', from 0.9.0, also takes meshes that bend and meshes with morph targets, and hits them where they are drawn
   * now. The picker keeps their rest positions, joints, weights and position deltas, and a pick whose ray comes near an
   * instance poses all its vertices on the CPU: work in proportion to vertices × (active targets + 4) and triangles.
   * @default false (nothing is copied, a pick passes through it, and `on()` on its instances throws)
   */
  pick?: boolean | 'posed';
  /**
   * Its instances can take a scale per axis (`scale = [x, y, z]`) and a negative one (a mirror), and can be children of
   * an instance that has one. Every instance of it draws through the mesh's stretch twins: 12 multiplies and one load
   * more per vertex, and the twin pipelines are compiled while the scene loads.
   * @default false (one uniform, positive scale; a scale per axis throws and names this field)
   */
  stretch?: boolean;
  /**
   * Every index is already known to be below vertexCount (the pack reader sets it after its own
   * check in verify mode), so the renderer skips its per-index pass over this mesh at load.
   */
  readonly indicesChecked?: boolean;
}

/**
 * Morph targets of a mesh in the pack's form (src/asset/pack-format.ts MORPH_WORDS): for target t and vertex v,
 * MORPH_WORDS[attributes] little-endian u32 words at word (t · vertexCount + v) · words, holding snorm16
 * components two per word (position xyz, then normal xyz, then tangent xyz), each × the target's scale.
 */
export interface MorphDesc {
  readonly targetCount: number;
  /** 1 position; 2 position and normal; 3 position, normal and tangent. */
  readonly attributes: number;
  /** targetCount × vertexCount × MORPH_WORDS[attributes] × 4 bytes. */
  readonly deltas: Uint8Array;
  /** Three per target: the scale of its position (model units), normal and tangent deltas. */
  readonly scales: ArrayLike<number>;
  /** Default weight of each target (absent: 0), used where an instance gives none. */
  readonly weights?: ArrayLike<number>;
}

/**
 * What the texture is sampled as; decides the GPU format. 'specular' (KHR_materials_specular) is sRGB RGBA:
 * the specular colour in RGB, the specular weight in A, which an sRGB texture leaves linear. 'data' is a typed texture
 * (TextureDesc.texels), whose format says what it holds.
 */
export type TextureUsage = 'color' | 'emissive' | 'normal' | 'orm' | 'specular' | 'transmission' | 'thickness' | 'data';
export type ColorSpace = 'srgb' | 'linear';

/**
 * Pixels in memory: `width` × `height` texels, rows top to bottom, four bytes per texel (R, G, B, A), alpha not
 * premultiplied. An ImageData is one (its colour space must be 'srgb'). The bytes are uploaded as they are: for base
 * colour, emissive and specular they are sRGB-encoded colour, as an image's bytes are. For normal, ORM, transmission
 * and thickness they are linear data (a normal texture keeps R and G).
 */
export interface TexturePixels {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array | Uint8ClampedArray;
}

/**
 * A decoded texture source. An ImageBitmap must have been decoded with premultiplyAlpha and colorSpaceConversion
 * 'none'. A canvas (2D, WebGL or WebGPU) is read as createImageBitmap reads it with those options, which undoes the
 * premultiplication a canvas stores. ImageData and TexturePixels are uploaded byte for byte.
 */
export type TextureImage = ImageBitmap | HTMLCanvasElement | OffscreenCanvas | ImageData | TexturePixels;

/** The shape of a typed texture: a volume, or a stack of 2D layers of one size. */
export type TexelDimension = '3d' | '2d-array';

/**
 * The formats of a typed texture, all filterable on both backends. An 8-bit one takes its data as bytes, a float one as
 * a Float32Array, which the engine stores as half floats.
 */
export type TexelFormat = 'r8unorm' | 'rg8unorm' | 'rgba8unorm' | 'rgba8unorm-srgb' | 'r16float' | 'rg16float' | 'rgba16float';

/**
 * The texels of a typed 3D or 2D-array texture: `depth` slices or layers of `height` rows of `width` texels, tightly
 * packed in that order, with the format's channels per texel.
 */
export interface TextureTexels {
  readonly dimension: TexelDimension;
  readonly width: number;
  readonly height: number;
  /** Slices of a 3D texture, or layers of an array. */
  readonly depth: number;
  /** @default 'rgba8unorm' */
  readonly format?: TexelFormat;
  readonly data: Uint8Array | Uint8ClampedArray | Float32Array;
  /**
   * How the texture is made: set by texelTexture (zorzajs/texels), which is how a description is written. The engine
   * calls it while the scene loads, with the WebGPU device or the WebGL 2 context's record.
   */
  readonly make: (owner: unknown, mem: unknown, desc: { readonly name?: string }, format?: unknown) => unknown;
}

export interface TextureOptions {
  /** Label for diagnostics (default a name based on the texture index). */
  readonly name?: string;
  readonly usage: TextureUsage;
  /** Defaults to 'srgb' for color, emissive and specular, or 'linear' for normal, orm, transmission and thickness. */
  readonly colorSpace?: ColorSpace;
  /** Generate a full mip chain on the GPU (default true). */
  readonly mipmaps?: boolean;
  /**
   * Compress the picture into blocks on the GPU while it loads: BC7 for color and data and BC5 for normal maps, or
   * ASTC 4 × 4 on a device without BC. It then takes a quarter of the GPU memory of RGBA8 (a normal map half of RG8)
   * and loses a little detail, as a pack's `--compress` variants do. The first load that compresses waits for the
   * encoder's shaders to compile, for a second or two where no cache has them. A picture whose sides are not
   * multiples of 4, and any picture on a device that samples neither family, stays uncompressed with a console
   * warning. It has no effect on levels given as `compressed`; an editable texture or a view target that asks for it
   * is refused.
   * @default false
   */
  readonly compress?: boolean;
  /**
   * `false` uploads the picture, or its block-compressed levels, at its own size on every tier, past the tier's texture
   * size: for text atlases, lookup and control maps and data textures, whose texels must not be mixed. Past the
   * device's limit it is still shrunk, with a console warning.
   * @default true
   */
  readonly resize?: boolean;
}

/**
 * A texture from a decoded image, from encoded bytes and their MIME type, or from block-compressed levels. Compressed
 * levels are uploaded as given, without decoding or generating mips (`mipmaps: false` keeps only the first level);
 * their format must serve the usage (an sRGB format of BC7, ASTC or ETC2 for color, emissive and specular, a linear
 * one for orm, transmission and thickness, BC5, linear ASTC or EAC RG11 for normal) and the device must offer its
 * family (engine.caps.bc, astc, etc2), else createScene fails naming the texture. Levels larger than the tier's
 * texture size are left out, as an image is downsized, while the next level is still whole blocks of the format; a
 * chain that cannot start within the device's texture limit then fails createScene, naming the texture.
 */
export type TextureDesc = TextureOptions & (
  | { readonly image: TextureImage; readonly bytes?: never; readonly mime?: never; readonly compressed?: never; readonly target?: never; readonly texels?: never }
  | { readonly image?: never; readonly bytes: Uint8Array; readonly mime: string; readonly compressed?: never; readonly target?: never; readonly texels?: never }
  | { readonly image?: never; readonly bytes?: never; readonly mime?: never; readonly compressed: CompressedLevels; readonly target?: never; readonly texels?: never }
  | { readonly image?: never; readonly bytes?: never; readonly mime?: never; readonly compressed?: never; readonly target: ViewTargetSize; readonly texels?: never }
  /**
   * A typed 3D or 2D-array texture, which hooks (HookDesc.textureTypes) and screen passes sample. Its usage is 'data'
   * and `mipmaps` is off unless true.
   */
  | { readonly image?: never; readonly bytes?: never; readonly mime?: never; readonly compressed?: never; readonly target?: never; readonly texels: TextureTexels }
);

/**
 * A view target's size in output pixels (TextureDesc.target): a texture a camera view draws into (Engine.frameViews)
 * and materials sample in their base colour or emissive slot, holding the view's scene-linear colour (the display
 * conversion is applied where it is presented). On WebGL 2 it needs float colour targets; its size is fixed when the
 * scene is built.
 */
export interface ViewTargetSize {
  readonly width: number;
  readonly height: number;
}

/**
 * How a material's alpha is used. `'opaque'`, `'mask'` and `'blend'` are glTF's modes. `'additive'` is drawn as a
 * blended material (after the solids, far to near in the one blend list, depth-tested, no depth write, never casting a
 * shadow) whose colour × alpha is added to what lies behind it, hiding none of it: fire, sparks, glow, light shafts.
 * Alpha (factor × texture × tint × vertex colour) scales what it adds; lit or unlit like any material; in fog its light
 * fades out rather than towards the fog colour. Pipeline variants of its own (ARCHITECTURE §6, §7).
 *
 * `'multiply'` and `'premultiplied'` are drawn among the blended surfaces too. Multiply scales what lies behind by the
 * surface's colour, by as much as its alpha says: stains, shade, tinted glass; use it with `unlit`, or light on the
 * surface scales as well. Premultiplied takes the colour as already multiplied by the alpha, so a colour above the alpha
 * glows.
 */
export type AlphaMode = 'opaque' | 'mask' | 'blend' | 'additive' | 'multiply' | 'premultiplied';

/**
 * How a material's textures are sampled (field names as in GPUSamplerDescriptor). Every field is
 * optional; what is left out is the engine's default: repeat, linear filters, linear between mip levels.
 * One sampler serves all of a material's textures and the shadow pass's alpha test of its base colour.
 */
export interface MaterialSampler {
  /** Addressing outside [0, 1] along U and V (default MaterialDesc.wrap, else 'repeat'). */
  readonly addressModeU?: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  readonly addressModeV?: 'repeat' | 'clamp-to-edge' | 'mirror-repeat';
  /** Filter where the texture is magnified (default 'linear'). */
  readonly magFilter?: 'linear' | 'nearest';
  /** Filter inside a mip level where the texture is minified (default 'linear'). */
  readonly minFilter?: 'linear' | 'nearest';
  /** Between mip levels (default 'linear'); 'none' samples the full-size level only (glTF's NEAREST and LINEAR min filters). */
  readonly mipmapFilter?: 'linear' | 'nearest' | 'none';
}

/**
 * KHR_materials_specular: the strength and the f0 colour of the dielectric's specular reflection. The
 * dielectric's f0 becomes min(((ior − 1) / (ior + 1))² × color × colour texture RGB, 1) × weight and its f90 the weight,
 * weight = strength × weight texture A; its diffuse part is weighted by 1 − the largest channel of its Fresnel
 * term. The metal is not affected. Every field is optional; the defaults draw as a material without it.
 */
export interface MaterialSpecular {
  /** Strength of the reflection in [0, 1] (default 1). */
  readonly strength?: number;
  /** Reflection colour as '#rrggbb' (sRGB) or linear RGB, which may exceed 1 (default [1, 1, 1]). */
  readonly color?: string | ArrayLike<number>;
  /** Index into SceneContent.textures (usage 'specular'): the weight, in its A channel. */
  readonly strengthTexture?: number;
  /** Index into SceneContent.textures (usage 'specular'): the colour, in RGB. May share `strengthTexture`: one GPU texture then. */
  readonly colorTexture?: number;
  /**
   * Placement of both specular textures relative to the others, applied to the placed uv0 in the fragment shader:
   * [a, b, c, d, tx, ty] as MaterialDesc.normalUv (default: none).
   */
  readonly uv?: ArrayLike<number>;
  /** Colour texture placement when this material uses two UV sets. Defaults to uv. */
  readonly colorUv?: ArrayLike<number>;
}

/**
 * KHR_materials_clearcoat: a clear dielectric layer (IOR 1.5) over the material. Each light and the environment add
 * the coat's own GGX highlight, with its roughness and normal, weighted by its strength and its Fresnel term; what lies
 * under it (the lit material, its emission included) is dimmed by strength × the coat's Fresnel at the view. Without a
 * normal map of its own the coat follows the geometry's normal, not the material's normal map.
 */
export interface MaterialClearcoat {
  /** The coat's strength in [0, 1]; 0 (the default) draws the material as without the coat. */
  readonly strength?: number;
  /** Coat roughness in [0, 1] (default 0). */
  readonly roughness?: number;
  /** Index into SceneContent.textures (a linear usage, such as 'orm'): the strength, in R. */
  readonly strengthTexture?: number;
  /** Index into SceneContent.textures (a linear usage): the roughness, in G. May share `strengthTexture`. */
  readonly roughnessTexture?: number;
  /** Index into SceneContent.textures (usage 'normal'): the coat's own normal map. */
  readonly normalTexture?: number;
  /** Scale of the coat normal map (default 1). */
  readonly normalScale?: number;
  /**
   * Placement of the three coat textures relative to the others, applied to the placed uv0 in the fragment shader:
   * [a, b, c, d, tx, ty] as MaterialDesc.normalUv (default: none). The coat's normal map takes the vertex tangents
   * as they are, so a placement that rotates or mirrors it is not followed by its frame.
   */
  readonly uv?: ArrayLike<number>;
}

/*
 * The four lobes below (KHR_materials_sheen, _anisotropy, _iridescence, _diffuse_roughness) change how a lit material
 * reflects. A lobe whose factor is 0 (the default) is off and leaves the material as without it. They are ignored on an
 * unlit material. A material with transmission, a custom hook or shader definition or an impostor is drawn without
 * them, and the console says so. Their textures
 * share one placement (`uv`, [a, b, c, d, tx, ty] as MaterialDesc.normalUv); two that give different ones are refused.
 * Where one shader stage samples fewer textures than the material has, maps are left out with a console warning.
 */

/** KHR_materials_sheen: a soft lobe at grazing angles, as on cloth, over the material and under its coat. */
export interface MaterialSheen {
  /** Sheen colour, linear RGB or '#rrggbb'; black is off. @default black */
  readonly color?: readonly [number, number, number] | ArrayLike<number> | string;
  /** Sheen roughness in [0, 1], drawn as at least 0.07. @default 0 */
  readonly roughness?: number;
  /** Index into SceneContent.textures (usage 'color'): the colour, in RGB. */
  readonly colorTexture?: number;
  /** Index into SceneContent.textures: the roughness, in A. May be `colorTexture`, whose alpha stays linear. */
  readonly roughnessTexture?: number;
  /** One placement for both textures, [a, b, c, d, tx, ty]. @default identity */
  readonly uv?: ArrayLike<number>;
}

/**
 * KHR_materials_diffuse_roughness (a Khronos draft): the diffuse lobe becomes an energy-preserving Oren-Nayar one, as
 * on unglazed clay, plaster or felt.
 */
export interface MaterialDiffuseRoughness {
  /** Diffuse roughness in [0, 1]; 0 is off. @default 0 */
  readonly roughness?: number;
  /** Index into SceneContent.textures: multiplies `roughness`, read in R. @default none */
  readonly texture?: number;
  /** The texture's placement, [a, b, c, d, tx, ty]. @default identity */
  readonly uv?: ArrayLike<number>;
}

/** KHR_materials_iridescence: a thin film over the surface, whose interference tints what it reflects. */
export interface MaterialIridescence {
  /** Strength in [0, 1]; 0 is off. @default 0 */
  readonly strength?: number;
  /** Index of refraction of the film, at least 1. @default 1.3 */
  readonly ior?: number;
  /** Film thickness in nanometres where the thickness texture is 0. @default 100 */
  readonly thicknessMinimum?: number;
  /** Film thickness in nanometres where the texture is 1, and without a texture. @default 400 */
  readonly thicknessMaximum?: number;
  /** Index into SceneContent.textures: multiplies `strength`, read in R. @default none */
  readonly strengthTexture?: number;
  /** Index into SceneContent.textures: the thickness, read in G. It can be `strengthTexture`. @default none */
  readonly thicknessTexture?: number;
  /** One placement for both textures, [a, b, c, d, tx, ty]. @default identity */
  readonly uv?: ArrayLike<number>;
}

/** KHR_materials_anisotropy: a highlight stretched along a direction of the tangent plane, as on brushed metal. */
export interface MaterialAnisotropy {
  /** Strength in [0, 1]; 0 is off. @default 0 */
  readonly strength?: number;
  /** Turn of the direction from the mesh's tangent toward its bitangent, in radians. @default 0 */
  readonly rotation?: number;
  /** Index into SceneContent.textures: the direction in RG, in [-1, 1], and B multiplying `strength`. @default none */
  readonly texture?: number;
  /** The texture's placement, [a, b, c, d, tx, ty]; it does not turn the direction. @default identity */
  readonly uv?: ArrayLike<number>;
}

/**
 * A texture slot whose placement can be animated (MaterialDesc.animatedUv, Material.setTextureTransform): base colour,
 * normal, ORM, emissive, or the specular textures (one placement serves both).
 */
export type TextureSlot = 'color' | 'normal' | 'orm' | 'emissive' | 'specular' | 'transmission' | 'thickness';

/** Texture slots that can sample the mesh's independent material UVs. Base colour always uses the primary set. */
export type SecondaryUvSlot = Exclude<TextureSlot, 'color'> | 'specularColor' | 'occlusion' | 'bump';

/**
 * An ambient occlusion map of its own (MaterialDesc.occlusion), for one that does not share the ORM texture's UVs,
 * placement or sampler. Its R channel (linear) replaces the ORM texture's R; MaterialDesc.occlusionStrength scales it,
 * and it darkens ambient light only.
 */
export interface MaterialOcclusion {
  /** A linear texture index; R is read. */
  readonly texture: number;
  /**
   * Placement, [a, b, c, d, tx, ty] as MaterialDesc.normalUv: on the placed uv0, or on MeshDesc.secondaryUv where
   * MaterialDesc.secondaryUv lists 'occlusion'. Default the identity.
   * @default identity
   */
  readonly uv?: ArrayLike<number>;
  /** Its own sampler; default the material's. @default the material's */
  readonly sampler?: MaterialSampler;
}

/**
 * A height map that bends the shading normal (MaterialDesc.bump; glTF EXT_materials_bump, a draft of the Vendor
 * extension at KhronosGroup/glTF 1901df9, so this field is experimental). No geometry moves. Where MaterialDesc also
 * has a normal map, the two are blended by reoriented normal mapping.
 */
export interface MaterialBump {
  /** A linear texture index; R is the height, 0 to 1. */
  readonly texture: number;
  /** The height of a texel of 1, in metres of the space `heightSpace` names. Negative for a map that reads inwards. */
  readonly factor: number;
  /**
   * The space `factor` is measured in. 'object': the mesh's own, so the height scales with the object; its statics are
   * then drawn instanced, not merged. 'world': the scene's.
   * @default 'object'
   */
  readonly heightSpace?: 'object' | 'world';
  /**
   * Placement, [a, b, c, d, tx, ty] as MaterialDesc.normalUv: on the placed uv0, or on MeshDesc.secondaryUv where
   * MaterialDesc.secondaryUv lists 'bump'.
   * @default identity
   */
  readonly uv?: ArrayLike<number>;
  /** Its own sampler; default the material's. @default the material's */
  readonly sampler?: MaterialSampler;
}

/** Dielectric transmission and volume (KHR_materials_transmission and KHR_materials_volume). */
export interface MaterialGlass {
  /** Fraction of light transmitted through the dielectric, from 0 to 1. */
  readonly transmission: number;
  /** Approximate distance across the volume in mesh units. Default 0, a thin surface. */
  readonly thickness?: number;
  /**
   * Fade refraction to the unrefracted background near screen edges. Width as a fraction of the shorter
   * viewport side, 0 to 0.5. Default 0 keeps the clamped exit. Thickness and absorption are unchanged.
   */
  readonly refractionEdgeFade?: number;
  /** Strength of RGB separation through the volume (20 divided by the Abbe number). Default 0. */
  readonly dispersion?: number;
  /** Distance in world units at which light takes on attenuationColor. Default Infinity. */
  readonly attenuationDistance?: number;
  /** Transmittance after travelling attenuationDistance: '#rrggbb' (sRGB) or linear RGB in [0, 1]. Default [1, 1, 1]. */
  readonly attenuationColor?: string | ArrayLike<number>;
  /** Linear texture indices. Transmission samples red and thickness samples green. */
  readonly transmissionTexture?: number;
  readonly thicknessTexture?: number;
  /** Texture placements relative to the placed uv0, as MaterialDesc.normalUv. */
  readonly transmissionUv?: ArrayLike<number>;
  readonly thicknessUv?: ArrayLike<number>;
  /** Axis lengths baked into packed mesh geometry. Multiplied by the current instance scale. */
  readonly thicknessScale?: ArrayLike<number>;
}

/** The view grid of a baked impostor (MaterialDesc.impostor; TocImpostor of a pack): its grid of tiles and its kind. */
export interface MaterialImpostor {
  /** Tiles along each side of the atlas: grid² directions, 1 to 64. */
  readonly grid: number;
  /** 'sphere' (every direction, default) or 'hemisphere' (the directions above the model's horizon). */
  readonly kind?: 'sphere' | 'hemisphere';
}

export interface MaterialDesc {
  /** Label for diagnostics (default a name based on the material index). */
  readonly name?: string;
  /** '#rrggbb' (sRGB) or linear RGB; multiplies the colour texture (default [1, 1, 1]). */
  readonly color?: string | ArrayLike<number>;
  /** Opacity from 0 to 1; multiplies the colour texture's alpha (default 1). */
  readonly alpha?: number;
  /** '#rrggbb' (sRGB) or linear RGB, which may exceed 1 (HDR); multiplies the emissive texture (default [0, 0, 0]). */
  readonly emissive?: string | ArrayLike<number>;
  /** Default 1. */
  readonly roughness?: number;
  /** Default 0, a dielectric. */
  readonly metallic?: number;
  /** Default 1. */
  readonly normalScale?: number;
  /** Default 1. */
  readonly occlusionStrength?: number;
  /** Default 'opaque'. */
  readonly alphaMode?: AlphaMode;
  /**
   * Attenuate this blended material through the volume in front of it.
   * @experimental
   */
  readonly volumeFade?: boolean;
  /** Used when alphaMode is 'mask' (default 0.5). */
  readonly alphaCutoff?: number;
  /**
   * The surface's brightness changes where it stands, as with a flickering emissive: zorzajs/upscale keeps less history
   * where it changed. A pattern that only moves, such as a scrolling tile, has the same brightness and gains nothing.
   * Without an upscaler it does nothing. A material that shows a view target has it without being told. Surfaces that
   * write no depth (blend, additive, glass) are not covered.
   */
  readonly reactive?: boolean;
  /** Default false. */
  readonly doubleSided?: boolean;
  /**
   * A portable shader hook the scene registers (SceneOptions.hooks, src/render/hooks.ts), by name: its vertex
   * function moves this material's vertices, in the forward and (with castShadows) the shadow passes, and its surface
   * function changes the surface before lighting. Drawn with pipelines of its own, numbered in the custom range
   * (ARCHITECTURE §20). Not yet with glass or on a mesh with morph targets, nor with a map of its own in `secondaryUv`
   * on a mesh that has a second UV set.
   */
  readonly hook?: string;
  /**
   * Values of the parameters the hook declares (HookDesc.params), by name: a number for an `f32`, 2–4 numbers for a
   * vector. Unset parameters are 0. Materials that differ only in these share their pipelines and draws; change them
   * with Material.params.
   */
  readonly hookParams?: Readonly<Record<string, number | readonly number[]>>;
  /** The textures the hook samples (HookDesc.textures), by name: an index into SceneContent.textures; white where none. */
  readonly hookTextures?: Readonly<Record<string, number>>;
  /**
   * A custom material definition the scene registers (SceneOptions.shaders, src/render/material-shaders.ts; RFC 20
   * rung 2), by name: its vertex and fragment programs draw this material, which takes the definition's blend and cull
   * (a masked definition's coverage meets this material's alphaCutoff); hookParams and hookTextures give its parameters
   * and textures. Not with `hook`, engine textures or extensions. WebGL 2 draws the definition's `compat` in its place.
   */
  readonly shader?: string;
  /**
   * KHR_materials_unlit: the colour is base colour × base colour texture × vertex colour × tint, with no
   * lighting, shadows, environment or emissive; alpha, the mask test, blending and sidedness as usual.
   * Only the base colour texture is sampled. Drawn with pipeline variants of its own (ARCHITECTURE §6);
   * it still casts shadows like any material of its alpha mode.
   */
  readonly unlit?: boolean;
  /**
   * KHR_materials_specular. A material with it is drawn with pipeline variants of its own (ARCHITECTURE §6);
   * ignored on an unlit material, as the extension excludes the two.
   */
  readonly specular?: MaterialSpecular;
  /** Dielectric index of refraction. Defaults to 1.5. Zero selects glTF's perfectly reflective compatibility mode. */
  readonly ior?: number;
  /**
   * KHR_materials_clearcoat. A material with a coat (strength above 0) is drawn with pipeline variants of its own and
   * three more textures in its group (ARCHITECTURE §6); ignored on an unlit material, which the extension excludes.
   * Both backends support a coat over glass.
   */
  readonly clearcoat?: MaterialClearcoat;
  /** KHR_materials_sheen. */
  readonly sheen?: MaterialSheen;
  /** KHR_materials_anisotropy. The mesh's tangents give the direction's frame. */
  readonly anisotropy?: MaterialAnisotropy;
  /** KHR_materials_iridescence. */
  readonly iridescence?: MaterialIridescence;
  /** KHR_materials_diffuse_roughness. */
  readonly diffuseRoughness?: MaterialDiffuseRoughness;
  /**
   * A baked impostor (src/pack/impostor.ts): the material draws its mesh,
   * which must be an impostor quad (src/asset/impostor-mesh.ts impostorQuad: the bounding sphere's cube), as a quad
   * facing the camera that shows the model from the atlas tiles nearest the view, lit by the normal atlas. Its
   * `colorTexture` is the colour atlas (sRGB, straight coverage in alpha) and its `ormTexture` the normal atlas (a
   * linear RGBA texture, usage 'orm': the model-frame normal octahedral in rg, depth toward the viewer in b, coverage in
   * a); it takes no normal or emissive texture; the factors apply as usual. Mask mode only (the coverage meets
   * `alphaCutoff`); casts no shadow. Supported on both backends (on WebGL 2 by shaders/gl/impostor-draw.glsl.ts).
   */
  readonly impostor?: MaterialImpostor;
  /** Transmission and volume of a lit material. */
  readonly glass?: MaterialGlass;
  /**
   * In a scene built with fog (SceneOptions.fog), false draws this material without it: a sky dome, a skybox or
   * anything that stands for what lies beyond the fog. Default true; ignored in a scene without fog. Such a material
   * draws with pipeline variants without the fog code (ARCHITECTURE §17).
   */
  readonly fog?: boolean;
  /** Indices into SceneContent.textures; omitted means a neutral default. */
  readonly colorTexture?: number;
  readonly normalTexture?: number;
  /** R occlusion, G roughness, B metallic. */
  readonly ormTexture?: number;
  readonly emissiveTexture?: number;
  /** Texture addressing for all of the material's textures (default 'repeat'); `sampler` sets each axis on its own. */
  readonly wrap?: 'repeat' | 'clamp';
  /**
   * Addressing and filters for all of the material's textures (default: `wrap`, linear filters, mipmapped).
   * Materials whose textures and sampler state are equal share a bind group; samplers are made once per
   * distinct state, at scene build.
   */
  readonly sampler?: MaterialSampler;
  /**
   * Placement of the material's textures on uv0: [scaleU, scaleV, offsetU, offsetV], uv = uv0 × scale + offset
   * (default [1, 1, 0, 0]). Composed with the mesh's uv0 range when an instance record is written, so tiling a
   * texture costs nothing per frame and no shader knows about it; shadow depth sees the same UVs.
   */
  readonly uvScaleOffset?: ArrayLike<number>;
  /**
   * Placement of one texture relative to the others, applied to the placed uv0 in the fragment shader:
   * [a, b, c, d, tx, ty], u' = a·u + b·v + tx, v' = c·u + d·v + ty. A material that sets one is drawn with a
   * pipeline variant compiled for it (ARCHITECTURE §6); the base colour texture always samples uv0 itself.
   * Ignored for a slot without a texture.
   */
  readonly normalUv?: ArrayLike<number>;
  readonly ormUv?: ArrayLike<number>;
  readonly emissiveUv?: ArrayLike<number>;
  /**
   * Set by the pack reader: [a, b, c, d, texCoord], the UV transform the packer wrote into the geometry it
   * packed with this material (its textures expect such UVs). A textured material may replace another on a mesh
   * only when both were packed with the same one; the scene build and spawn check it.
   */
  readonly uvBaked?: ArrayLike<number>;
  /**
   * A separate ambient occlusion map. A material with glass, a hook, a shader definition or an impostor is drawn
   * without it, and the console says so; an unlit material ignores it.
   */
  readonly occlusion?: MaterialOcclusion;
  /**
   * A height map for the shading normal (experimental). A material with glass, a hook, a shader definition or an
   * impostor is drawn without it, and the console says so; an unlit material ignores it.
   */
  readonly bump?: MaterialBump;
  /**
   * Smooths the cut edge of a `mask` material with the tier's multisampling (experimental): the alpha is sharpened to
   * about a pixel around `alphaCutoff` and covers that part of the pixel's samples. With one sample it is the plain
   * cut-off. Shadows, depth and outlines keep the cut-off. Not with glass, a hook, a shader definition or an
   * impostor.
   */
  readonly alphaToCoverage?: boolean;
  /**
   * With alphaMode 'mask': each pixel is cut against a threshold of a 4 × 4 ordered dither of the screen, in place of
   * `alphaCutoff`. About as many pixels remain as the alpha says, in sixteen steps, so hair and fading foliage keep their
   * density far away, at the price of a visible pattern. Shadows and outlines keep the plain cut-off.
   */
  readonly alphaHash?: boolean;
  /**
   * Moves the surface in the depth test only, so that paint or a stamp lying on another surface draws over it. A number
   * is `constant`, in steps of the depth buffer: each is about 1.2e-7 of the distance. `slope` adds that many times the
   * triangle's depth change over a pixel. Positive is toward the viewer. Shadows do not move. Picking moves by
   * `constant` alone, read from the mesh's materials and a static's overrides.
   */
  readonly depthBias?: number | { readonly constant?: number; readonly slope?: number };
  /**
   * `false`: a blended or additive surface draws over whatever stands in front of it, as a marker seen through walls
   * does. It keeps its place among the blended surfaces, so those drawn after it cover it. Picking ignores this.
   */
  readonly depthTest?: boolean;
  /**
   * `true` on a blended or additive surface writes its depth, so that blended surfaces behind it drawn later are hidden.
   * Opaque and mask surfaces always write theirs.
   */
  readonly depthWrite?: boolean;
  /** Slots that sample MeshDesc.secondaryUv. Their placements are relative to that stream, and instance UV transforms apply only to the primary set. */
  readonly secondaryUv?: readonly SecondaryUvSlot[];
  /**
   * Slots whose placement Material.setTextureTransform may move while the scene runs (ARCHITECTURE §8, Material
   * animation); the pack reader sets it for the slots a clip's KHR_animation_pointer tracks move. Each must hold a
   * texture the material samples (an unlit material samples base colour only). Decided at scene build, where the
   * variants that place these slots in the fragment stage compile; a slot not listed cannot be moved. A material whose
   * first textured slot (base colour, then normal, ORM, emissive, specular) is listed has nothing folded into uv0: the
   * instance records carry the mesh's UVs and every textured slot is placed in the fragment stage, so a per-instance
   * UV transform (Scene.setUvTransform) applies before the material's placement on it, and a mask material alpha-tests
   * its shadow at those UVs, without the placement.
   */
  readonly animatedUv?: readonly TextureSlot[];
  /**
   * Starting placement of the base colour texture relative to the placed uv0, [a, b, c, d, tx, ty] as normalUv, on a
   * material whose base colour is animated (animatedUv lists 'color'; given otherwise, the scene build fails). The
   * pack reader sets it when the file's static transform rotates, which the packer does not write into the UVs of an
   * animated slot. Default: none.
   */
  readonly colorUv?: ArrayLike<number>;
}

export interface LightmapPlacement {
  /** Index of the atlas inside the lightmap array (layers are atlas × lightLayers + layer). */
  readonly atlas: number;
  readonly scale: ArrayLike<number>;
  readonly offset: ArrayLike<number>;
}

/** One static placement of a mesh. Statics never move after createScene. */
export interface StaticInstanceDesc {
  readonly mesh: number;
  /**
   * The glTF node, and its EXT_mesh_gpu_instancing instance or −1, this placement stands for. A pick that hits it
   * reports them (MeshHit.sourceNode, sourceInstance). placeSharedModel writes it for the copies of a shared mesh.
   */
  readonly source?: { readonly node: number; readonly instance: number };
  /** Default [0, 0, 0]. */
  readonly position?: ArrayLike<number>;
  /** Unit quaternion [x, y, z, w], default [0, 0, 0, 1]. */
  readonly rotation?: ArrayLike<number>;
  /**
   * false keeps the placement's mesh as it was built, instead of baking its vertices into the static geometry of its
   * chunk (default true). It then costs a draw of its own. For a mesh that edits replace or update, and for tiles that
   * share a border: baking quantises positions again over the bounds of each chunk.
   */
  readonly merge?: boolean;
  /**
   * Uniform scale, or three numbers: a per-axis scale (ARCHITECTURE §5), negative on a mirrored axis. A negative number
   * mirrors through the origin. No component may be 0. A placement that is merged bakes it into its vertices exactly
   * (normals through the inverse transpose, the tangent handedness and the winding of a mirror redone); an instanced
   * one draws with the stretch twins of its mesh. Default 1.
   */
  readonly scale?: number | ArrayLike<number>;
  /** Per-submesh material override (scene material indices); default: the mesh's submesh materials. */
  readonly materials?: readonly number[];
  /** Linear RGBA, default white. */
  readonly tint?: ArrayLike<number>;
  /** Three values portable hooks read as `user` (default 0, 0, 0). A placement with them is drawn instanced, never merged. */
  readonly user?: ArrayLike<number>;
  /**
   * Values of the scene's instance fields (SceneOptions.instanceFields), by name; the others take their defaults. A
   * placement with them is drawn instanced, never merged.
   */
  readonly fields?: Readonly<Record<string, number | readonly number[]>>;
  readonly lightmap?: LightmapPlacement;
  /** Light channels this instance receives (bit i = channel i). Default: all. */
  readonly lightMask?: number;
  /** Draws into shadow maps (default true). Blended materials need a hook with positive shadowOpacity. */
  readonly castShadows?: boolean;
  /**
   * Visibility bits (default 1): a camera view draws and picks the placement when they overlap the view's mask
   * (src/scene-contract/views.ts). Not 0. Statics with other bits than their neighbours get chunks of their own, and merging
   * keeps them apart. Shadows and light channels ignore them. In an editable scene an edit may add statics with them.
   */
  readonly visibility?: number;
  /** Morph weights of a mesh with morph targets, one per target (default: MorphDesc.weights). Fixed, as statics are. */
  readonly morphWeights?: ArrayLike<number>;
}

/** Point and spot lights have a position and a range; a directional light (a sun) only a direction. */
export type LightKind = 'point' | 'spot' | 'directional';

/** Per-light shadow settings; every field is optional. */
export interface ShadowDesc {
  /**
   * Shadow map side as a fraction of the quality tier's shadowMapSize, in (0, 1]
   * (rounded down to a power of two). Default 1 for spot and directional lights, 1/2 per cube face of a point light.
   */
  readonly resolution?: number;
  /** Receiver offset along the surface normal, in shadow-map texels (default 1.5): removes acne on slopes. */
  readonly normalBias?: number;
  /**
   * Receiver offset towards the light, in texels (default 0.5), times the surface's depth slope towards the light from 1
   * to 4. Larger values detach shadows from contacts.
   */
  readonly depthBias?: number;
  /** Spot and point lights: near plane of the shadow projection in metres (default 0.05). Casters nearer the light are clipped. */
  readonly near?: number;
  /**
   * Spot and point lights: static casters are re-rendered only when the light moved further than this many metres
   * (default 0: any move). Until then shadows keep the last pose, so small sways cost no static re-render.
   */
  readonly moveThreshold?: number;
  /** Optional world-space [x, y, z, radius] for one fixed directional shadow map covering a room. */
  readonly fixedSphere?: ArrayLike<number>;
  /** Directional lights: cascade count 1–4, capped by the tier (default 4). */
  readonly cascades?: number;
  /** Directional lights: shadowed distance from the camera in metres (default 60); shadows fade out at its end. */
  readonly distance?: number;
  /** Directional lights: cascade split, uniform (0) to logarithmic (1) (default 0.75). */
  readonly split?: number;
  /** Directional lights: fraction of each cascade cross-faded into the next (default 0.15). */
  readonly blend?: number;
}

export interface LightOptions {
  /** Whether the light starts switched on. Hidden lights keep their intensity. @default true */
  readonly visible?: boolean;
  /**
   * The light's name in `scene.lights`, for an entry of a list or `Scene.addLight`; in a record the key is the name.
   * Not empty, not an index, not a member of every list (`length`, `map`).
   */
  readonly name?: string;
  /** Linear RGB, default [1, 1, 1]. */
  readonly color?: ArrayLike<number>;
  /** Luminous intensity in scene units, default 1. Local lights fall off as 1/d². */
  readonly intensity?: number;
  /** Light layer 0–7, default 0. The frame carries one intensity per layer. */
  readonly layer?: number;
  /** Light channels it affects (bit i = channel i); default all. Matched against instance lightMask. */
  readonly channels?: number;
  /**
   * Shadow maps for this light (default false). Shadow views are assigned at scene build, in light order,
   * up to the tier's shadowCasters spot/point lights and one directional light with shadowCascades cascades.
   */
  readonly castShadows?: boolean;
}

type LocalShadow = Omit<ShadowDesc, 'fixedSphere' | 'cascades' | 'distance' | 'split' | 'blend'> & {
  readonly fixedSphere?: never; readonly cascades?: never; readonly distance?: never; readonly split?: never; readonly blend?: never;
};
export type DirectionalShadow = Omit<ShadowDesc, 'near' | 'moveThreshold'> & {
  readonly near?: never; readonly moveThreshold?: never;
};
export interface LocalLight {
  readonly position: ArrayLike<number>;
  /** Distance at which the light fades to zero. */
  readonly range: number;
  /**
   * Size of the lamp in metres, which caps its near field: the inverse square falloff takes the squared distance as
   * no less than radius squared. Default 0. Volumes read it, surfaces do not yet. A scene's volumes take it up when
   * one of its lights has a radius at createScene.
   */
  readonly radius?: number;
  readonly shadow?: LocalShadow;
}

export type LightDesc = LightOptions & (
  | {
    readonly kind: 'directional';
    /** Direction the light travels. */
    readonly direction: ArrayLike<number>;
    readonly position?: never; readonly range?: never; readonly radius?: never;
    readonly innerAngle?: never; readonly outerAngle?: never;
    readonly shadow?: DirectionalShadow;
  }
  | LocalLight & {
    readonly kind: 'point';
    readonly direction?: never; readonly innerAngle?: never; readonly outerAngle?: never;
  }
  | LocalLight & {
    readonly kind: 'spot';
    /** Spot axis pointing away from the light. */
    readonly direction: ArrayLike<number>;
    /** Spot cone half-angles in radians. */
    readonly innerAngle: number;
    readonly outerAngle: number;
  }
);

/**
 * Baked indirect light, one layer per light layer. The shape may grow, but these fields stay.
 */
export interface LightmapSetDesc {
  readonly width: number;
  readonly height: number;
  /** Light layers stored per atlas (1–8); array layer = atlas × layersPerAtlas + lightLayer. */
  readonly layersPerAtlas: number;
  readonly atlasCount: number;
  /** rgba16float texels (IEEE half bits), array-layer-major, rows top to bottom. */
  readonly data: Uint16Array;
}

export interface SceneContent {
  readonly meshes: readonly MeshDesc[];
  /** Defaults to an empty list. */
  readonly textures?: readonly (TextureDesc | import('./edit-plan.ts').EditTextureDesc)[];
  /** Omit to use one default material at index 0. */
  readonly materials?: readonly MaterialDesc[];
  /** Defaults to an empty list. */
  readonly statics?: readonly StaticInstanceDesc[];
  /** Defaults to an empty list. */
  readonly lights?: readonly LightDesc[];
  readonly lightmaps?: LightmapSetDesc;
}

/** Entries by name (a record) or by index (a list). */
export type Named<T> = readonly T[] | Readonly<Record<string, T>>;

/** What createScene takes: SceneContent, with records by name where it takes lists. */
export interface NamedContent extends Omit<SceneContent, 'lights' | 'materials' | 'meshes' | 'statics'> {
  readonly meshes: readonly NamedMesh[] | Readonly<Record<string, (Omit<NamedMesh, 'name'> | NamedGeometry) & { name?: string }>>;
  readonly materials?: Named<MaterialDesc>;
  readonly statics?: readonly NamedStatic[];
  /** A list, or a record by name: `{ sun: { kind: 'directional', … } }`. Defaults to none. */
  readonly lights?: Named<LightDesc>;
}

/** Indexed geometry under a mesh key. One material covers all triangles, as in buildMesh. */
export interface NamedGeometry {
  readonly positions: ArrayLike<number>;
  readonly indices: ArrayLike<number>;
  readonly normals?: ArrayLike<number>;
  readonly uvs?: ArrayLike<number>;
  readonly material?: number | string;
  readonly pick?: boolean | 'posed';
  readonly stretch?: boolean;
}

export interface NamedMesh extends Omit<MeshDesc, 'submeshes'> {
  readonly material?: number | string;
  readonly submeshes: readonly (Omit<SubmeshDesc, 'material'> & { readonly material: number | string })[];
}

export interface NamedStatic extends Omit<StaticInstanceDesc, 'mesh' | 'materials'> {
  readonly mesh: number | string;
  readonly materials?: readonly (number | string)[];
}
