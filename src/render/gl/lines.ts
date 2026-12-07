// The WebGL 2 side of 3D points and lines (lines.ts, shaders/gl/lines.glsl.ts): three programs (segments, round
// points, square points) linked while a scene with SceneOptions.lines loads, and per set its records in a buffer drawn
// through a vertex array (one record per instance, attribute divisor 1), its block (world matrix and size) in a
// uniform buffer bound at LINE_SET_BINDING, and the same handle as the WebGPU side (line-pass.ts LineSet). The draws come in the main pass
// after the opaque and masked surfaces and before the blended ones: opaque sets first, writing depth, then translucent
// ones, which test depth only. The frame block is the renderer's, bound at FRAME_BINDING.
//
// A set may name one of the scene's line hooks (SceneOptions.lineHooks; line-hooks.ts): it then draws with that hook's
// programs (gl/hooks.ts hookLineGlsl), linked with the others while the scene loads, and binds its hook block at
// GL_LINE_HOOK_BINDING besides its own. Sets without a hook draw with the line programs as they did.

import { fail } from '../../core/assert.ts';
import { dropProgram, finishPrograms, startProgram, type StartedProgram } from '../../gpu/gl.ts';
import { createGlBuffer, release, type GlBuffer, type GlOwner, type GpuMemory } from '../../gpu/resources.ts';
import { linesGlsl, type GlLineShape } from '../../../shaders/gl/lines.glsl.ts';
import { LineSetStruct } from '../bindings.ts';
import type { HookDef } from '../hooks.ts';
import { LINE_HOOK_FLOATS, lineHookBlock, setLineHookParam, setLineHookUser } from '../line-hooks.ts';
import type { LineSet, LineSetHook, LineSetOptions } from '../line-pass.ts';
import { createPackedLines, packLines, POINT_FLOATS, SEGMENT_FLOATS, type LinesDesc, type PackedLines } from '../lines.ts';
import { GL_LINE_HOOK_BLOCK, hookLineGlsl } from './hooks.ts';
import { FRAME_BINDING } from './programs.ts';

/** The uniform buffer binding of a set's block (the frame block is at FRAME_BINDING, the post block at 1). */
export const LINE_SET_BINDING = 2;
/**
 * The uniform buffer binding of a hooked set's hook block: past the screen hook's parameters (3) and the particles'
 * blocks (3 and 4), so no other block of the context shares it.
 */
export const GL_LINE_HOOK_BINDING = 5;

/** The programs of one text: each shape, and each taking the scene's fog (a scene with fog), else null. */
interface GlLinePrograms {
  readonly programs: Readonly<Record<GlLineShape, WebGLProgram>>;
  /** The same shapes taking the scene's fog (a scene with fog), else null: sets with LineSetOptions.fog draw with them. */
  readonly fogged: Readonly<Record<GlLineShape, WebGLProgram>> | null;
}

/** A line hook's programs (gl/hooks.ts hookLineGlsl). */
interface GlLineHook extends GlLinePrograms {
  readonly def: HookDef;
}

export interface GlLineRenderer extends GlLinePrograms {
  readonly owner: GlOwner;
  readonly mem: GpuMemory;
  /** The scene's line hooks by name (SceneOptions.lineHooks). */
  readonly hooked: ReadonlyMap<string, GlLineHook>;
  readonly sets: GlLineSet[];
  /** The handle the next set gets. */
  nextHandle: number;
}

interface GlLineSet extends LineSet {
  draw(opaquePass: boolean): number;
}

const SHAPES: readonly GlLineShape[] = ['segment', 'round', 'square'];

/** Programs a text: each shape, twice in a scene with fog (without it, then with it). */
const perText = (fog: boolean): number => SHAPES.length * (fog ? 2 : 1);

/**
 * Hands the line programs to the driver without waiting for them (gpu/gl.ts startProgram), so they compile with the
 * rest of a scene's programs; createGlLineRenderer finishes them. In order: the line text's three (six in a scene with
 * fog: each shape without and with it), then as many for each of `hooks` (SceneOptions.lineHooks; gl/hooks.ts
 * hookLineGlsl). `rangeCompressed`: the scene target is 8-bit (programs.ts GlPrograms.rangeCompressed), and the colours
 * are written in its range.
 */
export function startGlLinePrograms(
  gl: WebGL2RenderingContext, rangeCompressed = false, fog = false, display = false, hooks: readonly HookDef[] = [],
): StartedProgram[] {
  const started: StartedProgram[] = [];
  try {
    for (const hook of [null, ...hooks]) {
      for (const fogged of fog ? [false, true] : [false]) {
        for (const shape of SHAPES) {
          const { vertex, fragment } = linesGlsl(shape, rangeCompressed, fogged, display);
          const name = `lines ${hook === null ? '' : `hook ${hook.name} `}${shape}${fogged ? ' fog' : ''}`;
          started.push(startProgram(gl, name, hook === null ? vertex : hookLineGlsl(vertex, hook, shape), fragment));
        }
      }
    }
  } catch (error) {
    for (const s of started) dropProgram(gl, s);
    throw error;
  }
  return started;
}

/**
 * The line programs of a scene with SceneOptions.lines, made while it loads so no frame compiles them: the ones
 * startGlLinePrograms started with the same `fog` and `hooks` (finished here, and on a failure the rest are deleted),
 * else linked now.
 */
export function createGlLineRenderer(
  owner: GlOwner, mem: GpuMemory, rangeCompressed = false, fog = false, display = false, given?: readonly StartedProgram[],
  hooks: readonly HookDef[] = [],
): GlLineRenderer {
  const gl = owner.gl;
  const started = given ?? startGlLinePrograms(gl, rangeCompressed, fog, display, hooks);
  const per = perText(fog);
  if (started.length !== per * (1 + hooks.length)) {
    for (const s of started) dropProgram(gl, s);
    fail(`lines: ${started.length} line programs were started where ${per * (1 + hooks.length)} were expected`);
  }
  const done = finishPrograms(gl, started);
  for (const [i, program] of done.entries()) {
    gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, 'Frame'), FRAME_BINDING);
    gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, LineSetStruct.name), LINE_SET_BINDING);
    if (i >= per) gl.uniformBlockBinding(program, gl.getUniformBlockIndex(program, GL_LINE_HOOK_BLOCK), GL_LINE_HOOK_BINDING);
  }
  // Text t's programs start at t × per: its shapes, then (with fog) its fogged shapes.
  const shapes = (from: number) => ({ segment: done[from], round: done[from + 1], square: done[from + 2] });
  const text = (t: number): GlLinePrograms => ({ programs: shapes(t * per), fogged: fog ? shapes(t * per + SHAPES.length) : null });
  const hooked = new Map(hooks.map((def, k): [string, GlLineHook] => [def.name, { def, ...text(1 + k) }]));
  return { owner, mem, ...text(0), hooked, sets: [], nextHandle: 1 };
}

/** A set of points or lines; in a scene with fog it takes the fog unless LineSetOptions.fog is false. */
export function createGlLineSet(lr: GlLineRenderer, desc: LinesDesc, options: LineSetOptions = {}): LineSet {
  const gl = lr.owner.gl, label = options.label ?? `lines${lr.sets.length}`;
  const packed: PackedLines = packLines(desc, createPackedLines(), label);
  // A hooked set: its hook's programs, and a hook block of its own bound beside its block (line-pass.ts createLineSet).
  let hooked: GlLineHook | null = null, hookBlock: Float32Array | null = null;
  if (options.hook !== undefined) {
    if (options.pickable === true) fail(`${label}: a hooked set is not pickable: picking reads the description's positions, which the hook moves on the GPU`);
    hooked = lr.hooked.get(options.hook) ?? null;
    if (hooked === null) fail(`${label}: hook '${String(options.hook)}' is not one of the scene's line hooks (SceneOptions.lineHooks: ${[...lr.hooked.keys()].join(', ') || 'none'})`);
    hookBlock = lineHookBlock(hooked.def, options.user, options.hookParams, label);
  } else if (options.hookParams !== undefined || options.user !== undefined) {
    fail(`${label}: hookParams and user need a hook (LineSetOptions.hook)`);
  }
  const texts: GlLinePrograms = hooked ?? lr;
  const fogged = options.fog === false ? null : texts.fogged;
  const block = new Float32Array(LineSetStruct.size / 4);
  block.set(IDENTITY, 0);
  if (options.world !== undefined) setMatrix(block, options.world, label);
  block[16] = desc.size ?? 1;
  const uniform = createGlBuffer(lr.owner, lr.mem, `${label}.set`, LineSetStruct.size, gl.UNIFORM_BUFFER);
  gl.bindBuffer(gl.UNIFORM_BUFFER, uniform.handle);
  gl.bufferSubData(gl.UNIFORM_BUFFER, 0, block);
  let hookUniform: GlBuffer | null = null;
  if (hookBlock !== null) {
    hookUniform = createGlBuffer(lr.owner, lr.mem, `${label}.hook`, LINE_HOOK_FLOATS * 4, gl.UNIFORM_BUFFER);
    gl.bindBuffer(gl.UNIFORM_BUFFER, hookUniform.handle);
    gl.bufferSubData(gl.UNIFORM_BUFFER, 0, hookBlock);
  }
  const pointVao = gl.createVertexArray() ?? fail(`${label}: WebGL could not create a vertex array (context lost?)`);
  const segmentVao = gl.createVertexArray() ?? fail(`${label}: WebGL could not create a vertex array (context lost?)`);
  let points: GlBuffer | null = null, segments: GlBuffer | null = null;
  let opaque = true, alive = true, round = desc.kind !== 'points' || desc.round !== false, last = desc, version = 0;
  const world = block.subarray(0, 16);

  /** Points the vertex array at `buffer`: `attributes` vec4s per record, one record per instance. */
  const attach = (vao: WebGLVertexArrayObject, buffer: GlBuffer, attributes: number): void => {
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer.handle);
    for (let a = 0; a < attributes; a++) {
      gl.enableVertexAttribArray(a);
      gl.vertexAttribPointer(a, 4, gl.FLOAT, false, attributes * 16, a * 16);
      gl.vertexAttribDivisor(a, 1);
    }
    gl.bindVertexArray(null);
  };
  const upload = (): void => {
    const pb = packed.pointCount * POINT_FLOATS * 4, sb = packed.segmentCount * SEGMENT_FLOATS * 4;
    if (pb > (points?.size ?? 0)) {
      release(lr.mem, points);
      points = createGlBuffer(lr.owner, lr.mem, `${label}.points`, pb, gl.ARRAY_BUFFER);
      attach(pointVao, points, 2);
    }
    if (sb > (segments?.size ?? 0)) {
      release(lr.mem, segments);
      segments = createGlBuffer(lr.owner, lr.mem, `${label}.segments`, sb, gl.ARRAY_BUFFER);
      attach(segmentVao, segments, 4);
    }
    if (pb > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, points!.handle);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, packed.points, 0, packed.pointCount * POINT_FLOATS);
    }
    if (sb > 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, segments!.handle);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, packed.segments, 0, packed.segmentCount * SEGMENT_FLOATS);
    }
  };
  const shade = (d: LinesDesc): void => {
    opaque = (d.color === undefined || d.color[3] >= 1) && (d.colors == null || everyAlphaOne(d.colors));
  };
  shade(desc);
  upload();
  const hookControls: LineSetHook | null = hooked === null ? null : {
    name: hooked.def.name,
    setParam(name, x, y, z, w) {
      if (!alive) fail(`${label}.hook.setParam: the set was destroyed`);
      if (setLineHookParam(hooked!.def, hookBlock!, name, x, y, z, w, `${label}.hook.setParam`)) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, hookUniform!.handle);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, hookBlock!);
      }
    },
    setUser(a, b, c) {
      if (!alive) fail(`${label}.hook.setUser: the set was destroyed`);
      if (setLineHookUser(hookBlock!, a, b, c, `${label}.hook.setUser`)) {
        gl.bindBuffer(gl.UNIFORM_BUFFER, hookUniform!.handle);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, hookBlock!, 0, 4);
      }
    },
  };

  const set: GlLineSet = {
    label,
    handle: lr.nextHandle++,
    get desc() { return last; },
    world,
    get version() { return version; },
    pickable: options.pickable === true,
    hook: hookControls,
    get pointCount() { return packed.pointCount; },
    get segmentCount() { return packed.segmentCount; },
    visible: true,
    update(d) {
      if (!alive) fail(`${label}.update: the set was destroyed`);
      packLines(d, packed, label);
      last = d;
      version++;
      shade(d);
      round = d.kind !== 'points' || d.round !== false;
      block[16] = d.size ?? 1;
      gl.bindBuffer(gl.UNIFORM_BUFFER, uniform.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, block);
      upload();
    },
    setWorld(m) {
      if (!alive) fail(`${label}.setWorld: the set was destroyed`);
      setMatrix(block, m, label);
      gl.bindBuffer(gl.UNIFORM_BUFFER, uniform.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, block, 0, 16);
    },
    destroy() {
      if (!alive) return;
      alive = false;
      release(lr.mem, points);
      release(lr.mem, segments);
      release(lr.mem, uniform);
      release(lr.mem, hookUniform);
      if (!lr.owner.lost) {
        gl.deleteVertexArray(pointVao);
        gl.deleteVertexArray(segmentVao);
      }
      const i = lr.sets.indexOf(set);
      if (i >= 0) lr.sets.splice(i, 1);
    },
    draw(opaquePass) {
      if (!set.visible || opaque !== opaquePass) return 0;
      let draws = 0;
      gl.bindBufferBase(gl.UNIFORM_BUFFER, LINE_SET_BINDING, uniform.handle);
      if (hookUniform !== null) gl.bindBufferBase(gl.UNIFORM_BUFFER, GL_LINE_HOOK_BINDING, hookUniform.handle);
      const programs = fogged ?? texts.programs;
      if (packed.segmentCount > 0) {
        gl.useProgram(programs.segment);
        gl.bindVertexArray(segmentVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, packed.segmentCount);
        draws++;
      }
      if (packed.pointCount > 0) {
        gl.useProgram(round ? programs.round : programs.square);
        gl.bindVertexArray(pointVao);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, packed.pointCount);
        draws++;
      }
      return draws;
    },
  };
  lr.sets.push(set);
  return set;
}

/** Which sets a call draws: every one, or the opaque or the translucent ones alone (a split main pass, line-pass.ts). */
export type GlLinePhase = 'all' | 'opaque' | 'translucent';

/**
 * Draws the visible sets of `phase`: opaque ones (depth written), then translucent ones (depth tested only), premultiplied
 * over what is there. Expects the frame block bound at FRAME_BINDING and the scene's depth test (GEQUAL) on; leaves
 * blending off, depth writes on and no vertex array bound. Allocation-free.
 */
export function encodeGlLines(lr: GlLineRenderer, phase: GlLinePhase = 'all'): number {
  if (lr.sets.length === 0) return 0;
  const gl = lr.owner.gl;
  gl.enable(gl.BLEND);
  gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  let draws = 0;
  for (let k = phase === 'translucent' ? 1 : 0, end = phase === 'opaque' ? 1 : 2; k < end; k++) {
    gl.depthMask(k === 0);
    for (let i = 0; i < lr.sets.length; i++) draws += (lr.sets[i] as GlLineSet).draw(k === 0);
  }
  gl.disable(gl.BLEND);
  gl.depthMask(true);
  gl.bindVertexArray(null);
  return draws;
}

/** Frees every set and the programs (lost: the context is gone, nothing to delete). */
export function destroyGlLineRenderer(lr: GlLineRenderer): void {
  while (lr.sets.length > 0) lr.sets[lr.sets.length - 1].destroy();
  if (lr.owner.lost) return;
  for (const t of [lr, ...lr.hooked.values()]) {
    for (const shape of SHAPES) {
      lr.owner.gl.deleteProgram(t.programs[shape]);
      if (t.fogged !== null) lr.owner.gl.deleteProgram(t.fogged[shape]);
    }
  }
}

const IDENTITY = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

function setMatrix(block: Float32Array, m: ArrayLike<number>, label: string): void {
  if (m === null || typeof m !== 'object' || m.length !== 16) fail(`${label}: world must be a 4 × 4 matrix of 16 numbers`);
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(m[i])) fail(`${label}: world[${i}] is ${m[i]}, not a finite number`);
    block[i] = m[i];
  }
}

function everyAlphaOne(colors: ArrayLike<number>): boolean {
  for (let i = 3; i < colors.length; i += 4) if (!(colors[i] >= 1)) return false;
  return true;
}
