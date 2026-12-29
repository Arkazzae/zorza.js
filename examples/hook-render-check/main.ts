// GPU check of portable hooks in the renderer (RFC 20 rung 1; src/render/hooks.ts): each case draws a scene whose
// material has a hook and a scene that gets the same result without one, and the two frames must agree to the bit,
// shadows included. Each frame comes from a fresh engine on its own canvas (the frame clock and the hook registry are
// an engine's), at tier medium (MSAA, shadow maps) and tier low (no MSAA). The cases:
//   identity    a vertex hook returning its input and a surface hook returning its input, against no hook;
//   offset      a vertex hook moving every vertex 0.5 up, against the meshes placed 0.5 higher;
//   animated    a vertex hook moving vertices by time × 0.5, against placements moved each frame: the shadow must
//               follow every frame (the views redraw without the static cache);
//   surface     a surface hook halving the base colour, against the material's factor halved;
//   uv range    a vertex hook moving vertices by their uv.x, which runs from 0 to 3, against the mesh built that way;
//   no shadow   a hook that casts no shadow, against the same meshes placed with castShadows: false;
//   masked      the offset hook on an alpha-masked flag (stripes of alpha 0 and 1): the hooked mask depth pipelines;
//   masked gradients  animated masked flags with explicit texture gradients in a surface helper, against implicit ones;
//   user        a vertex hook moving vertices by user.y, the static's from StaticInstanceDesc.user and the dynamic's set
//               each frame by Instance.user.set to time × 0.5, against placements (the shadow follows each setUser);
//   user colour a surface hook scaling the base colour by user.x = 0.5, against the factor halved;
//   params      a vertex hook moving vertices by params.lift × params.k, with two materials naming it: the static's
//               k set each frame by Material.params to time × 0.5, the dynamic's (material 2) 0.25, against
//               placements; the two materials differ only in their values, so the draw counts must agree too;
//   params masked  the same on the alpha-masked flag: the hooked mask depth pipelines read the values too;
//   params colour  a surface hook scaling the base colour by params.tint (0.5 on one material, (1, 0.5, 0.25) on
//               the other), against the factors scaled.
//   skinned     the dynamic flag skinned (one joint at identity), moved by a parameter set to 0.25 and by user.y
//               set each frame to time × 0.25, the static as in params: the skinned forward and depth entry points;
//   attributes  both flags with vertex attributes of their own (not the first mesh of their layout), a vertex hook
//               moving odd columns up by the bend attribute, against a hook taking the weight from the uv;
//   attribute colour  a surface hook scaling the base colour by the overlay attribute, against it as vertex colours;
//   all inputs  vertex and surface hook reading attributes, parameters and user values on the masked flag, against a
//               twin taking them from the uv, vertex colours and the factor;
//   skinned attributes  the attributes case with the dynamic flag skinned, not first in the skinned layout;
//   texture lift  a vertex hook sampling a texture of the material's (textureSampleLevel) for its lift;
//   texture colour  a surface hook sampling one for the colour, against it as the base colour texture;
//   texture cap  five hook textures on a specular material, the fragment stage's 16 with the engine's 11;
//   unlit surface  a surface hook on an unlit material, against its factor halved;
//   second set  a mesh whose one half is hooked and whose other half reads a second UV set, against two meshes.
// And a hooked static an edit adds to an editable scene (renderEdited), against it placed at build. And the instance fields scene (renderFields): fields wider than three floats set at placement, by setField, through
// the bulk view and back to their defaults on a reused slot, across the set's growth, against placements and tints.
// And two dynamic flags on the two materials of the `params` hook must be as many draws as two of one plain material.
// Every frame with a hook also checks that nothing compiled late (stats.lateCompiles).
// Statics are not merged in either scene, so the unhooked one draws the same way. Run with
//   node tools/build.ts && node tools/shot.ts --page examples/hook-render-check/index.html --frames 3

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import type { Instance } from '../../src/scene/instance.ts';
import { createEngine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { lookAt } from '../../src/scene-contract/camera.ts';
import { check, diffImages, finishChecks, readCanvas } from '../lifecycle/harness.ts';

const W = 320, H = 240, FIXED_DT = 0.25, FRAMES = 4;
// ?backend=webgl2 runs every case on WebGL 2; any it cannot draw yet (gl/hooks.ts glHookProblem) is skipped, listed in
// the harness's `skipped`.
const BACKEND = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const GL = BACKEND === 'webgl2';
const skipped: string[] = [], ran: string[] = [];
/** A refusal of what WebGL 2 does not draw yet (a hook's vertex function, parameters, …): the case is skipped there. */
const notYet = (e: unknown): boolean => GL && e instanceof Error && e.message.includes('which the WebGL 2 renderer does not draw yet');

function grid(name: string, n: number, size: number, skinned = false, material = 1): ReturnType<typeof buildMesh> {
  const positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) { positions.push((i / n - 0.5) * size, (j / n) * size, 0); uvs.push(i / n, j / n); }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  // Skinned: every vertex wholly on joint 0, which the instance's joint offset points at an identity matrix.
  const count = positions.length / 3;
  const skin = skinned ? { joints: new Array<number>(count * 4).fill(0), weights: Array.from({ length: count * 4 }, (_, k) => (k % 4 === 0 ? 1 : 0)) } : {};
  // Material 1, the flag's (a mesh's submeshes draw with material 0 unless they name one).
  return buildMesh({ name, positions, uvs, indices, material, ...skin });
}

const ground = buildMesh({ name: 'ground', positions: [-6, 0, -6, 6, 0, -6, 6, 0, 6, -6, 0, 6], indices: [0, 2, 1, 0, 3, 2] });
const flag = grid('flag', 8, 1.5);
/** The flag with the skinned layout: mesh 2 of a scene that has it, drawn by the skinned entry points. */
const skinnedFlag = grid('skinned flag', 8, 1.5, true);

/**
 * The flag with vertex attributes of its own, in the order extra (vec2, read by no hook), bend (f32) and overlay (vec3):
 * bend is 1 on odd columns and 0 on even ones, overlay (1, 0, 1) on odd columns and (0, 1, 1) on even ones, so
 * adjacent vertices differ. `colors` gives the overlay as vertex colours instead (the attribute colour case's twin):
 * 0 and 1, which unorm8 vertex colours hold exactly as float32 attributes do.
 */
function attributedFlag(colors: boolean, skinned = false): ReturnType<typeof buildMesh> {
  const n = 8, size = 1.5, positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  const bend: number[] = [], overlay: number[] = [], extra: number[] = [], rgba: number[] = [];
  for (let j = 0; j <= n; j++) {
    for (let i = 0; i <= n; i++) {
      positions.push((i / n - 0.5) * size, (j / n) * size, 0); uvs.push(i / n, j / n);
      const odd = i & 1, o = odd ? [1, 0, 1] : [0, 1, 1];
      bend.push(odd); overlay.push(...o); extra.push(i, j); rgba.push(...o, 1);
    }
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  const count = positions.length / 3;
  const skin = skinned ? { joints: new Array<number>(count * 4).fill(0), weights: Array.from({ length: count * 4 }, (_, k) => (k % 4 === 0 ? 1 : 0)) } : {};
  return buildMesh({
    name: `${colors ? 'coloured' : 'attributed'}${skinned ? ' skinned' : ''} flag`, positions, uvs, indices, material: 1, ...skin,
    ...(colors ? { colors: rgba } : {
      attributes: [{ name: 'extra', size: 2, values: extra }, { name: 'bend', size: 1, values: bend }, { name: 'overlay', size: 3, values: overlay }],
    }),
  });
}
const attributed = attributedFlag(false), coloured = attributedFlag(true);
/**
 * The attributed flag skinned: mesh 3, after a small skinned mesh of the ground's material (which no hook draws), so its
 * vertices do not start its layout's buffer.
 */
const attributedSkinned = attributedFlag(false, true);
const skinnedFiller = grid('skinned filler', 1, 0.1, true, 0);

/** A flag whose uv runs from 0 to 3; `lifted` moves each vertex up by a quarter of its u, as the 'uv range' hook does. */
function tiledFlag(name: string, lifted: boolean): ReturnType<typeof buildMesh> {
  const n = 8, size = 1.5, positions: number[] = [], uvs: number[] = [], indices: number[] = [];
  for (let j = 0; j <= n; j++) for (let i = 0; i <= n; i++) {
    const u = (3 * i) / n;
    positions.push((i / n - 0.5) * size, (j / n) * size + (lifted ? u * 0.25 : 0), 0);
    uvs.push(u, (3 * j) / n);
  }
  for (let j = 0; j < n; j++) for (let i = 0; i < n; i++) { const a = j * (n + 1) + i; indices.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1); }
  return buildMesh({ name, positions, uvs, indices, material: 1 });
}

interface Placement { readonly y: number; readonly castShadows?: boolean; readonly user?: readonly number[] }

/** The scene: the ground, the flag as a static at x −1 and as a dynamic instance at x 1, a sun casting shadows. */
/** 8 × 8 RGBA, alternate columns opaque and clear: what a masked flag cuts out of itself and of its shadow. */
const STRIPES = { width: 8, height: 8, data: Uint8Array.from({ length: 8 * 8 * 4 }, (_, i) => ((i >> 2) % 8 < 4 ? (i % 4 === 3 ? 255 : 220) : (i % 4 === 3 ? 0 : 220))) };

/**
 * 9 × 1 linear: R is 1 on the texels the flag's odd vertex columns sample and 0 on the others. Column i's u = i / 8
 * lands in texel ⌊1.125 i⌋ (8 for the last, clamped), never on a texel's edge, so nearest sampling picks one texel.
 */
const LIFT = { width: 9, height: 1, data: Uint8Array.from({ length: 9 * 4 }, (_, k) => (k % 4 === 0 ? (k >> 2 < 8 && (k >> 2) & 1 ? 255 : 0) : k % 4 === 3 ? 255 : 0)) };
/** 4 × 4 sRGB colours, opaque. */
const TINT = { width: 4, height: 4, data: Uint8Array.from({ length: 16 * 4 }, (_, k) => (k % 4 === 3 ? 255 : (k * 53 + 40) % 256)) };
const NEAREST_CLAMP = { magFilter: 'nearest', minFilter: 'nearest', addressModeU: 'clamp-to-edge', addressModeV: 'clamp-to-edge' };

function content(
  flagMaterial: Record<string, unknown>, at: Placement, secondMaterial?: Record<string, unknown>, skinned = false, flagMesh = flag,
  lastSkinned?: ReturnType<typeof buildMesh>,
): SceneContent {
  const flagBase = { name: 'flag', doubleSided: true, color: [0.8, 0.3, 0.2] };
  return {
    textures: [
      { name: 'stripes', usage: 'color', image: STRIPES, mipmaps: false },
      { name: 'lift', usage: 'orm', image: LIFT, mipmaps: false }, { name: 'tint', usage: 'color', image: TINT, mipmaps: false },
    ],
    meshes: skinned ? (lastSkinned ? [ground, flagMesh, skinnedFiller, lastSkinned] : [ground, flagMesh, skinnedFlag]) : [ground, flagMesh],
    materials: [
      { name: 'ground', color: [0.6, 0.6, 0.6], roughness: 0.8 }, { ...flagBase, ...flagMaterial },
      ...(secondMaterial ? [{ ...flagBase, name: 'flag2', ...secondMaterial }] : []),
    ],
    statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1, at.y, 0], ...(at.castShadows === false ? { castShadows: false } : {}), ...(at.user ? { user: at.user } : {}) }],
    lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
  } as unknown as SceneContent;
}

/**
 * One frame of a scene: a fresh engine at `tier`, FRAMES frames of FIXED_DT, the dynamic flag at y `dynamicY(frame)`
 * before each, and the canvas read right after the last.
 */
/** Pipelines the last render compiled inside a frame, and the draw calls (all, and the dynamic list's) of its last frame. */
let late = 0, draws = 0, dynamicDraws = 0;

/** What a render does besides placing the dynamic flag: its material (an index), and a call before each frame. */
interface Extra {
  readonly material?: number;
  readonly frame?: (scene: Scene, time: number) => void;
  /** A second dynamic flag, at x 2, with this material. */
  readonly also?: number;
  /** The dynamic flag is the skinned one (mesh 2, or `mesh`), its joint at identity. */
  readonly skinned?: boolean;
  readonly mesh?: number;
}

async function render(
  tier: 'low' | 'medium', c: SceneContent, options: SceneOptions, dynamicY: (time: number) => number, at: Placement,
  dynamicUser?: (time: number) => readonly number[], extra: Extra = {},
): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    const scene = await engine.createScene(c, { mergeStatics: false, ...options });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    const h = scene.add(extra.mesh ?? (extra.skinned ? 2 : 1), {
      ...(at.castShadows === false ? { castShadows: false } : {}), ...(extra.material !== undefined ? { materials: [extra.material] } : {}),
      ...(extra.skinned ? { jointOffset: scene.allocateJoints(1) } : {}),
    });
    if (extra.also !== undefined) scene.add(1, { position: [2, 0, 0], materials: [extra.also] });
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      // The time the frame draws with: the clock steps before drawing (src/core/clock.ts tick).
      h.position.set(1, dynamicY((f + 1) * FIXED_DT), 0);
      if (dynamicUser !== undefined) { const u = dynamicUser((f + 1) * FIXED_DT); h.user.set(u[0], u[1], u[2]); }
      extra.frame?.(scene, (f + 1) * FIXED_DT);
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    draws = engine.stats.drawCalls;
    dynamicDraws = engine.stats.dynamicDraws;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

const vertex = (body: string): string => `fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(${body}, v.normal, v.tangent); }`;

/** An alpha-masked flag: the stripes' alpha, cut at 0.5, sampled nearest so both scenes cut the same texels. */
const MASKED = { alphaMode: 'mask', alphaCutoff: 0.5, colorTexture: 0, sampler: { magFilter: 'nearest', minFilter: 'nearest' } };

interface Case {
  readonly name: string;
  /** The flag material's own fields, in both scenes (default none). */
  readonly flag?: Record<string, unknown>;
  readonly hook: HookDesc;
  /** The flag material of the scene without the hook. */
  readonly plain: Record<string, unknown>;
  /** Where the scene without the hook puts the flag, at a frame's time. */
  readonly y: (time: number) => number;
  /** The hooked scene's user values: the static's, and the dynamic instance's at a frame's time. */
  readonly user?: readonly number[];
  readonly dynamicUser?: (time: number) => readonly number[];
  readonly castShadows?: boolean;
  /** The hooked flag material's own fields besides the hook (its hookParams). */
  readonly hooked?: Record<string, unknown>;
  /** A second flag material, the dynamic instance's: its fields in the hooked scene and in the one without the hook. */
  readonly second?: { readonly hooked: Record<string, unknown>; readonly plain: Record<string, unknown> };
  /** Where the scene without the hook puts the dynamic flag, when not at `y`. */
  readonly dynamicY?: (time: number) => number;
  /** The hooked scene's call before each frame. */
  readonly frame?: (scene: Scene, time: number) => void;
  /** The dynamic flag is the skinned one, in both scenes. */
  readonly skinned?: boolean;
  /** Pixels that may differ by one step of 255, for values the twin takes to the shader another way (default none). */
  readonly rounding?: number;
  /** Pixels that may differ by any amount along the edges: two meshes of different boxes quantise a vertex differently. */
  readonly edges?: number;
  /** The flag mesh (static and dynamic) of the hooked scene and of the other, when not the plain flag. */
  readonly mesh?: ReturnType<typeof buildMesh>;
  readonly plainMesh?: ReturnType<typeof buildMesh>;
  /** A hook the other scene's flag material names (a twin that gets the same result another way). */
  readonly plainHook?: HookDesc;
  /** The other scene gives its flags the same user values. */
  readonly plainUser?: boolean;
  /** The dynamic flag is this skinned mesh (mesh 3, after skinnedFlag) in the hooked scene, and `plainSkinnedMesh` in the other. */
  readonly skinnedMesh?: ReturnType<typeof buildMesh>;
  readonly plainSkinnedMesh?: ReturnType<typeof buildMesh>;
}

const LIFT_PARAMS = { lift: 'vec3f', k: 'f32' } as const;
const lift = (name: string): HookDesc => ({
  name, wgsl: vertex('v.position + v.params.lift * v.params.k'), maxDisplacement: 1, castShadows: true, params: LIFT_PARAMS,
});
const animateK = (scene: Scene, t: number): void => { scene.materials[1].params.k = t * 0.5; };

const TINT_HOOK: HookDesc = {
  name: 'texTint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(tint, hookSampler, s.uv).rgb; return o; }',
  castShadows: true, textures: ['tint'],
};

const GRADIENT_HOOK: HookDesc = {
  name: 'maskedGradients', maxDisplacement: 1, castShadows: true, textures: ['tint'],
  wgsl: `${vertex('v.position + vec3f(0.0, v.time * 0.5, 0.0)')}
fn flagTint(uv: vec2f) -> vec3f {
  return textureSampleGrad(tint, hookSampler, uv, dpdx(uv), dpdy(uv)).rgb;
}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * flagTint(s.uv); return o; }`,
};

const CASES: Case[] = [
  {
    name: 'identity', plain: {}, y: () => 0,
    hook: { name: 'identity', wgsl: `${vertex('v.position')}\nfn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }`, maxDisplacement: 0, castShadows: true },
  },
  { name: 'offset', plain: {}, y: () => 0.5, hook: { name: 'offset', wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)'), maxDisplacement: 0.5, castShadows: true } },
  { name: 'animated', plain: {}, y: (t) => t * 0.5, hook: { name: 'animated', wgsl: vertex('v.position + vec3f(0.0, v.time * 0.5, 0.0)'), maxDisplacement: 1, castShadows: true } },
  {
    name: 'surface', plain: { color: [0.4, 0.15, 0.1] }, y: () => 0,
    hook: { name: 'surface', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }', castShadows: true },
  },
  { name: 'no shadow', plain: {}, y: () => 0, castShadows: false, hook: { name: 'quiet', wgsl: vertex('v.position'), maxDisplacement: 0 } },
  {
    // A vertex hook's uv is the mesh's own, as a surface hook's is, not the stored 0 to 1: the lift reaches 0.75.
    name: 'uv range', mesh: tiledFlag('tiled flag', false), plainMesh: tiledFlag('lifted flag', true), plain: {}, y: () => 0, edges: 16,
    hook: { name: 'byUv', wgsl: vertex('v.position + vec3f(0.0, v.uv.x * 0.25, 0.0)'), maxDisplacement: 0.75, castShadows: true },
  },
  {
    name: 'user', plain: {}, y: (t) => t * 0.5, user: [0, FRAMES * FIXED_DT * 0.5, 0], dynamicUser: (t) => [0, t * 0.5, 0],
    hook: { name: 'user', wgsl: vertex('v.position + vec3f(0.0, v.user.y, 0.0)'), maxDisplacement: 1, castShadows: true },
  },
  {
    name: 'user colour', plain: { color: [0.4, 0.15, 0.1] }, y: () => 0, user: [0.5, 0, 0], dynamicUser: () => [0.5, 0, 0],
    hook: { name: 'tinted', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.user.x; return o; }', castShadows: true },
  },
  {
    name: 'masked', plain: MASKED, flag: MASKED, y: () => 0.5,
    hook: { name: 'masked', wgsl: vertex('v.position + vec3f(0.0, 0.5, 0.0)'), maxDisplacement: 0.5, castShadows: true },
  },
  {
    // The helper reached only from surface must stay out of the forward and shadow vertex shaders.
    // Nearest sampling without mipmaps gives the same tint with explicit gradients as with implicit ones.
    name: 'masked gradients', flag: MASKED, skinned: true, y: (t) => t * 0.5,
    hook: GRADIENT_HOOK, hooked: { hookTextures: { tint: 2 } },
    plainHook: TINT_HOOK, plain: { ...MASKED, hook: TINT_HOOK.name, hookTextures: { tint: 2 } },
  },
  {
    name: 'params', plain: {}, y: (t) => t * 0.5, dynamicY: () => 0.25, frame: animateK, hook: lift('lift'),
    hooked: { hookParams: { lift: [0, 1, 0], k: 0 } }, second: { hooked: { hookParams: { lift: [0, 1, 0], k: 0.25 } }, plain: {} },
  },
  {
    name: 'params masked', plain: MASKED, flag: MASKED, y: (t) => t * 0.5, dynamicY: () => 0.25, frame: animateK, hook: lift('liftMasked'),
    hooked: { hookParams: { lift: [0, 1, 0], k: 0 } }, second: { hooked: { hookParams: { lift: [0, 1, 0], k: 0.25 } }, plain: {} },
  },
  {
    name: 'params colour', plain: { color: [0.4, 0.15, 0.1] }, y: () => 0,
    hook: { name: 'paramTint', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.params.tint; return o; }', castShadows: true, params: { tint: 'vec3f' } },
    hooked: { hookParams: { tint: [0.5, 0.5, 0.5] } },
    second: { hooked: { hookParams: { tint: [1, 0.5, 0.25] } }, plain: { color: [0.8, 0.15, 0.05] } },
  },
  {
    // The dynamic flag skinned: vs_skinned and vs_depth_skinned with the hook, its parameters and the user values.
    name: 'skinned', skinned: true, plain: {}, y: (t) => t * 0.5, dynamicY: (t) => 0.25 + t * 0.25, frame: animateK,
    dynamicUser: (t) => [0, t * 0.25, 0],
    hook: {
      name: 'liftUser', wgsl: vertex('v.position + v.params.lift * v.params.k + vec3f(0.0, v.user.y, 0.0)'), maxDisplacement: 1.5,
      castShadows: true, params: LIFT_PARAMS,
    },
    hooked: { hookParams: { lift: [0, 1, 0], k: 0 } }, second: { hooked: { hookParams: { lift: [0, 1, 0], k: 0.25 } }, plain: {} },
  },
  {
    // A vertex hook moving odd columns up by the mesh's bend attribute, against a twin hook that takes the same weight
    // from the column's uv on the same mesh: the stream at the mesh's base vertex, forward and in the shadow.
    name: 'attributes', mesh: attributed, plainMesh: attributed, plain: { hook: 'bendFromUv' }, y: () => 0,
    hook: {
      name: 'bend', wgsl: vertex('v.position + vec3f(0.0, v.attributes.bend * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true,
      attributes: { overlay: 'vec3f', bend: 'f32' },
    },
    plainHook: {
      name: 'bendFromUv', wgsl: vertex('v.position + vec3f(0.0, f32(u32(round(v.uv.x * 8.0)) & 1u) * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true,
    },
  },
  {
    // Every input at once on the masked flag: the bend attribute times the k parameter plus user.y moves odd columns, and
    // the overlay attribute times the tint parameter scales the colour; against a twin taking the weight from the uv and
    // the overlay from vertex colours, with the same user values and the factor halved. Forward, mask and shadow.
    name: 'all inputs', mesh: attributed, plainMesh: coloured, flag: MASKED, y: () => 0, plainUser: true,
    user: [0, FRAMES * FIXED_DT * 0.25, 0], dynamicUser: (t) => [0, t * 0.25, 0],
    hook: {
      name: 'allInputs', maxDisplacement: 1.5, castShadows: true, params: { k: 'f32', tint: 'vec3f' }, attributes: { overlay: 'vec3f', bend: 'f32' },
      wgsl: `${vertex('v.position + vec3f(0.0, v.attributes.bend * v.params.k + v.user.y, 0.0)')}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.overlay * s.params.tint; return o; }`,
    },
    hooked: { hookParams: { k: 0.25, tint: [0.5, 0.5, 0.5] } },
    plain: { ...MASKED, hook: 'allTwin', color: [0.4, 0.15, 0.1] },
    plainHook: {
      name: 'allTwin', maxDisplacement: 1.5, castShadows: true,
      wgsl: vertex('v.position + vec3f(0.0, f32(u32(round(v.uv.x * 8.0)) & 1u) * 0.25 + v.user.y, 0.0)'),
    },
  },
  {
    // The attributes case on a skinned flag that is not its layout's first mesh: the skinned stream at its base vertex.
    name: 'skinned attributes', skinned: true, skinnedMesh: attributedSkinned, plainSkinnedMesh: attributedSkinned,
    mesh: attributed, plainMesh: attributed, plain: { hook: 'bendFromUv' }, y: () => 0,
    hook: {
      name: 'bend', wgsl: vertex('v.position + vec3f(0.0, v.attributes.bend * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true,
      attributes: { overlay: 'vec3f', bend: 'f32' },
    },
    plainHook: {
      name: 'bendFromUv', wgsl: vertex('v.position + vec3f(0.0, f32(u32(round(v.uv.x * 8.0)) & 1u) * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true,
    },
  },
  {
    // A vertex hook moving odd columns up by a texture it samples (textureSampleLevel with the material's sampler),
    // against the hook taking the weight from the uv.
    name: 'texture lift', plain: { hook: 'bendFromUv', sampler: NEAREST_CLAMP }, y: () => 0,
    hook: {
      name: 'texLift', wgsl: vertex('v.position + vec3f(0.0, textureSampleLevel(lift, hookSampler, v.uv, 0.0).r * 0.25, 0.0)'),
      maxDisplacement: 0.25, castShadows: true, textures: ['lift'],
    },
    hooked: { hookTextures: { lift: 1 }, sampler: NEAREST_CLAMP },
    plainHook: {
      name: 'bendFromUv', wgsl: vertex('v.position + vec3f(0.0, f32(u32(round(v.uv.x * 8.0)) & 1u) * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true,
    },
  },
  {
    // A surface hook scaling the base colour by a texture it samples, against that texture as the base colour texture;
    // it casts, so its depth pipelines take its group 1 layout too.
    name: 'texture colour', plain: { colorTexture: 2 }, y: () => 0,
    hook: TINT_HOOK,
    hooked: { hookTextures: { tint: 2 } },
  },
  {
    // A surface hook on an unlit material (KHR_materials_unlit): the colour it draws, against the factor halved.
    name: 'unlit surface', flag: { unlit: true }, plain: { unlit: true, color: [0.4, 0.15, 0.1] }, y: () => 0,
    hook: { name: 'unlitHalf', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * 0.5; return o; }', castShadows: true },
  },
  {
    // Five hook textures on a specular material: 11 of the engine's and 5 of the hook's, the 16 a fragment stage may
    // sample by default. The hook's result is its input (a factor of 1 for any finite sum).
    name: 'texture cap', plain: { specular: { strengthTexture: 2 } }, y: () => 0,
    hook: {
      name: 'texCap', castShadows: true, textures: ['capA', 'capB', 'capC', 'capD', 'capE'],
      wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let sum = textureSample(capA, hookSampler, s.uv).r + textureSample(capB, hookSampler, s.uv).g + textureSample(capC, hookSampler, s.uv).b
    + textureSample(capD, hookSampler, s.uv).a + textureSample(capE, hookSampler, s.uv).r;
  var o = s;
  o.base = s.base * select(1.0, 2.0, sum > 1e30);
  return o;
}`,
    },
    hooked: { specular: { strengthTexture: 2 }, hookTextures: { capA: 0, capB: 1, capC: 2, capD: 0, capE: 1 } },
  },
  {
    // A surface hook scaling the base colour by the overlay attribute, interpolated, against the overlay as vertex colours.
    // Vertex colours are interpolated from unorm8, the attribute from float32: an RTX 4070 SUPER rounds three pixels apart.
    name: 'attribute colour', mesh: attributed, plainMesh: coloured, plain: {}, y: () => 0, rounding: 8,
    hook: {
      name: 'overlay', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.attributes.overlay; return o; }',
      castShadows: true, attributes: { bend: 'f32', overlay: 'vec3f' },
    },
  },
];

// ---- Instance fields (SceneOptions.instanceFields, HookDesc.instance)

/** Four fields over three vec4f; the hook reads the first three (two vec4f), so its block is not the whole slot's. */
const FIELDS = { dir: 'vec3f', amount: 'f32', shade: { type: 'vec4f', default: [1, 1, 1, 1] }, spare: 'f32' } as const;
const FIELD_HOOK: HookDesc = {
  name: 'fields', maxDisplacement: 2.5, castShadows: true, instance: { dir: 'vec3f', amount: 'f32', shade: 'vec4f' },
  wgsl: `${vertex('v.position + v.instance.dir * v.instance.amount')}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * s.instance.shade.rgb; return o; }`,
};
const UP = [0, 1, 0];

/**
 * The fields scene, with the hook reading them (`hooked`) or with placements and tints that give the same frame: the
 * static flag at x −1 (amount 0.5, shade 0.5); dynamic flag A at x 1, whose amount setField sets each frame to
 * time × 0.5; B at x 2.5, whose amount (0.25) and shade (1, 0.5, 0.25) are written through the bulk view before the
 * set grows (dynamicCapacity 2: C's spawn grows it); C, amount 2, spawned in the first frame and despawned in the
 * second; D at x −2.5, spawned in the third on the slot C left, with dir alone, so its amount and shade are the
 * defaults again. Returns the last frame, D's and C's slots, and the dynamic draws.
 */
type Engine = Awaited<ReturnType<typeof createEngine>>;

/** A canvas and an engine on it, at `tier`. */
async function engineOn(tier: 'low' | 'medium'): Promise<{ engine: Engine; canvas: HTMLCanvasElement }> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  return { engine: await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]), canvas };
}

/** The three fields FIELD_HOOK reads, alone: a stride of two vec4f where FIELDS has three. */
const NARROW_FIELDS = { dir: 'vec3f', amount: 'f32', shade: { type: 'vec4f', default: [1, 1, 1, 1] } } as const;

async function renderFields(
  tier: 'low' | 'medium', hooked: boolean, shared?: { engine: Engine; canvas: HTMLCanvasElement }, fields: object = FIELDS,
): Promise<{ pixels: Uint8ClampedArray; reused: boolean; grew: boolean; dynamicDraws: number; late: number }> {
  const { engine, canvas } = shared ?? await engineOn(tier);
  try {
    const flagMaterial = hooked ? { name: 'flag', doubleSided: true, color: [0.8, 0.3, 0.2], hook: 'fields' } : { name: 'flag', doubleSided: true, color: [0.8, 0.3, 0.2] };
    const content = {
      meshes: [ground, flag],
      materials: [{ name: 'ground', color: [0.6, 0.6, 0.6], roughness: 0.8 }, flagMaterial],
      statics: [
        { mesh: 0, position: [0, 0, 0] },
        hooked ? { mesh: 1, position: [-1, 0, 0], fields: { dir: UP, amount: 0.5, shade: [0.5, 0.5, 0.5, 1] } } : { mesh: 1, position: [-1, 0.5, 0], tint: [0.5, 0.5, 0.5, 1] },
      ],
      lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { mergeStatics: false, dynamicCapacity: 2, ...(hooked ? { hooks: [FIELD_HOOK], instanceFields: fields } : {}) } as SceneOptions);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    // B before A: the slots written later (A every frame, D) are uploaded in runs that must not cover B's.
    const b = scene.add(1, hooked ? { position: [2.5, 0, 0], params: { dir: UP } } : { position: [2.5, 0.25, 0], tint: [1, 0.5, 0.25, 1] });
    const a = scene.add(1, hooked ? { position: [1, 0, 0], params: { dir: UP } } : { position: [1, 0, 0] });
    if (hooked) {
      const o = b.slot * scene.fieldStride;
      scene.fields[o + scene.fieldOffset('amount')] = 0.25;
      scene.fields.set([1, 0.5, 0.25, 1], o + scene.fieldOffset('shade'));
      scene.markFields(b.slot, 1);
    }
    const before = scene.transforms;
    const c = scene.add(1, hooked ? { position: [0, 0, 0], params: { dir: UP, amount: 2 } } : { position: [0, 2, 0] });
    const grew = scene.transforms !== before;
    const cSlot = c.slot;
    let d: Instance | null = null, pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      const t = (f + 1) * FIXED_DT;
      if (hooked) a.params.amount = t * 0.5; else a.position.set(1, t * 0.5, 0);
      if (f === 1) c.remove();
      if (f === 2) d = scene.add(1, hooked ? { position: [-2.5, 0, 0], params: { dir: UP } } : { position: [-2.5, 0, 0] });
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    const out = { pixels: pixels!, reused: d?.slot === cSlot, grew, dynamicDraws: engine.stats.dynamicDraws, late: engine.stats.lateCompiles };
    scene.destroy();
    return out;
  } finally {
    if (shared === undefined) { engine.destroy(); canvas.remove(); }
  }
}

/**
 * A surface hook at the varying cap: three attributes and three field vec4f (locations 9–14), whose result is its input
 * (the factor is 1 for any finite input, which no compiler can fold away), on the attributed flags with fields, against
 * the same flags without the hook.
 */
const CAP_HOOK: HookDesc = {
  name: 'cap', castShadows: true, attributes: { extra: 'vec2f', bend: 'f32', overlay: 'vec3f' }, instance: { dir: 'vec3f', amount: 'f32', shade: 'vec4f', spare: 'f32' },
  wgsl: `fn surface(s: SurfaceHookIn) -> SurfaceHookIn {
  let sum = s.attributes.extra.x + s.attributes.bend + s.attributes.overlay.y + s.instance.dir.y + s.instance.amount + s.instance.shade.x + s.instance.spare;
  var o = s;
  o.base = s.base * select(1.0, 2.0, sum > 1e30);
  return o;
}`,
};

async function renderCap(tier: 'low' | 'medium', hooked: boolean): Promise<Uint8ClampedArray> {
  const { engine, canvas } = await engineOn(tier);
  try {
    const flagMaterial = { name: 'flag', doubleSided: true, color: [0.8, 0.3, 0.2], ...(hooked ? { hook: 'cap' } : {}) };
    const content = {
      meshes: [ground, attributed],
      materials: [{ name: 'ground', color: [0.6, 0.6, 0.6], roughness: 0.8 }, flagMaterial],
      statics: [{ mesh: 0, position: [0, 0, 0] }, { mesh: 1, position: [-1, 0, 0], ...(hooked ? { fields: { spare: 3, amount: 0.5 } } : {}) }],
      lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { mergeStatics: false, ...(hooked ? { hooks: [CAP_HOOK], instanceFields: FIELDS } : {}) } as SceneOptions);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    scene.add(1, hooked ? { position: [1, 0, 0], params: { dir: UP, amount: 0.25 } } : { position: [1, 0, 0] });
    for (let f = 0; f < FRAMES; f++) engine.frame(scene, camera, f * 1000 * FIXED_DT);
    const pixels = readCanvas(canvas);
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

// ---- A hooked static added by a scene edit (RFC 22), against the same static placed at build

const EDIT_HOOK: HookDesc = {
  name: 'edited', maxDisplacement: 1, castShadows: true, params: { k: 'f32' }, attributes: { bend: 'f32' }, instance: { amount: 'f32' }, textures: ['tint'],
  wgsl: `${vertex('v.position + vec3f(0.0, v.attributes.bend * v.params.k + v.instance.amount * v.uv.y * 0.5, 0.0)')}
fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(tint, hookSampler, s.uv).rgb; return o; }`,
};

/**
 * An editable scene (its material set has room, so the hook block's stride is past the count) whose hooked flag
 * reads a parameter, a mesh attribute, an instance field and a texture: placed at build (`how` 'build'), added by an
 * edit committed before the frames ('edit'), or not there ('none').
 */
async function renderEdited(tier: 'low' | 'medium', how: 'build' | 'edit' | 'none'): Promise<Uint8ClampedArray> {
  const { engine, canvas } = await engineOn(tier);
  try {
    const flagStatic = { mesh: 1, position: [-1, 0, 0], fields: { amount: 0.5 } };
    const content = {
      textures: [
        { name: 'stripes', usage: 'color', image: STRIPES, mipmaps: false },
        { name: 'lift', usage: 'orm', image: LIFT, mipmaps: false }, { name: 'tint', usage: 'color', image: TINT, mipmaps: false },
      ],
      meshes: [ground, attributed],
      materials: [
        { name: 'ground', color: [0.6, 0.6, 0.6], roughness: 0.8 },
        { name: 'flag', doubleSided: true, color: [0.8, 0.3, 0.2], hook: 'edited', hookParams: { k: 0.25 }, hookTextures: { tint: 2 } },
      ],
      statics: [{ mesh: 0, position: [0, 0, 0] }, ...(how === 'build' ? [flagStatic] : [])],
      lights: [{ kind: 'directional', direction: [-0.5, -1, -0.4], color: [1, 0.95, 0.9], intensity: 3, castShadows: true }],
    } as unknown as SceneContent;
    const scene = await engine.createScene(content, { hooks: [EDIT_HOOK], instanceFields: { amount: 'f32' }, editable: true, mergeStatics: false } as SceneOptions);
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    let f = 0;
    if (how === 'edit') {
      const edit = scene.edit();
      edit.addStatics([{ ...flagStatic, group: 1 } as never]);
      const done = edit.commit();
      let published = false;
      void done.then(() => { published = true; });
      for (let k = 0; k < 120 && !published; k++) { engine.frame(scene, camera, f++ * 1000 * FIXED_DT); await new Promise((r) => setTimeout(r, 0)); }
      await done;
    }
    for (let k = 0; k < FRAMES; k++) engine.frame(scene, camera, f++ * 1000 * FIXED_DT);
    const pixels = readCanvas(canvas);
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/** Enable TAA before loading the scene so its static and skinned mover programs must link during scene creation. */
async function checkGradientMovers(): Promise<void> {
  const { engine, canvas } = await engineOn('medium');
  try {
    if (!engine.caps.taa) { skipped.push('masked gradients: no TAA'); return; }
    engine.post.taa = true;
    const material = { ...MASKED, hook: GRADIENT_HOOK.name, hookTextures: { tint: 2 } };
    const scene = await engine.createScene(content(material, { y: 0 }, undefined, true), { mergeStatics: false, hooks: [GRADIENT_HOOK] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    scene.add(2, { position: [1, 0, 0], jointOffset: scene.allocateJoints(1) });
    for (let f = 0; f < FRAMES; f++) engine.frame(scene, camera, f * 1000 * FIXED_DT);
    const { taa, gpuErrors, lateCompiles } = engine.stats;
    check('masked gradients: TAA movers', taa.historyFrames > 0 && gpuErrors === 0 && lateCompiles === 0,
      { historyFrames: taa.historyFrames, gpuErrors, lateCompiles });
    scene.destroy();
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

/**
 * One mesh as the packer joins a file's static parts: a left half under a hook that reads attributes of its own and a
 * right half whose emissive map reads the second UV set, drawn hooked and plain by turns. Slot 1 takes the hook's stream
 * for the one and the second set for the other. `joined` false gives the same from two meshes, the hooked one without a
 * second set.
 */
function halves(joined: boolean): ReturnType<typeof buildMesh>[] {
  const half = (x: number) => {
    const positions: number[] = [], uvs: number[] = [], indices: number[] = [], bend: number[] = [], overlay: number[] = [];
    for (let j = 0; j <= 4; j++) for (let i = 0; i <= 4; i++) {
      positions.push(x + i / 4, j / 4, 0); uvs.push(i / 4, j / 4);
      bend.push(i & 1); overlay.push(1, 1, 1);
    }
    for (let j = 0; j < 4; j++) for (let i = 0; i < 4; i++) { const a = j * 5 + i; indices.push(a, a + 1, a + 5, a + 1, a + 6, a + 5); }
    return { positions, uvs, indices, bend, overlay };
  };
  const left = half(-1), right = half(0);
  const n = left.positions.length / 3, uvs = [...left.uvs, ...right.uvs];
  const built = buildMesh({
    name: 'joined', positions: [...left.positions, ...right.positions], uvs, indices: [...left.indices, ...right.indices.map((i) => i + n)],
    submeshes: [{ firstIndex: 0, indexCount: left.indices.length, material: 1 }, { firstIndex: left.indices.length, indexCount: right.indices.length, material: 2 }],
    attributes: [
      { name: 'bend', size: 1, values: [...left.bend, ...right.bend] }, { name: 'overlay', size: 3, values: [...left.overlay, ...right.overlay] },
    ],
  });
  // The second set runs the other way from the first, so a draw that reads the wrong buffer shows.
  const both = { ...built, secondaryUv: new Uint8Array(Float32Array.from(uvs, (v) => 1 - v).buffer) };
  if (joined) return [both];
  // The two meshes keep the joined one's vertices and bounds, so their vertices are quantized the same.
  return [
    { ...both, name: 'left', submeshes: [both.submeshes[0]], secondaryUv: undefined },
    { ...both, name: 'right', submeshes: [both.submeshes[1]], attributes: undefined },
  ];
}

async function secondSet(tier: 'low' | 'medium', joined: boolean, alphaMode: 'opaque' | 'blend'): Promise<Uint8ClampedArray> {
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { tier, fixedDt: FIXED_DT, maxDpr: 1, backend: BACKEND } as Parameters<typeof createEngine>[1]);
  try {
    const base = content({}, { y: 0 }), meshes = halves(joined);
    const look = { doubleSided: true, alphaMode, ...(alphaMode === 'blend' ? { alpha: 0.6 } : {}) };
    const scene = await engine.createScene({
      ...base,
      meshes: [ground, ...meshes],
      materials: [
        base.materials![0], { name: 'bent', color: [0.8, 0.3, 0.2], hook: 'bend', ...look },
        { name: 'glow', color: [0.1, 0.1, 0.1], emissive: [1, 1, 1], emissiveTexture: 2, secondaryUv: ['emissive'], ...look },
      ],
      statics: [{ mesh: 0 }, ...meshes.map((_, k) => ({ mesh: k + 1, position: [-1.2, 0.2, 0] }))],
    } as unknown as SceneContent, {
      mergeStatics: false,
      hooks: [{ name: 'bend', wgsl: vertex('v.position + vec3f(0.0, v.attributes.bend * 0.25, 0.0)'), maxDisplacement: 0.25, castShadows: true, attributes: { bend: 'f32', overlay: 'vec3f' } }],
    });
    // Two instances at two depths: blended, the farther one's halves draw before the nearer one's.
    for (const z of [-1, 0.5]) for (let k = 0; k < meshes.length; k++) scene.add(k + 1, { position: [1, 0.2 - z * 0.2, z] });
    const camera = engine.createCamera();
    lookAt(camera, 0, 2.5, 6, 0, 0.8, 0);
    let pixels: Uint8ClampedArray | null = null;
    for (let f = 0; f < FRAMES; f++) {
      engine.frame(scene, camera, f * 1000 * FIXED_DT);
      if (f === FRAMES - 1) pixels = readCanvas(canvas);
    }
    late = engine.stats.lateCompiles;
    scene.destroy();
    return pixels!;
  } finally {
    engine.destroy();
    canvas.remove();
  }
}

async function main(): Promise<void> {
  await checkGradientMovers();
  for (const tier of ['medium', 'low'] as const) for (const alphaMode of ['opaque', 'blend'] as const) {
    const one = await secondSet(tier, true, alphaMode);
    check(`${tier}: ${alphaMode} second set beside a hook: nothing compiled inside a frame`, late === 0, { lateCompiles: late });
    const d = diffImages(one, await secondSet(tier, false, alphaMode), W);
    check(`${tier}: ${alphaMode}: a hooked part and a second-set part of one mesh draw as two meshes`, d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
  }
  for (const tier of ['medium', 'low'] as const) {
    const hooked = await renderFields(tier, true), plain = await renderFields(tier, false);
    check(`${tier}: instance fields: nothing compiled inside a frame`, hooked.late === 0, { lateCompiles: hooked.late });
    check(`${tier}: instance fields: D took C's slot`, hooked.reused && plain.reused, { hooked: hooked.reused, plain: plain.reused });
    check(`${tier}: instance fields: C's spawn grew the set, after B's bulk write`, hooked.grew, { grew: hooked.grew });
    const d = diffImages(hooked.pixels, plain.pixels, W);
    check(`${tier}: instance fields`, d.pixels === 0, { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
    check(`${tier}: instance fields: as many draws as without the hook`, hooked.dynamicDraws === plain.dynamicDraws, { hooked: hooked.dynamicDraws, plain: plain.dynamicDraws });
    // One engine, two layouts: the hook's pipelines stay, the stride follows each scene.
    const shared = await engineOn(tier);
    try {
      await renderFields(tier, true, shared);
      const narrow = await renderFields(tier, true, shared, NARROW_FIELDS);
      const dn = diffImages(narrow.pixels, plain.pixels, W);
      check(`${tier}: instance fields: a second scene with a narrower layout, in the same engine`, dn.pixels === 0, { pixels: dn.pixels, maxDiff: dn.maxDiff, at: dn.at });
    } finally {
      shared.engine.destroy();
      shared.canvas.remove();
    }
    const edited = await renderEdited(tier, 'edit');
    check(`${tier}: edited static: nothing compiled inside a frame`, late === 0, { lateCompiles: late });
    const built = await renderEdited(tier, 'build');
    const de = diffImages(edited, built, W);
    check(`${tier}: a hooked static added by an edit draws as one placed at build`, de.pixels === 0, { pixels: de.pixels, maxDiff: de.maxDiff, at: de.at });
    const dn = diffImages(built, await renderEdited(tier, 'none'), W);
    check(`${tier}: edited static: the flag and its shadow are in view`, dn.pixels > 500, { pixels: dn.pixels });
    const capped = await renderCap(tier, true);
    check(`${tier}: varying cap: nothing compiled inside a frame`, late === 0, { lateCompiles: late });
    const dc = diffImages(capped, await renderCap(tier, false), W);
    check(`${tier}: varying cap (attributes and fields at locations 9–14)`, dc.pixels === 0, { pixels: dc.pixels, maxDiff: dc.maxDiff, at: dc.at });
  }
  for (const tier of ['medium', 'low'] as const) {
    for (const c of CASES) {
      const at = (y: number): Placement => ({ y, ...(c.castShadows === false ? { castShadows: false } : {}) });
      const material = c.second ? 2 : undefined, skinned = c.skinned === true, mesh = c.skinnedMesh ? 3 : undefined;
      let hooked: Uint8ClampedArray;
      try {
        hooked = await render(
          tier, content({ ...c.flag, hook: c.hook.name, ...c.hooked }, { y: 0, ...(c.user ? { user: c.user } : {}) }, c.second && { ...c.flag, hook: c.hook.name, ...c.second.hooked }, skinned, c.mesh, c.skinnedMesh),
          { hooks: [c.hook] }, () => 0, { y: 0 }, c.dynamicUser, { material, frame: c.frame, skinned, mesh },
        );
      } catch (e) {
        if (!notYet(e)) throw e;
        skipped.push(`${tier}: ${c.name}`);
        continue;
      }
      check(`${tier}: ${c.name}: nothing compiled inside a frame`, late === 0, { lateCompiles: late });
      const hookedDraws = draws;
      let plain: Uint8ClampedArray;
      try {
        plain = await render(
          tier, content(c.plain, { ...at(c.y(FRAMES * FIXED_DT)), ...(c.plainUser && c.user ? { user: c.user } : {}) }, c.second && { ...c.plain, ...c.second.plain }, skinned, c.plainMesh, c.plainSkinnedMesh),
          c.plainHook ? { hooks: [c.plainHook] } : {}, c.dynamicY ?? c.y, at(0), c.plainUser ? c.dynamicUser : undefined, { material, skinned, mesh },
        );
      } catch (e) {
        // A twin drawn through a hook of its own that WebGL 2 does not draw yet.
        if (!notYet(e)) throw e;
        skipped.push(`${tier}: ${c.name} (its twin)`);
        continue;
      }
      const d = diffImages(hooked, plain, W);
      check(`${tier}: ${c.name}`, d.pixels <= (c.edges ?? 0) || (d.maxDiff <= 1 && d.pixels <= (c.rounding ?? 0)), { pixels: d.pixels, maxDiff: d.maxDiff, at: d.at });
      ran.push(`${tier}: ${c.name}`);
      if (c.second) check(`${tier}: ${c.name}: as many draws as without the hook`, hookedDraws === draws, { hooked: hookedDraws, plain: draws });
    }
  }
  // Reported with the checks' counts (tools/shot.ts writes the harness's stats).
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.skipped = skipped;
  (globalThis as unknown as { __zorza: { stats: Record<string, unknown> } }).__zorza.stats.ran = ran;
  // Materials that differ only in their hook values batch: two dynamic flags, one on each, are one draw of the dynamic
  // list, as two flags of one material without a hook are.
  const pair = { lift: [0, 1, 0] };
  await render('medium', content({ hook: 'lift', hookParams: { ...pair, k: 0 } }, { y: 0 }, { hook: 'lift', hookParams: { ...pair, k: 0.25 } }),
    { hooks: [lift('lift')] }, () => 0, { y: 0 }, undefined, { material: 1, also: 2 });
  const hookedPair = dynamicDraws;
  await render('medium', content({}, { y: 0 }), {}, () => 0, { y: 0 }, undefined, { material: 1, also: 1 });
  check('two materials that differ only in hook values draw as one', hookedPair === dynamicDraws, { hooked: hookedPair, plain: dynamicDraws });
  // The checks would pass on frames that never show a hooked flag: the flag, its colour and its shadow must be in view.
  const none = await render('medium', content({}, { y: 0 }), {}, () => 0, { y: 0 });
  const moved = await render('medium', content({}, { y: 0.5 }), {}, () => 0.5, { y: 0 });
  const d = diffImages(none, moved, W);
  check('the fixture shows a move of 0.5', d.pixels > 500, { pixels: d.pixels });
  // And the skinned flag, drawn by the dynamic instance alone.
  const skinnedNone = await render('medium', content({}, { y: 0 }, undefined, true), {}, () => 0, { y: 0 }, undefined, { skinned: true });
  const skinnedMoved = await render('medium', content({}, { y: 0 }, undefined, true), {}, () => 0.5, { y: 0 }, undefined, { skinned: true });
  const ds = diffImages(skinnedNone, skinnedMoved, W);
  check('the skinned flag shows a move of 0.5', ds.pixels > 300, { pixels: ds.pixels });
  // The flags draw with the flag's material (reddish), not the ground's.
  let red = 0;
  for (let i = 0; i < none.length; i += 4) if (none[i] > 1.6 * none[i + 1] && none[i] > 40) red++;
  check('the flags show the flag material', red > 2000, { red });
  finishChecks();
  const h = (globalThis as unknown as { __zorza: { frame: number } }).__zorza;
  const tick = (): void => { h.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

main().catch((e: unknown) => { const h = (globalThis as unknown as { __zorza: { error: string | null } }).__zorza; h.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e); });
