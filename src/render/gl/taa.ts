// Temporal antialiasing on WebGL 2 (engine.post.taa), the GL twin of taa-frame.ts: loaded by dynamic import the first
// time a scene or a canvas frame turns it on, as bloom and depth of field are (gl/renderer.ts), with float colour
// targets (EXT_color_buffer_float). Per canvas frame (camera views draw without it):
//   - the jitter goes into the frame uniform's projection, view-projection and inverse (taa-math.ts taaBeginFrame,
//     shared with WebGPU): the Camera stays unjittered, so culling, picking and anchors do not move;
//   - after the main pass and its MSAA resolve, the scene depth is blitted into a single-sample texture, the velocity
//     target gets the camera's motion (shaders/gl/taa-velocity.glsl.ts), the resolve (shaders/gl/taa.glsl.ts, the
//     WGSL's twin) writes the next of two histories, and a blit puts it back into the scene colour, where depth of
//     field, bloom and the output pass read it.
//   - moving instances draw their own motion over the camera's (shaders/gl/taa-movers.glsl.ts, WebGPU's movers pass):
//     last frame's transform, joint and morph block tables are copied before this frame's upload (begin runs before
//     it), and the dynamic solids are drawn again over the depth copy, each kind (skinned, per-axis scale, morph
//     targets) with its program, linked with the scene (forScene); runs of statics only keep the camera's motion, and
//     so do hooked draws so far. Morph weights changed since last frame write the invalid velocity (the resolve takes
//     the current sample).
// No program links inside a frame: a kind a frame needs that no scene asked for as it loaded (TAA turned on after
// it, a kind an edit added) is made after the frame, as load work, its draws keeping the camera's motion until it is
// in, as WebGPU's requestMover does (taa-frame.ts).
// History starts afresh as on WebGPU: the first frame, another scene, camera, projection or render rectangle, a cut,
// and a return after it was off (its targets and table copies are freed while off). Per frame nothing is allocated.
// The renderer's canvas resolve and every temporal view's draw with one set of programs (GlTaaShared), each with its
// own uniforms, targets and table copies.

import { EngineError, fail } from '../../core/assert.ts';
import { dropProgram, finishProgram, programsSettled, startProgram, type StartedProgram } from '../../gpu/gl.ts';
import { release, type GlBuffer, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { TAA_FRAGMENT_GLSL, TAA_GL_SAMPLERS } from '../../../shaders/gl/taa.glsl.ts';
import { TAA_VELOCITY_FRAGMENT_GLSL, TAA_VELOCITY_GL_SAMPLERS } from '../../../shaders/gl/taa-velocity.glsl.ts';
import {
  MOVER_MORPH, MOVER_SKINNED, MOVER_STRETCH, TAA_MOVERS_FRAGMENT_GLSL, TAA_MOVERS_HOOK_ANCHOR, TAA_MOVERS_MAIN_ANCHOR,
  taaMoversVertexGlsl, UNIT_PREV_BLOCKS, UNIT_PREV_JOINTS, UNIT_PREV_TRANSFORMS,
} from '../../../shaders/gl/taa-movers.glsl.ts';
import { MORPH_VERTEX_SAMPLERS, START_VERTEX_SAMPLERS, UNIT_HOOK_TEXTURES, UNIT_MATERIALS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS } from '../../../shaders/gl/forward.glsl.ts';
import { glHookTools } from './hook-tools-gl.ts';
import type { HookDef } from '../hooks.ts';
import { D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import type { RenderState } from '../render-states.ts';
import { STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS } from '../dynamic-draws.ts';
import { I_TRANSFORM, INSTANCE_FLOATS } from '../instance-layout.ts';
import { FEATURE_STRETCH } from '../materials.ts';
import { variantWord } from '../forward-variants.ts';
import type { GlPrograms } from './programs.ts';
import type { GlRenderScene } from './scene.ts';
import { bindVao, pointVao } from './vertex.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import {
  createViewRecord,
  type ViewRecordWriter,
  MV_BLOCKS,
  MV_COUNTS,
  MV_CURRENT,
  MV_HOOK,
  MV_JITTERED,
  MV_PREVIOUS,
  MV_RECT,
  TAA_MOVERS_VIEW,
  TAA_PARAMS,
  TAA_VELOCITY_PARAMS,
  taaBeginFrame,
  taaSource,
  trackPanels,
  TP_PREV,
  TP_RECT,
  TP_REPROJECT,
  VEL_INV_VIEW_PROJ,
  VEL_PREV_VIEW_PROJ,
  VEL_RECT,
  type TaaClock,
  createTaaBornSlots,
  findBornSlots,
} from '../taa-math.ts';
import { F_COUNTS, F_INV_VIEW_PROJ, F_JITTER, F_PROJ, F_SHADOW_ATLAS, F_TIME, F_VIEW_PROJ } from '../material-layout.ts';
import type { PostSettings } from '../post-settings.ts';
import type { Stats } from '../stats.ts';

/** The most transform slots one write of zeros covers. */
const BORN_RUN = 64;

/** What encode reads of the renderer's scene targets (gl/renderer.ts Targets). */
export interface GlSceneTargets {
  readonly width: number;
  readonly height: number;
  readonly color: GlTexture | null;
}

/** The uniform block binding both passes use in turn (gl/programs.ts: frame 0, post 1; lines 2 and 5; screen 3). */
export const GL_TAA_BINDING = 6;

/** The kinds a scene asks for besides the plain ones (each also skinned), by what its dynamic set holds. */
const SCENE_KINDS = [MOVER_STRETCH, MOVER_MORPH, MOVER_MORPH | MOVER_STRETCH] as const;
/** Where a vertex hook's programs are keyed among those being made: past the eight kinds. */
const HOOKED = 8;
/** The texture units the movers bind past the forward's first four, unbound after them. */
const MOVER_UNITS = [UNIT_PREV_BLOCKS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_PREV_JOINTS, UNIT_PREV_TRANSFORMS, UNIT_MATERIALS] as const;

/** The loaded TAA: its clock (taa-math.ts), programs, uniforms and targets, and what the renderer calls each frame. */
export interface GlTaa extends TaaClock {
  /** 0 for a single camera, otherwise this view's fixed input scale. */
  viewScale: number;
  /** The scene of the last frame begun. */
  scene: object | null;
  /** A single camera's view record (taa-math.ts); a camera view writes its slot's instead. */
  readonly record: ViewRecordWriter;
  snapshot(scene: GlRenderScene, hold?: boolean): void;
  /** Before the frame uniform's upload: the jitter into `f` and the stats, or (`on` false) zero stats and, turned off, its targets freed. */
  begin(record: ViewRecordWriter, scene: object, camera: Camera, rw: number, rh: number, f: Float32Array, st: Stats['taa'], on: boolean): void;
  /**
   * After the main pass's resolve: the depth copy from `drawFbo` (the main pass's, with its depth), the velocity, the
   * resolve of the scene colour (`scene.color`, attached to `sceneFbo`) and the copy back into it, over the rendered
   * `rw` × `rh` of the scene targets (allocated at `scene.width` × `scene.height`). Expects the empty vertex array bound
   * and blending off; leaves no framebuffer or program bound and texture unit 0 active.
   */
  encode(drawFbo: WebGLFramebuffer, sceneFbo: WebGLFramebuffer, scene: GlSceneTargets, rw: number, rh: number): void;
  /** This frame's velocity, for a screen pass that reads motion; null before the targets exist. */
  velocityTexture(): WebGLTexture | null;
  /** Engine.cut: the next frame starts afresh. */
  cut(): void;
  /**
   * Links the movers' programs a new scene's dynamic set draws besides the plain ones (gl/renderer.ts createScene):
   * resolves once they are in, rejects if one fails to link.
   */
  forScene(scene: object): Promise<void>;
  releaseScene(scene: GlRenderScene): void;
  /**
   * Deletes its framebuffers and targets, and the programs and sampler if no other resolve of the renderer uses them
   * (`lost`: the context is gone, so only the memory counts).
   */
  destroy(lost: boolean): void;
}

interface Targets {
  width: number;
  height: number;
  history: [GlTexture | null, GlTexture | null];
  historyFbo: [WebGLFramebuffer | null, WebGLFramebuffer | null];
  velocity: GlTexture | null;
  velocityFbo: WebGLFramebuffer | null;
  depth: GlTexture | null;
  depthFbo: WebGLFramebuffer | null;
  previousDepth: GlTexture | null;
  previousDepthFbo: WebGLFramebuffer | null;
  /** The velocity over the depth copy: where the movers draw, depth-tested. */
  moversFbo: WebGLFramebuffer | null;
  /** The history to write next; whether the other holds a resolved frame, and that frame's rectangle. */
  write: 0 | 1;
  valid: boolean;
  prevWidth: number;
  prevHeight: number;
}

/**
 * The programs and history sampler that every resolve of one renderer (its canvas's and each temporal view's) links
 * from the same text, and the movers' programs made on demand: one set per renderer's GlPrograms, deleted with the
 * last resolve that uses it.
 */
interface GlTaaShared {
  users: number;
  /** The last user has gone, or the link failed or was given up: the next resolve links a set afresh. */
  dropped: boolean;
  ready: Promise<void>;
  /** Whether each resolve waiting for the link no longer wants it: once none does, the link is given up. */
  readonly waiting: (() => boolean)[];
  velocity: WebGLProgram | null;
  resolve: WebGLProgram | null;
  sampler: WebGLSampler | null;
  /** The movers' programs by kind (0–7), and those of vertex-hooked draws by hook id × 4 + layout and stretch bits. */
  readonly movers: (MoverProgram | null)[];
  readonly hooks: Map<number, MoverProgram>;
  /**
   * The programs being made or tried, by key: a kind (0–7), or HOOKED + hook id × 4 + layout and stretch bits. Settled
   * entries stay, so a program that failed to link is not tried again each frame.
   */
  readonly making: Map<number, Promise<void>>;
  /** The scenes whose kinds have been asked for (forScene, or begin for a scene first seen in a frame). */
  readonly seen: WeakSet<GlRenderScene>;
  /** Where a movers' program a frame asked for and that failed to link is reported (its draws keep the camera's motion). */
  readonly report: (message: string) => void;
}

const shared = new WeakMap<GlPrograms, GlTaaShared>();

/** The renderer's set, counting one more user: linked by its first user, the others waiting for the same link. */
function shareGlTaa(owner: GlOwner, programs: GlPrograms, report: (message: string) => void, cancelled: () => boolean): GlTaaShared {
  let s = shared.get(programs);
  if (s === undefined || s.dropped) {
    s = {
      users: 0, dropped: false, ready: Promise.resolve(), waiting: [cancelled], velocity: null, resolve: null, sampler: null,
      movers: [null, null, null, null, null, null, null, null], hooks: new Map(), making: new Map(), seen: new WeakSet(), report,
    };
    shared.set(programs, s);
    s.ready = linkGlTaa(owner, programs, s);
  } else if (s.velocity === null) {
    s.waiting.push(cancelled);
  }
  s.users++;
  return s;
}

/** One user fewer; the last deletes the programs and the sampler (`lost`: they died with the context). */
function leaveGlTaa(owner: GlOwner, programs: GlPrograms, s: GlTaaShared, lost: boolean): void {
  if (--s.users > 0) return;
  s.dropped = true;
  if (shared.get(programs) === s) shared.delete(programs);
  if (lost) return;
  const gl = owner.gl;
  gl.deleteProgram(s.velocity);
  gl.deleteProgram(s.resolve);
  gl.deleteSampler(s.sampler);
  for (const p of [...s.movers, ...s.hooks.values()]) if (p !== null) gl.deleteProgram(p.program);
}

/**
 * Links the velocity, resolve and plain movers' programs (load time) and makes the sampler. The four programs are
 * handed to the driver together and checked once it has finished them (programsSettled), so with
 * KHR_parallel_shader_compile it compiles them on its threads while the page goes on. Makes nothing, dropping the set,
 * when the context is lost meanwhile or no resolve waiting for it wants it any more (the renderer destroyed, the view
 * lists released); a failure drops the set too, so the next resolve tries again.
 */
async function linkGlTaa(owner: GlOwner, programs: GlPrograms, s: GlTaaShared): Promise<void> {
  const gl = owner.gl;
  const started: StartedProgram[] = [];
  const made: WebGLProgram[] = [];
  const unwanted = (): boolean => owner.lost || s.waiting.every((cancelled) => cancelled());
  try {
    started.push(startProgram(gl, 'taa velocity', OUTPUT_VERTEX_GLSL, TAA_VELOCITY_FRAGMENT_GLSL));
    started.push(startProgram(gl, 'taa resolve', OUTPUT_VERTEX_GLSL, TAA_FRAGMENT_GLSL));
    started.push(startMover(gl, programs, 0), startMover(gl, programs, MOVER_SKINNED));
    await programsSettled(gl, programs.parallel, started, unwanted);
    if (unwanted()) {
      // A lost context's objects are gone with it.
      if (!owner.lost) for (const x of started) dropProgram(gl, x);
      s.dropped = true;
      if (shared.get(programs) === s) shared.delete(programs);
      return;
    }
    // Finished in the order started, each taken off `started` (a failing one is deleted by finishProgram).
    const ready = (block: string, samplers: readonly string[]): WebGLProgram => {
      const program = finishProgram(gl, started.shift()!);
      made.push(program);
      gl.useProgram(program);
      samplers.forEach((name, unit) => gl.uniform1i(gl.getUniformLocation(program, name), unit));
      gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, block), GL_TAA_BINDING);
      return program;
    };
    const velocity = ready(TAA_VELOCITY_PARAMS.name, TAA_VELOCITY_GL_SAMPLERS);
    const resolve = ready(TAA_PARAMS.name, TAA_GL_SAMPLERS);
    const movers: MoverProgram[] = [];
    for (const kind of [0, MOVER_SKINNED]) {
      const p = finishMover(gl, started.shift()!, kind, null);
      made.push(p.program);
      movers.push(p);
    }
    gl.useProgram(null);
    const sampler = gl.createSampler();
    if (sampler === null) throw new EngineError('WebGL could not create the TAA history sampler (context lost?)');
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    s.velocity = velocity; s.resolve = resolve; s.sampler = sampler;
    s.movers[0] = movers[0]; s.movers[MOVER_SKINNED] = movers[1];
    s.waiting.length = 0;
  } catch (error) {
    s.dropped = true;
    if (shared.get(programs) === s) shared.delete(programs);
    for (const p of made) gl.deleteProgram(p);
    for (const x of started) dropProgram(gl, x);
    gl.useProgram(null);
    throw error;
  }
}

/**
 * A resolve with the renderer's TAA programs (linked by the first, load time: the first scene or frame with TAA on,
 * gl/renderer.ts loadPost, or a temporal view's preparation) and its own uniforms and targets. Resolves to null,
 * having made nothing, when `cancelled` answers true once the programs are in (the renderer destroyed, its context
 * lost or the view list released meanwhile).
 */
export async function createGlTaa(
  owner: GlOwner, mem: GpuMemory, settings: PostSettings, programs: GlPrograms, report: (message: string) => void, cancelled: () => boolean,
  /** What a hooked mover's draw binds for a texture its material gives none, as the forward does. */
  white: GlTexture,
): Promise<GlTaa | null> {
  const s = shareGlTaa(owner, programs, report, cancelled);
  try {
    await s.ready;
  } catch (error) {
    leaveGlTaa(owner, programs, s, owner.lost);
    throw error;
  }
  if (cancelled() || owner.lost || s.velocity === null) {
    leaveGlTaa(owner, programs, s, owner.lost);
    return null;
  }
  const buffers: GlBuffer[] = [];
  try {
    for (const [label, size] of [['taa velocity params', TAA_VELOCITY_PARAMS.size], ['taa params', TAA_PARAMS.size], ['taa movers view', TAA_MOVERS_VIEW.size]] as const) {
      buffers.push(createGlBuffer(owner, mem, label, size, owner.gl.UNIFORM_BUFFER));
    }
    return buildGlTaa(owner, mem, settings, programs, s, buffers[0], buffers[1], buffers[2], white);
  } catch (error) {
    for (const b of buffers) release(mem, b);
    leaveGlTaa(owner, programs, s, owner.lost);
    throw error;
  }
}

/** A movers' program (MOVER_* kind) and its per-draw uniforms. */
interface MoverProgram {
  /** Shared by all lists using this program, including a change back to an ordinary draw. */
  readonly panel: WebGLUniformLocation | null;
  marked: boolean;
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation | null;
  /** A morph kind's base vertex (morph.glsl.ts), else null. */
  readonly baseVertex: WebGLUniformLocation | null;
  /** The stretch region's first texel, where a hook reads instance fields (gl/hooks.ts INSTANCE_BLOCK), else null. */
  readonly stretchBase: WebGLUniformLocation | null;
}

/**
 * The samplers of a movers' vertex stage: the forward stage's tables with last frame's transforms and joints, the morph
 * tables with last frame's blocks, and what a vertex hook's text declares (its textures, and the material table when it
 * has parameters).
 */
export function moverSamplers(kind: number, hook: HookDef | null): number {
  return START_VERTEX_SAMPLERS + 2 + (kind & MOVER_MORPH ? MORPH_VERTEX_SAMPLERS + 1 : 0)
    + (hook === null ? 0 : hook.textures.length + (hook.params.length > 0 || hook.shared ? 1 : 0));
}

/**
 * Hands the movers' program of `kind`, or of a layout's draws with `hook`'s vertex function (gl/hooks.ts
 * hookMoversGlsl), to the driver (gpu/gl.ts startProgram); finishMover checks it once settled.
 */
function startMover(gl: WebGL2RenderingContext, programs: GlPrograms, kind: number, hook: HookDef | null = null): StartedProgram {
  const layout = kind & MOVER_SKINNED;
  const label = `taa movers ${layout === 1 ? 'skinned' : 'static'}${kind & MOVER_STRETCH ? ' stretch' : ''}${kind & MOVER_MORPH ? ' morph' : ''}${hook !== null ? ` hook ${hook.name}` : ''}`;
  if (programs.low !== undefined && moverSamplers(kind, hook) > programs.low.vertex) {
    fail(`${label}: needs ${moverSamplers(kind, hook)} vertex texture units, and this WebGL 2 context has ${programs.low.vertex}`);
  }
  const text = taaMoversVertexGlsl(kind, programs.layouts[layout].glsl);
  const vertex = hook !== null ? glHookTools().gl.hookMoversGlsl(text, hook, TAA_MOVERS_MAIN_ANCHOR, TAA_MOVERS_HOOK_ANCHOR) : text;
  return startProgram(gl, label, vertex, TAA_MOVERS_FRAGMENT_GLSL);
}

/**
 * Checks a started movers' program (throws as finishProgram does) and points its samplers and block: the forward's
 * tables at units 0–3, its material table and morph tables, the copies at 5–7. Leaves it bound.
 */
function finishMover(gl: WebGL2RenderingContext, s: StartedProgram, kind: number, hook: HookDef | null): MoverProgram {
  const program = finishProgram(gl, s);
  gl.useProgram(program);
  const units: Record<string, number> = {
    instances: 0, transforms: 1, drawOrder: 2, joints: 3, prevTransforms: UNIT_PREV_TRANSFORMS, prevJoints: UNIT_PREV_JOINTS,
    morphDeltas: UNIT_MORPH_DELTAS, morphBlocks: UNIT_MORPH_BLOCKS, prevBlocks: UNIT_PREV_BLOCKS, materials: UNIT_MATERIALS,
  };
  // A vertex hook's textures, on the units the forward binds them to.
  hook?.textures.forEach((name, k) => { units[name] = UNIT_HOOK_TEXTURES + k; });
  for (const [name, unit] of Object.entries(units)) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, TAA_MOVERS_VIEW.name), GL_TAA_BINDING);
  return {
    program, firstInstance: gl.getUniformLocation(program, 'firstInstance'),
    panel: gl.getUniformLocation(program, 'panel'), marked: false,
    baseVertex: kind & MOVER_MORPH ? gl.getUniformLocation(program, 'baseVertex') : null,
    stretchBase: hook !== null && hook.instance.length > 0 ? gl.getUniformLocation(program, 'stretchBase') : null,
  };
}

function buildGlTaa(
  owner: GlOwner, mem: GpuMemory, settings: PostSettings, programs: GlPrograms, s: GlTaaShared, velocityParams: GlBuffer,
  resolveParams: GlBuffer, moversParams: GlBuffer, white: GlTexture,
): GlTaa {
  const gl = owner.gl;
  const velocityProgram = s.velocity!, resolveProgram = s.resolve!, sampler = s.sampler!;
  const moverPrograms = s.movers, hookPrograms = s.hooks, making = s.making, seen = s.seen;
  const velocityData = new Float32Array(TAA_VELOCITY_PARAMS.size >> 2), resolveData = new Float32Array(TAA_PARAMS.size >> 2);
  const moversData = new Float32Array(TAA_MOVERS_VIEW.size >> 2);
  // Last frame's transform, joint and morph block tables (copies taken before this frame's upload), and the
  // framebuffers the copy reads and writes through.
  const prev: { transforms: GlTexture | null; joints: GlTexture | null; blocks: GlTexture | null } = {
    transforms: null, joints: null, blocks: null,
  };
  let destroyed = false;
  /**
   * Makes the program of `key` as load work: started at once from a scene's load, after the current task from a frame
   * (`deferred`), since without KHR_parallel_shader_compile the driver may compile as the shaders are handed over.
   * A deferred one that fails is reported, not thrown: its draws keep the camera's motion.
   */
  const make = (key: number, kind: number, hook: HookDef | null, deferred: boolean): Promise<void> => {
    let p = making.get(key);
    if (p !== undefined) return p;
    p = (async (): Promise<void> => {
      if (deferred) await new Promise<void>((resolve) => { setTimeout(resolve, 0); });
      if (s.dropped || owner.lost) return;
      const started = startMover(gl, programs, kind, hook);
      await programsSettled(gl, programs.parallel, [started], () => s.dropped || owner.lost);
      if (s.dropped || owner.lost) { if (!owner.lost) dropProgram(gl, started); return; }
      const q = finishMover(gl, started, kind, hook);
      gl.useProgram(null);
      if (hook === null) moverPrograms[kind] = q;
      else hookPrograms.set(key - HOOKED, q);
    })();
    const report = (error: unknown): void => s.report(`engine.post: a temporal antialiasing program could not link, so its draws keep the camera's motion (${error instanceof Error ? error.message : String(error)})`);
    // One that a context below WebGL 2's promise cannot hold does not fail its scene's load either.
    if (programs.low !== undefined) p = p.catch(report);
    making.set(key, p);
    if (deferred) p.catch(report);
    return p;
  };
  /** The program of a kind, or null while it is made (asked for here when no scene asked for it as it loaded). */
  const mover = (kind: number): MoverProgram | null => {
    const p = moverPrograms[kind];
    if (p === null && !making.has(kind)) void make(kind, kind, null, true);
    return p;
  };
  /** The program of a vertex hook's draws of a layout, or null while it is made. */
  const hooked = (hook: HookDef, kind: number): MoverProgram | null => {
    const key = hook.id * 4 + kind, p = hookPrograms.get(key);
    if (p !== undefined) return p;
    if (!making.has(HOOKED + key)) void make(HOOKED + key, kind, hook, true);
    return null;
  };
  /** Asks for the programs a scene's dynamic set draws besides the plain kinds: its stretch and morph kinds and hooks. */
  const askScene = (s: GlRenderScene, deferred: boolean): Promise<void>[] => {
    seen.add(s);
    const dyn = s.dynamic, out: Promise<void>[] = [];
    for (const k of SCENE_KINDS) {
      if (((k & MOVER_STRETCH) !== 0 && dyn.st === null) || ((k & MOVER_MORPH) !== 0 && dyn.morph === null)) continue;
      if (moverPrograms[k] === null) out.push(make(k, k, null, deferred));
      if (moverPrograms[k | MOVER_SKINNED] === null) out.push(make(k | MOVER_SKINNED, k | MOVER_SKINNED, null, deferred));
    }
    // An ordinary and a stretched draw can use the same vertex hook and layout.
    for (let i = 0; i < s.variants.length; i++) {
      const v = s.variants[i];
      if (!v?.hook?.vertex) continue;
      const kind = v.layout | ((variantWord(dyn.features!, i) & FEATURE_STRETCH) !== 0 ? MOVER_STRETCH : 0);
      const key = v.hook.id * 4 + kind;
      if (!hookPrograms.has(key)) out.push(make(HOOKED + key, kind, v.hook, deferred));
    }
    return out;
  };
  /** The frame uniform's data (begin): the time and strides a vertex hook reads, written by the time the movers draw. */
  let frame: Float32Array | null = null;
  /** The same words as integers: the material count (counts.w) is a u32 the renderer writes through its u32 view. */
  let frameU32: Uint32Array | null = null;
  /** Frees the table copies (TAA turned off, or destroyed). */
  const born = createTaaBornSlots(), zeros = new Float32Array(BORN_RUN * 8);
  // The transform table a copy held for the camera's next frame was taken from, else null.
  let held: GlTexture | null = null;
  const dropCopies = (): void => {
    release(mem, prev.transforms); release(mem, prev.joints); release(mem, prev.blocks);
    prev.transforms = prev.joints = prev.blocks = null;
    held = null;
    // Spawns go unwatched without the copies: the next look starts afresh, as that frame's history does.
    born.set = null;
  };
  const framebuffer = (): WebGLFramebuffer => {
    const fbo = gl.createFramebuffer();
    if (fbo === null) throw new EngineError('WebGL could not create a TAA framebuffer (context lost?)');
    return fbo;
  };
  const copyRead = framebuffer();
  let copyDraw: WebGLFramebuffer;
  try { copyDraw = framebuffer(); }
  catch (error) {
    if (!owner.lost) gl.deleteFramebuffer(copyRead);
    throw error;
  }
  /** The scene this frame's movers draw (begin): its dynamic list as the main pass drew it. */
  let moversScene: GlRenderScene | null = null;
  const t: Targets = {
    width: 0, height: 0, history: [null, null], historyFbo: [null, null], velocity: null, velocityFbo: null, depth: null, depthFbo: null,
    previousDepth: null, previousDepthFbo: null, moversFbo: null, write: 0, valid: false, prevWidth: 0, prevHeight: 0,
  };

  /** A texture of the allocated size with a framebuffer that writes it (`attachment`). */
  const target = (label: string, internalFormat: GLenum, bytes: number, attachment: GLenum, filter: GLenum): [GlTexture, WebGLFramebuffer] => {
    const tex = createGlTexture(owner, mem, { label, width: t.width, height: t.height, internalFormat, bytesPerTexel: bytes }, 'target');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    let fbo: WebGLFramebuffer;
    try { fbo = framebuffer(); }
    catch (error) { release(mem, tex); throw error; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, tex.handle, 0);
    return [tex, fbo];
  };

  /** Frees the targets: the next frame that resolves starts afresh. */
  const free = (lost: boolean): void => {
    if (!lost) for (const f of [...t.historyFbo, t.velocityFbo, t.depthFbo, t.previousDepthFbo, t.moversFbo]) if (f !== null) gl.deleteFramebuffer(f);
    for (const x of [...t.history, t.velocity, t.depth, t.previousDepth]) release(mem, x);
    t.history = [null, null]; t.historyFbo = [null, null]; t.velocity = null; t.velocityFbo = null; t.depth = null; t.depthFbo = null;
    t.previousDepth = null; t.previousDepthFbo = null; t.moversFbo = null;
    t.width = 0; t.height = 0; t.valid = false;
  };

  /** Allocates the targets at the scene target's allocated size, on the first frame and after a resize. */
  const fit = (width: number, height: number): void => {
    if (t.width === width && t.height === height && t.history[0] !== null) return;
    free(owner.lost);
    t.width = width; t.height = height;
    try {
      // Register each attachment before the next allocation can fail.
      for (let i = 0; i < 2; i++) [t.history[i], t.historyFbo[i]] = target('taa history ' + i, gl.RGBA16F, 8, gl.COLOR_ATTACHMENT0, gl.LINEAR);
      [t.velocity, t.velocityFbo] = target('taa velocity', gl.RG16F, 4, gl.COLOR_ATTACHMENT0, gl.NEAREST);
      // Depth is not filterable: read with texelFetch, and NEAREST so the texture is complete.
      [t.depth, t.depthFbo] = target('taa scene depth', gl.DEPTH_COMPONENT32F, 4, gl.DEPTH_ATTACHMENT, gl.NEAREST);
      if (taa.viewScale) [t.previousDepth, t.previousDepthFbo] = target('taa previous depth', gl.DEPTH_COMPONENT32F, 4, gl.DEPTH_ATTACHMENT, gl.NEAREST);
      t.moversFbo = framebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.moversFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.velocity.handle, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, t.depth.handle, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    } catch (error) {
      free(owner.lost);
      throw error;
    }
  };

  /** Copies `source` into `copy` (made again when the table grew), whole: an RGBA32F (or RGBA32UI) blit. Returns the copy. */
  const snapshot = (source: GlTexture, copy: GlTexture | null, label: string, internalFormat: GLenum = gl.RGBA32F): GlTexture => {
    if (copy === null || copy.width !== source.width || copy.height !== source.height) {
      release(mem, copy);
      copy = createGlTexture(owner, mem, { label, width: source.width, height: source.height, internalFormat, bytesPerTexel: 16 }, 'target');
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.bindTexture(gl.TEXTURE_2D, null);
    }
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, copyRead);
    gl.framebufferTexture2D(gl.READ_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, source.handle, 0);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, copyDraw);
    gl.framebufferTexture2D(gl.DRAW_FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, copy.handle, 0);
    gl.blitFramebuffer(0, 0, source.width, source.height, 0, 0, source.width, source.height, gl.COLOR_BUFFER_BIT, gl.NEAREST);
    gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
    gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
    return copy;
  };

  /**
   * Zeros the new instances' slots in the copy of the transforms: two texels a slot, both in one row, all before the
   * stretch region (at 2 · capacity, as the copied table holds it).
   */
  const zeroBornSlots = (set: GlRenderScene['dynamic'], copy: GlTexture): void => {
    findBornSlots(born, set);
    if (born.count === 0) return;
    gl.bindTexture(gl.TEXTURE_2D, copy.handle);
    for (let k = 0; k < born.count;) {
      const first = born.list[k], x = (first * 2) % copy.width;
      let n = 1;
      while (n < BORN_RUN && x + n * 2 < copy.width && k + n < born.count && born.list[k + n] === first + n) n++;
      k += n;
      gl.texSubImage2D(gl.TEXTURE_2D, 0, x, Math.floor((first * 2) / copy.width), n * 2, 1, gl.RGBA, gl.FLOAT, zeros);
    }
    gl.bindTexture(gl.TEXTURE_2D, null);
  };

  /**
   * The moving instances' velocity over the camera's: the dynamic solids as this frame drew them, each kind (MOVER_*)
   * with its program and a vertex-hooked material's draws with their hook's (the invalid velocity over what they
   * cover), depth-tested against the depth copy without writing it, a small offset towards the eye letting a mover
   * through over its own depth. The WebGL 2 set holds the statics too (gl/scene.ts): a run of statics only (a merged
   * chunk, an instanced static's) moves with the camera and is skipped, as the WebGPU static world never enters this
   * pass, unless a vertex hook moves it. One that shares a run with the game's instances draws with them.
   */
  // A first-person layer (gl/first-person.ts) draws its own range with it: every vertex, into its framebuffer, writing depth.
  const drawMovers = (
    scene: GlRenderScene, rw: number, rh: number, from = 0, end = scene.dynamic.glassStart, fbo: WebGLFramebuffer | null = t.moversFbo, force = false,
  ): void => {
    const dyn = scene.dynamic, m = moversData;
    // The stretch region's first texel now (after this frame's upload), and in next frame's copy.
    m[MV_COUNTS + 2] = dyn.capacity * 2;
    const stretchBase = m[MV_COUNTS + 2];
    // A vertex hook's time, material stride and instance fields' stride (the forward's frame.time.x, counts.w, shadowAtlas.z),
    // as floats: the shader reads uint(mv.hook.y). counts.w is a u32 word, so it is read as one and stored as its value.
    if (frame !== null && frameU32 !== null) { m[MV_HOOK] = frame[F_TIME]; m[MV_HOOK + 1] = frameU32[F_COUNTS + 3]; m[MV_HOOK + 2] = frame[F_SHADOW_ATLAS + 2]; }
    if (end <= from || prev.transforms === null || prev.joints === null) return;
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.viewport(0, 0, rw, rh);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.depthMask(force);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 64);
    gl.bindBuffer(gl.UNIFORM_BUFFER, moversParams.handle);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, m);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_TAA_BINDING, moversParams.handle);
    const tables = dyn.stores.tables;
    bindUnit(0, tables[STORE_RECORDS].texture.handle, null);
    bindUnit(1, tables[STORE_TRANSFORMS].texture.handle, null);
    bindUnit(2, tables[STORE_ORDER].texture.handle, null);
    bindUnit(3, scene.jointTable.texture.handle, null);
    bindUnit(UNIT_MATERIALS, scene.materials.params.texture.handle, null);
    bindUnit(UNIT_PREV_TRANSFORMS, prev.transforms.handle, null);
    bindUnit(UNIT_PREV_JOINTS, prev.joints.handle, null);
    if (scene.morph !== null && prev.blocks !== null) {
      bindUnit(UNIT_MORPH_DELTAS, scene.morph.deltas.texture.handle, null);
      bindUnit(UNIT_MORPH_BLOCKS, scene.morph.blocks.texture.handle, null);
      bindUnit(UNIT_PREV_BLOCKS, prev.blocks.handle, null);
    }
    const d = dyn.list.data, g = scene.arena.geometry, variants = scene.variants, layouts = programs.layouts;
    const order = dyn.drawOrder, u32 = dyn.recordsU32, statics = dyn.staticSlot, panels = trackPanels(taa);
    let vaoKey = -1, first = -1, base = -1, p: MoverProgram | null = null, bias: RenderState | null = null;
    for (let i = from; i < end; i++) {
      const o = i * DRAW_FIELDS, geo = d[o + D_GEOMETRY], fi = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
      const morph = g.morph[geo] !== 0, l = g.layout[geo], f = g.indexFormat[geo], hook = variants[d[o + D_PIPELINE]].hook;
      // A hook that only shades draws as a plain mover; one that moves vertices with its program, its attributes' stream.
      const moves = hook !== null && hook.vertex, stream = moves ? scene.hookSlot[hook.id] : 0;
      // Without last frame's blocks (no morph tables) a morph draw keeps the camera's motion.
      if (morph && prev.blocks === null) continue;
      const panel = force || panels && hook?.unjitter === true && !l && !(g.features[geo] & FEATURE_STRETCH);
      if (!moves && !panel) {
        let j = fi;
        while (j < fi + n && statics[u32[order[j] * INSTANCE_FLOATS + I_TRANSFORM]] !== 0) j++;
        if (j === fi + n) continue;
      }
      const kind = l | ((g.features[geo] & FEATURE_STRETCH) !== 0 ? MOVER_STRETCH : 0) | (morph ? MOVER_MORPH : 0);
      const q = moves ? hooked(hook, kind) : mover(kind);
      // A program still being made: the draw keeps the camera's motion this frame.
      if (q === null) continue;
      if (q !== p) {
        p = q; gl.useProgram(q.program); first = -1; base = -1;
        if (q.stretchBase !== null) gl.uniform1ui(q.stretchBase, stretchBase);
      }
      if (moves) {
        const mg = scene.materials.bindGroups[d[o + D_BIND_GROUP]];
        for (let t = 0; t < mg.hookTextures.length; t++) {
          const h = mg.hookTextures[t] ?? white;
          gl.activeTexture(gl.TEXTURE0 + UNIT_HOOK_TEXTURES + t);
          gl.bindTexture(h.target ?? gl.TEXTURE_2D, h.handle);
          gl.bindSampler(UNIT_HOOK_TEXTURES + t, mg.sampler);
        }
      }
      // gl/vertex.ts bindVao's key: one vertex array per stream, layout and index format.
      const k = (stream * 2 + l) * 2 + f;
      if (k !== vaoKey) vaoKey = bindVao(scene, gl, layouts, l, f, stream);
      const b = g.baseVertex[geo];
      if (scene.vaoBase[k] !== b) { pointVao(scene, gl, layouts, l, b, stream); scene.vaoBase[k] = b; }
      // A morph program reads the base too: gl_VertexID + baseVertex is WebGPU's vertex_index (morph.glsl.ts).
      if (p!.baseVertex !== null && b !== base) { base = b; gl.uniform1i(p!.baseVertex, b); }
      if (fi !== first) { first = fi; gl.uniform1ui(p!.firstInstance, fi); }
      // A material's depth bias (render-states.ts) adds to the movers' own.
      const own = variants[d[o + D_PIPELINE]].state?.bias ?? null;
      if (own !== bias) { bias = own; gl.polygonOffset(1 + (own?.slope ?? 0), 64 + (own?.constant ?? 0)); }
      if (q.marked !== panel) { gl.uniform1i(q.panel, panel ? 1 : 0); q.marked = panel; }
      gl.drawElementsInstanced(gl.TRIANGLES, dyn.list.ranges?.[i * 2 + 1] ?? g.indexCount[geo], f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, (dyn.list.ranges?.[i * 2] ?? g.firstIndex[geo]) * (f === 0 ? 2 : 4), n);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
    for (let k = 0; k < MOVER_UNITS.length; k++) bindUnit(MOVER_UNITS[k], null, null);
  };

  const bindUnit = (unit: number, texture: WebGLTexture | null, s: WebGLSampler | null): void => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.bindSampler(unit, s);
  };

  const taa: GlTaa = {
    frames: 0, reset: true, scene: null, record: createViewRecord(),
    jitter: new Float32Array(2), jitterX: 0, jitterY: 0,
    proj: new Float32Array(16), viewProj: new Float32Array(16), invViewProj: new Float32Array(16),
    scratch: new Float32Array(16), prevViewProj: new Float32Array(16), reproject: new Float32Array(16),

    viewScale: 0, outputWidth: 0,
    velocityTexture: () => t.velocity?.handle ?? null,
    snapshot(glScene, hold) {
      const m = moversData;
      const transforms = glScene.dynamic.stores.tables[STORE_TRANSFORMS].texture, joints = glScene.jointTable.texture;
      // A held copy stands until the camera's own frame, unless the set grew or its table was replaced.
      if (held !== transforms || m[MV_COUNTS + 3] !== glScene.dynamic.capacity * 2) {
        prev.transforms = snapshot(transforms, prev.transforms, 'taa previous transforms');
        prev.joints = snapshot(joints, prev.joints, 'taa previous joints');
        m[MV_COUNTS] = transforms.width * transforms.height; m[MV_COUNTS + 1] = joints.width * joints.height;
        // The copy's stretch region, unknown for another scene. A set that grew since was uploaded whole in its new layout.
        m[MV_COUNTS + 3] = glScene === moversScene ? glScene.dynamic.capacity * 2 : -1;
        const blocks = glScene.morph === null ? null : glScene.morph.blocks.texture;
        if (blocks !== null) prev.blocks = snapshot(blocks, prev.blocks, 'taa previous morph blocks', gl.RGBA32UI);
        m[MV_BLOCKS] = blocks === null ? 0 : blocks.width * blocks.height;
      }
      held = hold ? transforms : null;
      zeroBornSlots(glScene.dynamic, prev.transforms!);
      moversScene = glScene;
    },

    begin(record, scene, camera, rw, rh, f, st, on) {
      if (!on) {
        st.historyFrames = st.jitterX = st.jitterY = 0;
        // Turned off: its targets and table copies go, and the next frame with it on starts afresh.
        if (!settings.taa && t.width !== 0) {
          free(owner.lost);
          dropCopies();
          taa.reset = true;
        }
        return;
      }
      taa.scene = scene;
      taaBeginFrame(taa, record, camera);
      f.set(taa.viewProj, F_VIEW_PROJ);
      f.set(taa.proj, F_PROJ);
      f.set(taa.invViewProj, F_INV_VIEW_PROJ);
      // The jitter in raster pixels for a material that samples a view target (view-unjitter.ts).
      f[F_JITTER] = taa.jitterX; f[F_JITTER + 1] = taa.jitterY;
      st.historyFrames = taa.frames; st.jitterX = taa.jitterX; st.jitterY = taa.jitterY;
      // The velocity pass: the rectangle, the jitter in NDC, this frame's unjittered inverse and last frame's view-projection.
      const d = velocityData;
      d[VEL_RECT] = rw; d[VEL_RECT + 1] = rh; d[VEL_RECT + 2] = 2 * taa.jitterX / rw; d[VEL_RECT + 3] = -2 * taa.jitterY / rh;
      d.set(taa.scratch, VEL_INV_VIEW_PROJ);
      d.set(taa.prevViewProj, VEL_PREV_VIEW_PROJ);
      // The movers: where the frame drew (jittered), where each instance is and was (unjittered); last frame's tables
      // copied now, before this frame's upload (the renderer calls this before prepareDynamic).
      const glScene = scene as GlRenderScene, m = moversData;
      // The renderer's frame uniform is one array for the renderer's life: its u32 view is made once.
      if (frame !== f) { frame = f; frameU32 = new Uint32Array(f.buffer, f.byteOffset, f.length); }
      m.set(taa.viewProj, MV_JITTERED); m.set(camera.viewProj, MV_CURRENT); m.set(taa.prevViewProj, MV_PREVIOUS);
      m[MV_RECT] = rw; m[MV_RECT + 1] = rh;
      // A scene first seen here (TAA turned on after it loaded): its kinds are made after this frame.
      if (!seen.has(glScene)) askScene(glScene, true);
      if (!taa.viewScale) taa.snapshot(glScene);
    },

    encode(drawFbo, sceneFbo, scene, rw, rh) {
      fit(scene.width, scene.height);
      // The single-sample scene depth over the rendered rectangle (under MSAA the context picks the sample: gl/dof.ts).
      if (t.previousDepthFbo && t.valid && !taa.reset) {
        gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.depthFbo);
        gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, t.previousDepthFbo);
        gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      }
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, drawFbo);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, t.depthFbo);
      gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.DEPTH_BUFFER_BIT, gl.NEAREST);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
      gl.viewport(0, 0, rw, rh);
      // The camera's motion.
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.velocityFbo);
      gl.useProgram(velocityProgram);
      gl.bindBuffer(gl.UNIFORM_BUFFER, velocityParams.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, velocityData);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_TAA_BINDING, velocityParams.handle);
      bindUnit(0, t.depth!.handle, null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (moversScene !== null) drawMovers(moversScene, rw, rh);
      moversScene?.firstPerson?.velocity(drawMovers, moversData, rw, rh, t.velocity!);
      const up = taa.viewScale > 0 && taa.viewScale < 1;
      if (taa.viewScale) taaSource(resolveData, taa, rw, rh, up);
      if (up) {
        rw = scene.width; rh = scene.height;
      }
      gl.viewport(0, 0, rw, rh);
      // The resolve into the history to write, reading the other.
      const w = t.write, fresh = taa.reset || !t.valid || rw !== t.prevWidth || rh !== t.prevHeight;
      const u = resolveData;
      u[TP_RECT] = rw; u[TP_RECT + 1] = rh; u[TP_RECT + 2] = t.width; u[TP_RECT + 3] = t.height;
      u[TP_PREV] = t.prevWidth; u[TP_PREV + 1] = t.prevHeight;
      const blend = settings.taaBlend;
      u[TP_PREV + 2] = blend > 0 && blend <= 1 ? blend : 0.1;
      u[TP_PREV + 3] = fresh ? 1 : 0;
      (taa.scene as GlRenderScene | null)?.dynamic.sky?.lock(taa.reproject, taa.viewScale);
      u.set(taa.reproject, TP_REPROJECT);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.historyFbo[w]);
      gl.useProgram(resolveProgram);
      gl.bindBuffer(gl.UNIFORM_BUFFER, resolveParams.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, resolveData);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_TAA_BINDING, resolveParams.handle);
      // LINEAR for the upscaling resolve's filtered taps (taa.glsl.ts); texelFetch ignores it. RGBA16F and SRGB8_ALPHA8
      // filter in WebGL 2 without an extension.
      bindUnit(0, scene.color!.handle, sampler);
      bindUnit(1, t.depth!.handle, null);
      bindUnit(2, t.velocity!.handle, null);
      bindUnit(3, t.history[w === 0 ? 1 : 0]!.handle, sampler);
      bindUnit(4, (t.previousDepth ?? t.depth)!.handle, null);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // Back into the scene colour.
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.historyFbo[w]);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sceneFbo);
      gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      for (let unit = 4; unit >= 0; unit--) bindUnit(unit, null, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(null);
      t.write = w === 0 ? 1 : 0; t.valid = true; t.prevWidth = rw; t.prevHeight = rh;
      taa.reset = false;
      taa.frames++;
    },

    cut() { taa.reset = true; taa.record.invalidate('cut'); },

    async forScene(scene) {
      await Promise.all(askScene(scene as GlRenderScene, false));
    },

    releaseScene(scene) {
      if (taa.scene === scene) taa.scene = null;
      if (moversScene === scene) moversScene = null;
    },

    destroy(lost) {
      if (destroyed) return;
      destroyed = true;
      taa.scene = moversScene = null;
      free(lost);
      if (!lost) {
        gl.deleteFramebuffer(copyRead);
        gl.deleteFramebuffer(copyDraw);
      }
      dropCopies();
      release(mem, velocityParams);
      release(mem, resolveParams);
      release(mem, moversParams);
      leaveGlTaa(owner, programs, s, lost);
    },
  };
  return taa;
}
