// Fixed layout shared by setup and shader generation. Setup runs before a scene requests its shader text.

/** The vertex input location of the secondary UV stream (after the layout tables' five; vertex.ts points it). */
export const SECONDARY_UV_LOCATION = 5;

/** Texture units of the forward programs: the vertex stage's tables, then the fragment stage's. */
export const UNIT_INSTANCES = 0;
export const UNIT_TRANSFORMS = 1;
export const UNIT_ORDER = 2;
export const UNIT_JOINTS = 3;
export const UNIT_MATERIALS = 4;
export const UNIT_BASE = 5;
export const UNIT_NORMAL = 6;
export const UNIT_ORM = 7;
export const UNIT_EMISSIVE = 8;
export const UNIT_LIGHTS = 9;
export const UNIT_ENVIRONMENT = 10;
export const UNIT_AMBIENT = 11;
export const UNIT_SHADOW = 12;
/** The baked lightmaps (one RGBA16F 2D array; an empty one in a scene without them). */
export const UNIT_LIGHTMAPS = 13;
/** The vertex stage's morph target tables (morph.glsl.ts), in a scene with morph targets. */
export const UNIT_MORPH_DELTAS = 14;
export const UNIT_MORPH_BLOCKS = 15;
/** KHR_materials_specular's weight (A) and colour (RGB) textures; one image that holds both is bound to both. */
export const UNIT_SPECULAR = 16;
export const UNIT_SPECULAR_COLOR = 17;
/** A custom environment's split-sum BRDF table (environment-bake.ts), sampled when frame.post.w says one is bound. */
export const UNIT_ENV_BRDF = 18;
/** Glass: its transmission (R) and thickness (G) maps, and the frame's opaqueColor, which its transmission refracts. */
export const UNIT_TRANSMISSION = 19;
export const UNIT_THICKNESS = 20;
export const UNIT_OPAQUE_COLOR = 21;
// Exact glass cannot name a hook, and its coat's maps go to the hook units, so these units can share their numbers.
export const UNIT_VOLUME_COLOR = 22;
export const UNIT_VOLUME_INTERVAL = 31;
/**
 * KHR_materials_clearcoat's strength (R), roughness (G) and normal (XY) maps. The first two take the glass maps' units,
 * which each material group binds again for itself; a coat over glass takes the hook textures' units instead, as glass
 * takes no hook (shaders/gl/coat-glass.glsl.ts).
 */
export const UNIT_CLEARCOAT = UNIT_TRANSMISSION;
export const UNIT_CLEARCOAT_ROUGHNESS = UNIT_THICKNESS;
export const UNIT_CLEARCOAT_NORMAL = 22;
/** Units the forward programs use. */
export const FORWARD_UNITS = 23;
/**
 * The most samplers one forward fragment stage declares: a lit glass program with every map, a custom environment,
 * lightmaps and shadows. WebGL 2 promises 16 (MAX_TEXTURE_IMAGE_UNITS); gl-glass.test.ts counts them.
 */
export const FRAGMENT_SAMPLERS = 16;
/**
 * What the start needs of a context, whatever its scenes hold (gl/low-limits.ts): the samplers of the plainest lit
 * forward program in each stage, which no program the start always links exceeds (the output pass declares five), and
 * the units up to the output pass's last texture. Whatever a scene samples beyond them is counted as it loads
 * (gl/unit-fit.ts); test/render/gl-unit-limits.test.ts counts all three in the programs.
 */
export const START_FRAGMENT_SAMPLERS = 6;
export const START_VERTEX_SAMPLERS = 4;
export const START_UNITS = FORWARD_UNITS + 4;
/** The morph target tables in the vertex stage (UNIT_MORPH_DELTAS, UNIT_MORPH_BLOCKS), beside START_VERTEX_SAMPLERS. */
export const MORPH_VERTEX_SAMPLERS = 2;

/**
 * A hook's textures (HookDesc.textures, at most 8): the output pass's units and the particle programs' after it, which
 * their owners bind again at every use, so a hooked draw may leave its textures there. No forward program declares them.
 */
export const UNIT_HOOK_TEXTURES = FORWARD_UNITS;
