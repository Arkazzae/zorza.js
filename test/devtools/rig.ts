// An engine over the fake WebGPU device or the fake WebGL 2 context, with an animation-frame queue the test steps, for
// the devtools tests that run a loop or need the state queries a recorder makes.
import assert from 'node:assert/strict';
import { createEngine, lookAt, type Camera, type Engine } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas, type FakeGl } from '../gpu/fake-gl.ts';
import { installFakeWebGpu, type FakeWebGpu } from '../render/fakes.ts';

export type Backend = 'webgpu' | 'webgl2';
export const BACKENDS = ['webgpu', 'webgl2'] as const;

export interface Rig {
  readonly engine: Engine;
  readonly camera: Camera;
  readonly fake: FakeWebGpu | null;
  readonly gl: WebGL2RenderingContext | null;
  /** Every call made on the fake context, by name. */
  readonly glCalls: FakeGl['calls'] | null;
  /** Runs the queued animation callbacks and what they queued to run after them. */
  step(): Promise<void>;
  /** The timestamp of the next frame, 16 ms after the last. */
  now(): number;
}

type Call = (...args: unknown[]) => unknown;

/**
 * Answers the state queries a diagnostic view makes on the fake context from the calls made on it: the program, the
 * draw framebuffer and the viewport.
 */
function answerState(gl: WebGL2RenderingContext): void {
  const set = gl as unknown as Record<string, Call>;
  let program: unknown = null, fbo: unknown = null, box = new Int32Array(4);
  const after = (name: string, note: (...a: unknown[]) => void): void => {
    const original = set[name];
    set[name] = (...a) => { note(...a); return original(...a); };
  };
  after('useProgram', (p) => { program = p; });
  after('bindFramebuffer', (target, next) => { if (target !== gl.READ_FRAMEBUFFER) fbo = next; });
  after('viewport', (x, y, w, h) => { box = new Int32Array([x, y, w, h] as number[]); });
  // Own properties, so that a recorder can wrap them as it does a real context's prototype methods.
  for (const name of ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced']) after(name, () => {});
  // The sources of each program, which a view reads to tell the engine's passes apart.
  const types = new Map<unknown, unknown>(), sources = new Map<unknown, unknown>(), attached = new Map<unknown, unknown[]>();
  const createShader = set.createShader;
  set.createShader = (type) => { const shader = createShader(type); types.set(shader, type); return shader; };
  after('shaderSource', (shader, source) => { sources.set(shader, source); });
  after('attachShader', (p, shader) => { attached.set(p, [...attached.get(p) ?? [], shader]); });
  after('linkProgram', () => {});
  set.isProgram = () => true;
  // The fake reflects no attribute, uniform or block of a program.
  const programParameter = set.getProgramParameter;
  set.getProgramParameter = (p, name) => (name === gl.ACTIVE_ATTRIBUTES || name === gl.ACTIVE_UNIFORMS || name === gl.ACTIVE_UNIFORM_BLOCKS
    ? 0 : programParameter(p, name));
  set.getAttachedShaders = (p) => attached.get(p) ?? [];
  set.getShaderSource = (shader) => sources.get(shader);
  const shaderParameter = set.getShaderParameter;
  set.getShaderParameter = (shader, name) => (name === gl.SHADER_TYPE ? types.get(shader) : shaderParameter(shader, name));
  const parameter = set.getParameter;
  set.getParameter = (p) => (p === gl.CURRENT_PROGRAM ? program : p === gl.DRAW_FRAMEBUFFER_BINDING ? fbo : p === gl.VIEWPORT ? box : parameter(p));
}

export async function rig(backend: Backend, run: (r: Rig) => Promise<void>, options: { timestamps?: boolean } = {}): Promise<void> {
  const fake = backend === 'webgpu' ? installFakeWebGpu(options) : null;
  const fakeGl = fake ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const gl = fakeGl?.gl ?? null;
  const frames: ((now: number) => void)[] = [];
  const g = globalThis as unknown as Record<string, unknown>;
  if (gl) {
    answerState(gl);
    g.requestAnimationFrame = (fn: (now: number) => void) => frames.push(fn);
    g.cancelAnimationFrame = () => { frames.length = 0; };
  }
  let clock = 0;
  const now = (): number => (clock += 16);
  try {
    const engine = await createEngine(fake ? fake.canvas : new FakeCanvas(gl!, 64, 48).canvas,
      { backend, tier: 'high', fixedDt: 1 / 60, onError: m => assert.fail(m) });
    const camera = engine.createCamera();
    lookAt(camera, 0, 0, 20, 0, 0, 0);
    await run({
      engine, camera, fake, gl, now,
      glCalls: fakeGl?.calls ?? null,
      async step() {
        if (fake) fake.stepFrame(now());
        else for (const fn of frames.splice(0)) fn(now());
        await new Promise(resolve => setTimeout(resolve, 0));
      },
    });
    engine.destroy();
    assert.deepEqual(fake?.misuse ?? [], []);
  } finally {
    fake?.restore();
    if (gl) {
      delete g.requestAnimationFrame;
      delete g.cancelAnimationFrame;
    }
  }
}

/**
 * Listens to a promise from the start, so that its rejection has a handler, and gives a call that tells its state once
 * the pending tasks have run: a request left open fails a test instead of hanging it.
 */
export function outcome(promise: Promise<unknown>): () => Promise<string> {
  let state = 'open';
  promise.then(() => { state = 'resolved'; }, (error: Error) => { state = error.message; });
  return async () => {
    for (let i = 0; i < 5; i++) await new Promise(resolve => setTimeout(resolve, 2));
    return state;
  };
}
