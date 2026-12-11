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
// History starts afresh as on WebGPU: the first frame, another scene, camera, projection or render rectangle, a cut,
// and a return after it was off (its targets and table copies are freed while off). Per frame nothing is allocated.

import { linkProgram } from '../../gpu/gl.ts';
import { createGlBuffer, createGlTexture, release, type GlBuffer, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import { OUTPUT_VERTEX_GLSL } from '../../../shaders/gl/output.glsl.ts';
import { TAA_FRAGMENT_GLSL, TAA_GL_SAMPLERS } from '../../../shaders/gl/taa.glsl.ts';
import { TAA_VELOCITY_FLOATS, TAA_VELOCITY_FRAGMENT_GLSL, TAA_VELOCITY_GL_SAMPLERS } from '../../../shaders/gl/taa-velocity.glsl.ts';
import {
  MOVER_MORPH, MOVER_SKINNED, MOVER_STRETCH, TAA_MOVERS_FLOATS, TAA_MOVERS_FRAGMENT_GLSL, TAA_MOVERS_HOOK_ANCHOR, TAA_MOVERS_MAIN_ANCHOR,
  taaMoversVertexGlsl, UNIT_PREV_BLOCKS, UNIT_PREV_JOINTS, UNIT_PREV_TRANSFORMS,
} from '../../../shaders/gl/taa-movers.glsl.ts';
import { UNIT_MATERIALS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS } from '../../../shaders/gl/forward.glsl.ts';
import { glHookTools } from '../hook-tools.ts';
import type { HookDef } from '../hooks.ts';
import { D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, DRAW_FIELDS } from '../draw-list.ts';
import { STORE_ORDER, STORE_RECORDS, STORE_TRANSFORMS } from '../dynamic-draws.ts';
import { I_TRANSFORM, INSTANCE_FLOATS } from '../instance-layout.ts';
import { FEATURE_STRETCH } from '../materials.ts';
import type { GlPrograms } from './programs.ts';
import { bindVao, pointVao, type GlRenderScene } from './scene.ts';
import type { Camera } from '../../scene/camera.ts';
import { F_COUNTS, F_INV_VIEW_PROJ, F_PROJ, F_SHADOW_ATLAS, F_TIME, F_VIEW_PROJ } from '../frame-uniforms.ts';
import type { PostSettings } from '../post-settings.ts';
import type { Stats } from '../stats.ts';
import { TAA_PARAMS, taaBeginFrame, taaEndFrame, type TaaClock } from '../taa-math.ts';

/** What encode reads of the renderer's scene targets (gl/renderer.ts Targets). */
export interface GlSceneTargets {
  readonly width: number;
  readonly height: number;
  readonly color: GlTexture | null;
}

/** The uniform block binding both passes use in turn (gl/programs.ts: frame 0, post 1; lines 2 and 5; screen 3). */
export const GL_TAA_BINDING = 6;

/** The loaded TAA: its clock (taa-math.ts), programs, uniforms and targets, and what the renderer calls each frame. */
export interface GlTaa extends TaaClock {
  /** Before the frame uniform's upload: the jitter into `f` and the stats, or (`on` false) zero stats and, turned off, its targets freed. */
  begin(scene: object, camera: Camera, rw: number, rh: number, f: Float32Array, st: Stats['taa'], on: boolean): void;
  /**
   * After the main pass's resolve: the depth copy from `drawFbo` (the main pass's, with its depth), the velocity, the
   * resolve of the scene colour (`scene.color`, attached to `sceneFbo`) and the copy back into it, over the rendered
   * `rw` × `rh` of the scene targets (allocated at `scene.width` × `scene.height`). Expects the empty vertex array bound
   * and blending off; leaves no framebuffer or program bound and texture unit 0 active.
   */
  encode(drawFbo: WebGLFramebuffer, sceneFbo: WebGLFramebuffer, scene: GlSceneTargets, rw: number, rh: number): void;
  /** Engine.cut: the next frame starts afresh. */
  cut(): void;
  /** Links the movers' programs a new scene's dynamic set draws besides the plain ones (gl/renderer.ts createScene). */
  forScene(scene: object): void;
  /** Deletes its programs, sampler, framebuffers and targets (`lost`: the context is gone, so only the memory counts). */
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
  /** The velocity over the depth copy: where the movers draw, depth-tested. */
  moversFbo: WebGLFramebuffer | null;
  /** The history to write next; whether the other holds a resolved frame, and that frame's rectangle. */
  write: 0 | 1;
  valid: boolean;
  prevWidth: number;
  prevHeight: number;
}

/** Links the programs and makes the uniforms (load time: the first scene or frame with TAA on). */
export function createGlTaa(owner: GlOwner, mem: GpuMemory, settings: PostSettings, programs: GlPrograms): GlTaa {
  const gl = owner.gl;
  const link = (label: string, fragment: string, block: string, samplers: readonly string[]): WebGLProgram => {
    const program = linkProgram(gl, label, OUTPUT_VERTEX_GLSL, fragment);
    gl.useProgram(program);
    samplers.forEach((name, unit) => gl.uniform1i(gl.getUniformLocation(program, name), unit));
    gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, block), GL_TAA_BINDING);
    return program;
  };
  const made: WebGLProgram[] = [];
  let velocityProgram: WebGLProgram | null = null;
  try {
    velocityProgram = link('taa velocity', TAA_VELOCITY_FRAGMENT_GLSL, 'VelocityParams', TAA_VELOCITY_GL_SAMPLERS);
    made.push(velocityProgram);
    const resolveProgram = link('taa resolve', TAA_FRAGMENT_GLSL, 'TaaParams', TAA_GL_SAMPLERS);
    made.push(resolveProgram);
    const moverPrograms: (MoverProgram | null)[] = [null, null, null, null, null, null, null, null];
    for (const kind of [0, MOVER_SKINNED]) {
      const p = linkMover(gl, programs, kind);
      made.push(p.program);
      moverPrograms[kind] = p;
    }
    // Its velocity, resolve and plain movers' programs (stats.pipelines); a scene's other kinds count as they link.
    programs.linked += 4;
    gl.useProgram(null);
    const sampler = gl.createSampler();
    if (sampler === null) throw new Error('WebGL could not create the TAA history sampler (context lost?)');
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    const velocityParams = createGlBuffer(owner, mem, 'taa velocity params', TAA_VELOCITY_FLOATS * 4, gl.UNIFORM_BUFFER);
    const resolveParams = createGlBuffer(owner, mem, 'taa params', TAA_PARAMS.size, gl.UNIFORM_BUFFER);
    const moversParams = createGlBuffer(owner, mem, 'taa movers view', TAA_MOVERS_FLOATS * 4, gl.UNIFORM_BUFFER);
    return buildGlTaa(owner, mem, settings, programs, velocityProgram, resolveProgram, moverPrograms, sampler, velocityParams, resolveParams, moversParams);
  } catch (error) {
    for (const p of made) gl.deleteProgram(p);
    gl.useProgram(null);
    throw error;
  }
}

/** A movers' program (MOVER_* kind) and its per-draw uniforms. */
interface MoverProgram {
  readonly program: WebGLProgram;
  readonly firstInstance: WebGLUniformLocation | null;
  /** A morph kind's base vertex (morph.glsl.ts), else null. */
  readonly baseVertex: WebGLUniformLocation | null;
  /** The stretch region's first texel, where a hook reads instance fields (gl/hooks.ts INSTANCE_BLOCK), else null. */
  readonly stretchBase: WebGLUniformLocation | null;
}

/**
 * Links the movers' program of `kind`, or of a layout's draws with `hook`'s vertex function (gl/hooks.ts
 * hookMoversGlsl): the forward's tables at units 0–3, its material table and morph tables, the copies at 5–7.
 */
function linkMover(gl: WebGL2RenderingContext, programs: GlPrograms, kind: number, hook: HookDef | null = null): MoverProgram {
  const layout = kind & MOVER_SKINNED;
  const label = `taa movers ${layout === 1 ? 'skinned' : 'static'}${kind & MOVER_STRETCH ? ' stretch' : ''}${kind & MOVER_MORPH ? ' morph' : ''}${hook !== null ? ` hook ${hook.name}` : ''}`;
  const text = taaMoversVertexGlsl(kind, programs.layouts[layout].glsl);
  const vertex = hook !== null ? glHookTools().gl.hookMoversGlsl(text, hook, TAA_MOVERS_MAIN_ANCHOR, TAA_MOVERS_HOOK_ANCHOR) : text;
  const program = linkProgram(gl, label, vertex, TAA_MOVERS_FRAGMENT_GLSL);
  gl.useProgram(program);
  const units: Record<string, number> = {
    instances: 0, transforms: 1, drawOrder: 2, joints: 3, prevTransforms: UNIT_PREV_TRANSFORMS, prevJoints: UNIT_PREV_JOINTS,
    morphDeltas: UNIT_MORPH_DELTAS, morphBlocks: UNIT_MORPH_BLOCKS, prevBlocks: UNIT_PREV_BLOCKS, materials: UNIT_MATERIALS,
  };
  for (const [name, unit] of Object.entries(units)) {
    const at = gl.getUniformLocation(program, name);
    if (at !== null) gl.uniform1i(at, unit);
  }
  gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'MoversView'), GL_TAA_BINDING);
  return {
    program, firstInstance: gl.getUniformLocation(program, 'firstInstance'),
    baseVertex: kind & MOVER_MORPH ? gl.getUniformLocation(program, 'baseVertex') : null,
    stretchBase: hook !== null && hook.instance.length > 0 ? gl.getUniformLocation(program, 'stretchBase') : null,
  };
}

function buildGlTaa(
  owner: GlOwner, mem: GpuMemory, settings: PostSettings, programs: GlPrograms, velocityProgram: WebGLProgram, resolveProgram: WebGLProgram,
  moverPrograms: (MoverProgram | null)[], sampler: WebGLSampler, velocityParams: GlBuffer, resolveParams: GlBuffer, moversParams: GlBuffer,
): GlTaa {
  const gl = owner.gl;
  const velocityData = new Float32Array(TAA_VELOCITY_FLOATS), resolveData = new Float32Array(TAA_PARAMS.size >> 2);
  const moversData = new Float32Array(TAA_MOVERS_FLOATS);
  // Last frame's transform, joint and morph block tables (copies taken before this frame's upload), where the transforms
  // copy's stretch region starts (-1: unknown), and the framebuffers the copy reads and writes through.
  const prev: { transforms: GlTexture | null; joints: GlTexture | null; blocks: GlTexture | null; stretchBase: number } = {
    transforms: null, joints: null, blocks: null, stretchBase: -1,
  };
  /** The program of a kind, linked the first time a frame draws it when no scene asked for it as it loaded (forScene). */
  const mover = (kind: number): MoverProgram => {
    let p = moverPrograms[kind];
    if (p === null) {
      p = moverPrograms[kind] = linkMover(gl, programs, kind);
      programs.linked++;
    }
    return p;
  };
  /** The programs of vertex-hooked draws, by hook id × 2 + layout, linked as a scene that draws them loads (forScene). */
  const hookPrograms = new Map<number, MoverProgram>();
  const hooked = (hook: HookDef, layout: number): MoverProgram => {
    const key = hook.id * 2 + layout;
    let p = hookPrograms.get(key);
    if (p === undefined) {
      p = linkMover(gl, programs, layout, hook);
      hookPrograms.set(key, p);
      programs.linked++;
    }
    return p;
  };
  /** The frame uniform's data (begin): the time and strides a vertex hook reads, written by the time the movers draw. */
  let frame: Float32Array | null = null;
  /** The same words as integers: the material count (counts.w) is a u32 the renderer writes through its u32 view. */
  let frameU32: Uint32Array | null = null;
  /** Frees the table copies (TAA turned off, or destroyed). */
  const dropCopies = (): void => {
    release(mem, prev.transforms); release(mem, prev.joints); release(mem, prev.blocks);
    prev.transforms = prev.joints = prev.blocks = null;
    prev.stretchBase = -1;
  };
  const copyRead = gl.createFramebuffer(), copyDraw = gl.createFramebuffer();
  /** The scene this frame's movers draw (begin): its dynamic list as the main pass drew it. */
  let moversScene: GlRenderScene | null = null;
  const t: Targets = {
    width: 0, height: 0, history: [null, null], historyFbo: [null, null], velocity: null, velocityFbo: null, depth: null, depthFbo: null,
    moversFbo: null, write: 0, valid: false, prevWidth: 0, prevHeight: 0,
  };

  /** A texture of the allocated size with a framebuffer that writes it (`attachment`). */
  const target = (label: string, internalFormat: GLenum, bytes: number, attachment: GLenum, filter: GLenum): [GlTexture, WebGLFramebuffer] => {
    const tex = createGlTexture(owner, mem, { label, width: t.width, height: t.height, internalFormat, bytesPerTexel: bytes }, 'target');
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
    const fbo = gl.createFramebuffer();
    if (fbo === null) throw new Error('WebGL could not create a TAA framebuffer (context lost?)');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, attachment, gl.TEXTURE_2D, tex.handle, 0);
    return [tex, fbo];
  };

  /** Frees the targets: the next frame that resolves starts afresh. */
  const free = (lost: boolean): void => {
    if (!lost) for (const f of [...t.historyFbo, t.velocityFbo, t.depthFbo, t.moversFbo]) if (f !== null) gl.deleteFramebuffer(f);
    for (const x of [...t.history, t.velocity, t.depth]) release(mem, x);
    t.history = [null, null]; t.historyFbo = [null, null]; t.velocity = null; t.velocityFbo = null; t.depth = null; t.depthFbo = null;
    t.moversFbo = null;
    t.width = 0; t.height = 0; t.valid = false;
  };

  /** Allocates the targets at the scene target's allocated size, on the first frame and after a resize. */
  const fit = (width: number, height: number): void => {
    if (t.width === width && t.height === height && t.history[0] !== null) return;
    free(owner.lost);
    t.width = width; t.height = height;
    const [h0, f0] = target('taa history 0', gl.RGBA16F, 8, gl.COLOR_ATTACHMENT0, gl.LINEAR);
    const [h1, f1] = target('taa history 1', gl.RGBA16F, 8, gl.COLOR_ATTACHMENT0, gl.LINEAR);
    t.history = [h0, h1]; t.historyFbo = [f0, f1];
    [t.velocity, t.velocityFbo] = target('taa velocity', gl.RG16F, 4, gl.COLOR_ATTACHMENT0, gl.NEAREST);
    // Depth is not filterable: read with texelFetch, and NEAREST so the texture is complete.
    [t.depth, t.depthFbo] = target('taa scene depth', gl.DEPTH_COMPONENT32F, 4, gl.DEPTH_ATTACHMENT, gl.NEAREST);
    t.moversFbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.moversFbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.velocity.handle, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.TEXTURE_2D, t.depth.handle, 0);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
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
   * The moving instances' velocity over the camera's: the dynamic solids as this frame drew them, each kind (MOVER_*)
   * with its program and a vertex-hooked material's draws with their hook's (the invalid velocity over what they
   * cover), depth-tested against the depth copy without writing it, a small offset towards the eye letting a mover
   * through over its own depth. The WebGL 2 set holds the statics too (gl/scene.ts): a run of statics only (a merged
   * chunk, an instanced static's) moves with the camera and is skipped, as the WebGPU static world never enters this
   * pass, unless a vertex hook moves it. One that shares a run with the game's instances draws with them.
   */
  const drawMovers = (scene: GlRenderScene, rw: number, rh: number): void => {
    const dyn = scene.dynamic, end = dyn.glassStart, m = moversData;
    // The stretch region's first texel now (after this frame's upload), and in next frame's copy.
    m[54] = dyn.capacity * 2;
    const stretchBase = m[54];
    // A vertex hook's time, material stride and instance fields' stride (the forward's frame.time.x, counts.w, shadowAtlas.z),
    // as floats: the shader reads uint(mv.hook.y). counts.w is a u32 word, so it is read as one and stored as its value.
    if (frame !== null && frameU32 !== null) { m[60] = frame[F_TIME]; m[61] = frameU32[F_COUNTS + 3]; m[62] = frame[F_SHADOW_ATLAS + 2]; }
    if (end <= 0 || prev.transforms === null || prev.joints === null) { prev.stretchBase = stretchBase; return; }
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.moversFbo);
    gl.viewport(0, 0, rw, rh);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GEQUAL);
    gl.depthMask(false);
    gl.enable(gl.POLYGON_OFFSET_FILL);
    gl.polygonOffset(1, 64);
    gl.bindBuffer(gl.UNIFORM_BUFFER, moversParams.handle);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, m);
    gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_TAA_BINDING, moversParams.handle);
    prev.stretchBase = stretchBase;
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
    const order = dyn.drawOrder, u32 = dyn.recordsU32, statics = dyn.staticSlot;
    let vaoKey = -1, first = -1, base = -1, p: MoverProgram | null = null;
    for (let i = 0; i < end; i++) {
      const o = i * DRAW_FIELDS, geo = d[o + D_GEOMETRY], fi = d[o + D_FIRST_INSTANCE], n = d[o + D_INSTANCE_COUNT];
      const morph = g.morph[geo] !== 0, l = g.layout[geo], f = g.indexFormat[geo], hook = variants[d[o + D_PIPELINE]].hook;
      // A hook that only shades draws as a plain mover; one that moves vertices with its program, its attributes' stream.
      const moves = hook !== null && hook.vertex, stream = moves ? scene.hookSlot[hook.id] : 0;
      // Without last frame's blocks (no morph tables) a morph draw keeps the camera's motion.
      if (morph && prev.blocks === null) continue;
      if (!moves) {
        let j = fi;
        while (j < fi + n && statics[u32[order[j] * INSTANCE_FLOATS + I_TRANSFORM]] !== 0) j++;
        if (j === fi + n) continue;
      }
      const q = moves ? hooked(hook, l)
        : mover((l === 1 ? MOVER_SKINNED : 0) | ((g.features[geo] & FEATURE_STRETCH) !== 0 ? MOVER_STRETCH : 0) | (morph ? MOVER_MORPH : 0));
      if (q !== p) {
        p = q; gl.useProgram(q.program); first = -1; base = -1;
        if (q.stretchBase !== null) gl.uniform1ui(q.stretchBase, stretchBase);
      }
      // gl/scene.ts bindVao's key: one vertex array per stream, layout and index format.
      const k = (stream * 2 + l) * 2 + f;
      if (k !== vaoKey) vaoKey = bindVao(scene, gl, layouts, l, f, stream);
      const b = g.baseVertex[geo];
      if (scene.vaoBase[k] !== b) { pointVao(scene, gl, layouts, l, b, stream); scene.vaoBase[k] = b; }
      // A morph program reads the base too: gl_VertexID + baseVertex is WebGPU's vertex_index (morph.glsl.ts).
      if (p!.baseVertex !== null && b !== base) { base = b; gl.uniform1i(p!.baseVertex, b); }
      if (fi !== first) { first = fi; gl.uniform1ui(p!.firstInstance, fi); }
      gl.drawElementsInstanced(gl.TRIANGLES, g.indexCount[geo], f === 0 ? gl.UNSIGNED_SHORT : gl.UNSIGNED_INT, g.firstIndex[geo] * (f === 0 ? 2 : 4), n);
    }
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.DEPTH_TEST);
    gl.depthMask(true);
    for (const u of [UNIT_PREV_BLOCKS, UNIT_MORPH_BLOCKS, UNIT_MORPH_DELTAS, UNIT_PREV_JOINTS, UNIT_PREV_TRANSFORMS, UNIT_MATERIALS]) bindUnit(u, null, null);
  };

  const bindUnit = (unit: number, texture: WebGLTexture | null, s: WebGLSampler | null): void => {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.bindSampler(unit, s);
  };

  const taa: GlTaa = {
    frames: 0, reset: true, scene: null, camera: null, ortho: false, renderWidth: 0, renderHeight: 0,
    jitter: new Float32Array(2), jitterX: 0, jitterY: 0,
    proj: new Float32Array(16), viewProj: new Float32Array(16), invViewProj: new Float32Array(16),
    scratch: new Float32Array(16), prevViewProj: new Float32Array(16), reproject: new Float32Array(16),

    begin(scene, camera, rw, rh, f, st, on) {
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
      taaBeginFrame(taa, scene, camera, rw, rh);
      f.set(taa.viewProj, F_VIEW_PROJ);
      f.set(taa.proj, F_PROJ);
      f.set(taa.invViewProj, F_INV_VIEW_PROJ);
      st.historyFrames = taa.frames; st.jitterX = taa.jitterX; st.jitterY = taa.jitterY;
      // The velocity pass: the rectangle, the jitter in NDC, this frame's unjittered inverse and last frame's view-projection.
      const d = velocityData;
      d[0] = rw; d[1] = rh; d[2] = 2 * taa.jitterX / rw; d[3] = -2 * taa.jitterY / rh;
      d.set(taa.scratch, 4);
      d.set(taa.prevViewProj, 20);
      // The movers: where the frame drew (jittered), where each instance is and was (unjittered); last frame's tables
      // copied now, before this frame's upload (the renderer calls this before prepareDynamic).
      const glScene = scene as GlRenderScene, m = moversData;
      // The renderer's frame uniform is one array for the renderer's life: its u32 view is made once.
      if (frame !== f) { frame = f; frameU32 = new Uint32Array(f.buffer, f.byteOffset, f.length); }
      m.set(taa.viewProj, 0); m.set(camera.viewProj, 16); m.set(taa.prevViewProj, 32);
      m[48] = rw; m[49] = rh;
      // A scene first seen here (TAA turned on after it loaded): its kinds link now.
      if (glScene !== moversScene) taa.forScene(glScene);
      const transforms = glScene.dynamic.stores.tables[STORE_TRANSFORMS].texture, joints = glScene.jointTable.texture;
      prev.transforms = snapshot(transforms, prev.transforms, 'taa previous transforms');
      prev.joints = snapshot(joints, prev.joints, 'taa previous joints');
      m[52] = transforms.width * transforms.height; m[53] = joints.width * joints.height;
      // The copy's stretch region: where last frame's upload left it, unknown for another scene.
      m[55] = glScene === moversScene ? prev.stretchBase : -1;
      const blocks = glScene.morph === null ? null : glScene.morph.blocks.texture;
      if (blocks !== null) prev.blocks = snapshot(blocks, prev.blocks, 'taa previous morph blocks', gl.RGBA32UI);
      m[56] = blocks === null ? 0 : blocks.width * blocks.height;
      moversScene = glScene;
      taaEndFrame(taa, camera);
    },

    encode(drawFbo, sceneFbo, scene, rw, rh) {
      fit(scene.width, scene.height);
      // The single-sample scene depth over the rendered rectangle (under MSAA the context picks the sample: gl/dof.ts).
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
      gl.viewport(0, 0, rw, rh);
      // The resolve into the history to write, reading the other.
      const w = t.write, fresh = taa.reset || !t.valid || rw !== t.prevWidth || rh !== t.prevHeight;
      const u = resolveData;
      u[0] = rw; u[1] = rh; u[2] = t.width; u[3] = t.height; u[4] = t.prevWidth; u[5] = t.prevHeight;
      const blend = settings.taaBlend;
      u[6] = blend > 0 && blend <= 1 ? blend : 0.1;
      u[7] = fresh ? 1 : 0;
      u.set(taa.reproject, 8);
      gl.bindFramebuffer(gl.FRAMEBUFFER, t.historyFbo[w]);
      gl.useProgram(resolveProgram);
      gl.bindBuffer(gl.UNIFORM_BUFFER, resolveParams.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, resolveData);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_TAA_BINDING, resolveParams.handle);
      bindUnit(0, scene.color!.handle, null);
      bindUnit(1, t.depth!.handle, null);
      bindUnit(2, t.velocity!.handle, null);
      bindUnit(3, t.history[w === 0 ? 1 : 0]!.handle, sampler);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      // Back into the scene colour.
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, t.historyFbo[w]);
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, sceneFbo);
      gl.blitFramebuffer(0, 0, rw, rh, 0, 0, rw, rh, gl.COLOR_BUFFER_BIT, gl.NEAREST);
      for (let unit = 3; unit >= 0; unit--) bindUnit(unit, null, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.useProgram(null);
      t.write = w === 0 ? 1 : 0; t.valid = true; t.prevWidth = rw; t.prevHeight = rh;
      taa.reset = false;
      taa.frames++;
    },

    cut() { taa.reset = true; },

    forScene(scene) {
      const s = scene as GlRenderScene, dyn = s.dynamic;
      for (const k of [MOVER_STRETCH, MOVER_MORPH, MOVER_MORPH | MOVER_STRETCH]) {
        if (((k & MOVER_STRETCH) !== 0 && dyn.st === null) || ((k & MOVER_MORPH) !== 0 && dyn.morph === null)) continue;
        mover(k); mover(k | MOVER_SKINNED);
      }
      // The scene's vertex-hooked variants, each layout they draw.
      for (const v of s.variants) if (v !== undefined && v.hook !== null && v.hook.vertex) hooked(v.hook, v.layout);
      gl.useProgram(null);
    },

    destroy(lost) {
      free(lost);
      if (!lost) {
        gl.deleteProgram(velocityProgram);
        gl.deleteProgram(resolveProgram);
        gl.deleteSampler(sampler);
      }
      if (!lost) {
        for (const p of [...moverPrograms, ...hookPrograms.values()]) if (p !== null) gl.deleteProgram(p.program);
        gl.deleteFramebuffer(copyRead);
        gl.deleteFramebuffer(copyDraw);
      }
      dropCopies();
      release(mem, velocityParams);
      release(mem, resolveParams);
      release(mem, moversParams);
    },
  };
  return taa;
}
