// The light part of the portable hooks (RFC 20 rung 1): their types, constants and the few helpers that code drawing
// no hook still reaches (the registry, stream layouts, module names). The
// checking, composition and translation (hooks.ts, wgsl-subset.ts, screen-hooks.ts, line-hooks.ts,
// material-shaders.ts, gl/hooks.ts) load on demand (forward-variants.ts), only for a scene that uses hooks: a scene without
// them fetches none of that code.

import type { BindingDef } from './bindings.ts';
import type { VertexAttributeFormat } from '../scene-contract/content-types.ts';
import type { ShaderDef } from './material-shaders.ts';
import type { MaterialDesc, TexelDimension, TextureDesc } from '../scene-contract/content-types.ts';
import type { HookModule } from '../gpu/hooks/wgsl-subset.ts';

/** A hook parameter's type: one to four floats. */
export type HookParamType = 'f32' | 'vec2f' | 'vec3f' | 'vec4f';

/**
 * The kind of screen pass whose shader is the engine's own, not a portable hook (zorzajs/screen-effects): it writes all
 * four channels, and one that reads motion is left out of frames that have none. Made by the factories there.
 */
export interface ScreenEffect {
  /** Reads the temporal resolve's per-pixel velocity (`velocityTex`), so it needs temporal antialiasing. */
  readonly motion: boolean;
  /** The pass's fragment stage for one backend's language, which follows the chain's declarations (screen-chain.ts). */
  load(language: 'wgsl' | 'glsl'): Promise<string>;
  /**
   * Not a pass of the chain: an effect drawn inside the main pass from the extra outputs of the opaque surfaces
   * (screen-inputs.ts). Such an entry's stage and fragment stage are not used.
   */
  readonly forward?: ForwardEffect;
}

/** What a screen-space effect inside the main pass is made with; its live numbers are the entry's parameters. */
export interface ForwardEffect {
  readonly kind: 'occlusion' | 'reflections';
  /** The share of the rendered size it computes at: 1 or 0.5. */
  readonly resolution: number;
  /** Occlusion: slices and steps along each side of a slice. */
  readonly slices?: number;
  /** Occlusion: steps a side. Reflections: the most steps a ray takes. */
  readonly steps: number;
}

export interface ScreenHookDesc {
  /** Unique in the engine among screen hooks: another scene may give it only with the same source and parameters. */
  readonly name: string;
  /** WGSL declaring any of `fn distort`, `fn grade` and `fn display`, and their helpers. */
  readonly wgsl: string;
  /** Expose sceneDepthAt, sceneWorldAt and sceneProject. May require a depth resolve under MSAA. */
  readonly depth?: boolean;
  /**
   * Parameters the scene sets (SceneOptions.screenParams, scene.screen.params), by name and type, 16 floats at most:
   * the hook reads them as `c.params.<name>`. Declaration order packs them, each within one vec4f; they start at 0.
   */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** Set by the factories of zorzajs/screen-effects; in a list of passes only. */
  readonly effect?: ScreenEffect;
}

/** Where a screen pass runs among the post passes (ScreenPassDesc.stage). */
export type ScreenStage = 'before-temporal' | 'after-temporal' | 'after-output';

/** The formats a screen pass's own output may have: 'color' is the scene colour's (the canvas's after the output pass). */
export type ScreenPassFormat = 'color' | 'rgba8unorm' | 'rgba16float' | 'r8unorm';

/** A screen pass's own target: a size relative to the stage's, or fixed, and a format. */
export interface ScreenPassOutput {
  /** Share of the rendered size (after-output: of the view's output size), above 0 and at most 1. @default 1 */
  readonly scale?: number;
  /** A fixed width and height in texels, in place of `scale`. */
  readonly size?: readonly [number, number];
  /** @default 'color' */
  readonly format?: ScreenPassFormat;
  /**
   * From 0.9.0: keeps what the last frame left over engine.cut() and ViewList.cut(), a missed frame and a change of
   * the view list, for an output read by 'history' or '<pass>@last'. Needs `size`. One copy for each view that runs the
   * passes, by its place among the canvas views or among the texture views; the single camera is the first canvas view.
   * @default false
   */
  readonly keep?: boolean;
}

/** One pass of a screen pass chain (SceneOptions.screen given as a list). */
export interface ScreenPassDesc {
  /** Unique in the list. Other passes name it as an input, scene.screen.pass(name) sets its parameters. */
  readonly name: string;
  /** The pass's WGSL and parameters, in the form of a single screen hook. */
  readonly hook: ScreenHookDesc;
  /**
   * What the hook reads besides the scene colour, each under an alias that declares `fn <alias>At(uv: vec2f) -> vec4f`:
   * 'color' (the scene colour), 'depth' (the scene depth in x), 'history' (this pass's output of the last frame; .a is 0
   * while there is none), 'beforeVolumes' (the opaque surfaces and the sky before volumes and blended surfaces) or the
   * name of a pass that runs before this one and has an output of its own.
   *
   * From 0.9.0 also '<pass>@last': what any pass with an output (this one too, before or after it in the list) left in
   * the last frame, all four values as stored; all 0 while there is none, or where a value is not a finite number.
   */
  readonly inputs?: Readonly<Record<string, string>>;
  /** The pass's own target. Absent: the pass writes the scene colour, for the passes after it. */
  readonly output?: ScreenPassOutput;
  /** @default 'before-temporal' */
  readonly stage?: ScreenStage;
  /** What happens where the context cannot run the pass: createScene fails ('refuse', the default), or leaves it out. */
  readonly compat?: 'refuse' | 'skip';
  /** Keep the output for the next frame, per view: the hook reads it through an input 'history'. Needs `output`. */
  readonly history?: boolean;
  /** Also run in camera views that draw into textures. Not for 'after-output'. @default false */
  readonly textureViews?: boolean;
  /** Initial values of the hook's parameters, by name; the others are 0. */
  readonly params?: Readonly<Record<string, number | readonly number[]>>;
  /**
   * Typed textures the pass's hook samples, 8 at most, by the names it uses: each a description made by texelTexture
   * (zorzajs/texels), whose shape makes the name a `texture_3d<f32>` or a `texture_2d_array<f32>`, sampled with
   * `screenSampler` (linear, clamped to the edge). One that is also in SceneContent.textures is one texture, which
   * writeTextureLayer writes; any other is made for the passes.
   */
  readonly textures?: Readonly<Record<string, TextureDesc>>;
}

/** A declared parameter and where it lies in the material's hook block (12 floats, material-layout.ts REGION_HOOK). */
export interface HookParam {
  readonly name: string;
  readonly type: HookParamType;
  /** 1–4. */
  readonly width: number;
  /** Float index in the block; a parameter never crosses a 4-float boundary. */
  readonly offset: number;
}

/**
 * A mesh vertex attribute a hook reads (MeshDesc.attributes, by name and size): where it lies in the hook's vertex
 * stream (hook-streams.ts: the declared attributes of each vertex, packed in declaration order) and the vertex input
 * location the hooked entry points read it at.
 */
export interface HookAttribute {
  readonly name: string;
  readonly type: HookParamType;
  /** 1–4: the mesh attribute's size. */
  readonly width: number;
  /** Where it starts in a vertex's part of the stream, in 4-byte words. */
  readonly offset: number;
  /** How the stream holds it (HookDesc.attributes): its WebGPU vertex format, and WebGL 2's size, type and normalizing. */
  readonly format: GPUVertexFormat;
  readonly size: number;
  readonly glType: number;
  readonly unorm: boolean;
  /** HOOK_ATTRIBUTE_LOCATION + its index. */
  readonly location: number;
}

/** The floats of a material's hook block: three vec4f. */
export const HOOK_PARAM_FLOATS = 12;
/** At most this many attributes a hook (as a mesh has at most 4, src/asset/pack-format.ts MAX_VERTEX_ATTRIBUTES). */
export const MAX_HOOK_ATTRIBUTES = 4;
/** The vertex input locations of a hook's attributes, from here (0–4 are the engine's, 5 the secondary UV set). */
export const HOOK_ATTRIBUTE_LOCATION = 6;
/** The varyings that carry them to a surface hook, from here (the engine's take 0–7, the user values 8). */
export const HOOK_ATTRIBUTE_VARYING = 9;
/**
 * The varyings a surface hook's attributes and instance fields may take together, from HOOK_ATTRIBUTE_VARYING: up to
 * location 14, as WebGL 2 promises 15 varying vectors (GLSL ES 3.00 MAX_VARYING_VECTORS) and WebGPU 16.
 */
export const MAX_HOOK_VARYINGS = 6;
/** The floats of an instance's fields (SceneOptions.instanceFields; instance-fields.ts): four vec4f. */
export const INSTANCE_FIELD_FLOATS = 16;
/** At most this many textures a hook (RFC 20: rung 1 keeps within WebGL 2's 16 units, with the engine's own). */
export const MAX_HOOK_TEXTURES = 8;
/** Group 1 bindings of a hook's textures, from here (the engine's take 0–9), and of the sampler they share. */
export const HOOK_TEXTURE_BINDING = 10;
export const HOOK_SAMPLER_BINDING = 18;
/** An attribute of HookDesc.attributes with the format its stream holds it in. */
export interface HookAttributeDesc {
  /** What the hook reads. */
  readonly type: HookParamType;
  /**
   * How the hook's vertex stream holds it, whatever the mesh stores: `'unorm8x4'` (0 to 1, values outside clamped),
   * `'float16x2'` for `'f32'` or `'vec2f'`, `'float16x4'`. From 0.9.0.
   * @default 'float32'
   */
  readonly format?: VertexAttributeFormat;
}

/** The vertex buffer slot of a hook's stream: the second UV set's, which a hooked draw leaves unbound as its program reads none. */
export const HOOK_STREAM_SLOT = 1;

export interface HookDesc {
  /** Unique in the engine: materials name it (MaterialDesc.hook). */
  readonly name: string;
  /**
   * Expose the active eye, view direction, geometric normal and handed world tangent to surface and light.
   * Also allows `fn adjustUv(u: UvHookIn) -> vec2f` before sampling the primary maps. Default false.
   * @experimental
   */
  readonly surfaceFrame?: boolean;
  /** WGSL declaring vertex, surface, light or (with surfaceFrame) adjustUv, and their helpers. */
  readonly wgsl: string;
  /**
   * How far the vertex hook moves a vertex from where the mesh puts it, in the mesh's units at scale 1: the engine
   * pads culling bounds by it, so it must bound the move for every time, user, parameter, attribute and instance field
   * value the scene gives the hook (nothing checks that). Required with a vertex hook.
   */
  readonly maxDisplacement?: number;
  /**
   * Whether hooked meshes cast shadows, deformed as drawn. From 0.9.0 the default is true for a hook without
   * `fn vertex`, which moves nothing, so its meshes cast the shadows they would without it (a mask material keeps the
   * cut of its own base colour texture: what `surface` writes to `alpha` does not reach the shadow). With `fn vertex`
   * the default is false (RFC 19), and the development build warns once when a material uses such a hook.
   */
  readonly castShadows?: boolean;
  /**
   * Fraction of direct light blocked by a lit blend material, independent of its colour and alpha. A positive value
   * enables casting, including from a vertex hook. The fixed pattern in the shadow map gives one, two or three texels
   * out of four to the caster. These materials receive ordinary shadows at half resolution and ignore all such thin
   * casters, including their own folds. Overlapping sheets cast the stronger shadow. Zero leaves the usual rules.
   * From 0.9.0.
   */
  readonly shadowOpacity?: 0 | 0.25 | 0.5 | 0.75;
  /**
   * Add the scene's irradiance grid to diffuse lighting after this hook shades a lit opaque or masked surface.
   * Defaults to false so hooks that already supply indirect light keep their result. A baked lightmap takes precedence.
   */
  readonly receiveIrradianceGrid?: boolean;
  /**
   * Parameters each material that names the hook sets (MaterialDesc.hookParams, Material.params), by name and
   * type, at most 12 floats in all: the hook reads them as `v.params.<name>` and `s.params.<name>`. Declaration order
   * packs them, each within one vec4f.
   */
  readonly params?: Readonly<Record<string, HookParamType>>;
  /**
   * Values the scene sets for every hook at once (SceneOptions.hookShared.values, setHookShared), by name and type, at
   * most 16 vec4f a hook: the hook reads them as `s.globals.<name>` and `v.globals.<name>`. Hooks of one scene that
   * declare a name give it one type. They take no parameter floats, binding or texture unit. From 0.9.0.
   */
  readonly shared?: Readonly<Record<string, HookParamType>>;
  /**
   * The mesh vertex attributes the hook reads (MeshDesc.attributes), by name and type: `'f32'` for an attribute of
   * size 1 up to `'vec4f'` for size 4, at most 4. The hook reads them as `v.attributes.<name>` and
   * `s.attributes.<name>` (interpolated across the triangle). Every mesh drawn with a material naming the hook must
   * have them, with those sizes.
   */
  readonly attributes?: Readonly<Record<string, HookParamType | HookAttributeDesc>>;
  /**
   * The instance fields the hook reads (SceneOptions.instanceFields), by name and type: the first fields of the scene's
   * layout, in its order, so the hook finds them where every scene that registers it puts them. The hook reads them
   * as `v.instance.<name>` and `s.instance.<name>`.
   */
  readonly instance?: Readonly<Record<string, HookParamType>>;
  /**
   * Names of the textures the hook samples, at most 8: each a `texture_2d<f32>` of that name, which each material that
   * names the hook gives (MaterialDesc.hookTextures; white where it gives none), sampled with `hookSampler`, the
   * material's sampler: `textureSampleLevel` in a vertex hook, `textureSample` in a surface hook.
   */
  readonly textures?: readonly string[];
  /**
   * The textures of `textures` that are not 2D, by name: `'3d'` declares a `texture_3d<f32>` of that name, `'2d-array'`
   * a `texture_2d_array<f32>`. Each material that names the hook must give such a texture a typed one of the same shape
   * (texelTexture of zorzajs/texels); there is no white stand-in for it.
   */
  readonly textureTypes?: Readonly<Record<string, TexelDimension>>;
}

/** A registered hook. */
export interface HookDef {
  /** 1, 2, …: the id custom variants carry (0: no hook). */
  readonly id: number;
  readonly name: string;
  readonly wgsl: string;
  readonly vertex: boolean;
  readonly surface: boolean;
  readonly surfaceFrame?: boolean;
  readonly adjustUv?: boolean;
  /**
   * The engine's own mark, never a user's hook (view-unjitter.ts): the base colour sample taken back by the frame's
   * jitter, nothing else of the text changed. Not in byName, so no material can name it.
   */
  readonly unjitter?: boolean;
  /**
   * Set when it calls sceneDepthAt. Its variants take `group` as group 3, under the layout `forward.<name>`, and `check`
   * refuses a material that may not name it. The scene's main pass is split so that the depth can be read, and its
   * statics draw from the dynamic set.
   */
  readonly sceneDepth?: { readonly name: string; readonly group: readonly BindingDef[]; check(where: string, m: MaterialDesc): void };
  /**
   * The textures of `textures` that every material naming it takes from the scene (SceneOptions.hookShared), by name:
   * a scene's own copy of the record carries them, never the registry's.
   */
  readonly sharedTextures?: Readonly<Record<string, number>>;
  /** Its shared values (HookDesc.shared) as laid out in its block of the material table. Absent without any. */
  readonly shared?: readonly HookParam[];
  /** In a scene's own copy of the record: SceneOptions.hookShared.values of the names it declares. */
  readonly sharedStart?: Readonly<Record<string, number | ArrayLike<number>>>;
  /** It declares `fn light`: both light loops of its materials call it (hookForwardWgsl). */
  readonly light: boolean;
  /** Its surface function writes SurfaceHookIn.ambient or .reflection (hooks.ts surfaceOutputs). Absent otherwise. */
  readonly ambient?: boolean;
  readonly reflection?: boolean;
  /** Its surface function writes or reads SurfaceHookIn.screenReflection, which screen-space reflections read. */
  readonly screenReflection?: boolean;
  /** Its surface function writes or reads SurfaceHookIn.custom, which the light function then reads. */
  readonly custom?: boolean;
  readonly maxDisplacement: number;
  readonly castShadows: boolean;
  /** A positive HookDesc.shadowOpacity, absent for ordinary casters. */
  readonly shadowOpacity?: HookDesc['shadowOpacity'];
  /** It moves vertices and its description says nothing of shadows, which the development build warns about once. */
  readonly quiet?: boolean;
  /** Only a portable hook can opt into the stock diffuse receiver. */
  readonly receiveIrradianceGrid?: boolean;
  /** The declared parameters, packed (empty: the hook has none, and its materials no hook block). */
  readonly params: readonly HookParam[];
  /** The vertex attributes it reads, packed (empty: none, and no stream). */
  readonly attributes: readonly HookAttribute[];
  /** Bytes of a vertex in the hook's stream (0 without attributes). */
  readonly attributeStride: number;
  /** The instance fields it reads, packed as the scene's layout packs them (empty: none). */
  readonly instance: readonly HookParam[];
  /** The vec4f of an instance's block those fields span (0 without). */
  readonly instanceBlocks: number;
  /** The textures it samples, in binding order (empty: none). */
  readonly textures: readonly string[];
  /** The id of their shapes, at its bits of the group features (hooks.ts packTextureDims); absent when all are 2D. */
  readonly dims?: number;
  /** The checked module, for the WebGL 2 translation. */
  readonly module: HookModule;
}

/** The engine's hooks, for its life (custom pipelines are numbered by hook id). */
export interface HookRegistry {
  readonly byName: Map<string, HookDef>;
  /** By id; [0] is null. */
  readonly list: (HookDef | null)[];
}

/** At most this many hooks in an engine's life: the id fits the custom variant key. */
export const MAX_HOOKS = 255;

export function createHookRegistry(): HookRegistry {
  return { byName: new Map(), list: [null] };
}

/** The vertex buffer layout of a hook's stream (hook-streams.ts), at its attributes' locations. */
export function hookStreamLayout(def: Pick<HookDef, 'attributes' | 'attributeStride'>): GPUVertexBufferLayout {
  return {
    arrayStride: def.attributeStride, stepMode: 'vertex',
    attributes: def.attributes.map((a) => ({ shaderLocation: a.location, offset: a.offset * 4, format: a.format })),
  };
}

/** Whether a registered hook is a rung-2 definition (material-shaders.ts). */
export function isShaderDef(def: HookDef): def is ShaderDef {
  return (def as Partial<ShaderDef>).shader !== undefined;
}

/** Whether a material names a rung-2 definition (MaterialDesc.shader). */
export function namesShader(m: MaterialDesc | null | undefined): boolean {
  return m !== null && typeof m === 'object' && (m as { shader?: unknown }).shader !== undefined;
}

/** The group a screen hook's parameter block takes in its output pipeline (screen-hooks.ts). */
export const SCREEN_PARAMS_GROUP = 1;
/**
 * WebGL 2: the uniform buffer binding of a screen hook's parameter block (frame 0, post 1, line sets 2) and its block's
 * name in the GLSL (gl/screen-hooks.ts), which every output program link asks for.
 */
export const SCREEN_PARAMS_BINDING = 3;
export const SCREEN_PARAMS_BLOCK = 'ScreenParams';
/** Floats of a hooked line set's hook block: user (xyz, w unused), then the 12 parameter floats (line-hooks.ts). */
export const LINE_HOOK_FLOATS = 16;
/** Where a hook block's parameters start, in floats. */
export const LINE_HOOK_PARAMS_AT = 4;
/** The group 1 binding of the hook block in a hooked line pipeline (binding 0 is the set's block, LINE_SET_GROUP). */
export const LINE_HOOK_BINDING = 1;
