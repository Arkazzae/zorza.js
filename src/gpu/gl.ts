// The WebGL 2 context of the compatibility backend: the counterpart of gpu.ts.
// createGl binds the caller's canvas to a webgl2 context, reads what it offers and routes context loss into the
// engine's error channel. Constants come from the context instance, never from a global, so Node can import this.
// Only WebGL 2 code imports it: the renderers' modules hand createGl and destroyGl to backend.ts openBackend, so it
// arrives with the renderer and a WebGPU start never downloads it. Asking the canvas for its context is gl-context.ts.

import { EngineError } from '../core/assert.ts';
import { isSoftwareRenderer } from './support.ts';

export interface GlCaps {
  /** EXT_color_buffer_float: float and half-float colour attachments (the HDR path). */
  floatColor: boolean;
  /** OES_texture_float_linear: linear filtering of 32-bit float textures. */
  floatLinear: boolean;
  /** EXT_disjoint_timer_query_webgl2: GPU timings. */
  timerQuery: boolean;
  /** WEBGL_compressed_texture_s3tc (BC1–3). */
  s3tc: boolean;
  /** EXT_texture_compression_bptc (BC7). */
  bptc: boolean;
  /** EXT_texture_compression_rgtc (BC4, BC5). */
  rgtc: boolean;
  /** WEBGL_compressed_texture_astc. */
  astc: boolean;
  /** WEBGL_compressed_texture_etc (ETC2/EAC). */
  etc2: boolean;
  /** KHR_parallel_shader_compile: programs compile on the driver's threads and can be asked whether they are done. */
  parallelCompile: boolean;
  maxTextureSize: number;
  /** MAX_ARRAY_TEXTURE_LAYERS: the layers a 2D array texture may have (WebGL 2 promises 256). */
  maxArrayLayers: number;
  maxRenderbufferSize: number;
  /** The smaller of the viewport limits. */
  maxViewport: number;
  maxSamples: number;
  vendor: string;
  /** The unmasked renderer when the browser reveals it, else the masked one. */
  renderer: string;
  /** The renderer is a software rasterizer (SwiftShader, llvmpipe and the like): the game runs, slowly. */
  isSoftware: boolean;
}

export interface GlOptions {
  /** Extension names to treat as absent (testing fallbacks). */
  disableExtensions?: readonly string[];
  /** Uncaptured context problems and context loss; also the channel for problems found during a frame. */
  onError?: (message: string) => void;
}

/** The 2D renderer needs no compressed formats, array layers, MSAA or renderbuffers. */
type SharedCaps = Pick<GlCaps, 'floatColor' | 'timerQuery' | 'parallelCompile' | 'maxTextureSize' | 'maxViewport' | 'renderer' | 'isSoftware'>;
export type GlBase = Gl<SharedCaps>;

export interface Gl<C extends SharedCaps = GlCaps> {
  readonly gl: WebGL2RenderingContext;
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  readonly caps: C;
  /** Errors reported so far (context loss, a failed load-time check). */
  errorCount: number;
  lastError: string;
  lost: boolean;
  readonly onError: ((message: string) => void) | null;
  /** Reports a problem: counts it and passes it to onError, else the console. */
  readonly report: (message: string) => void;
  readonly onContextLost: (e: Event) => void;
}

function extensions(gl: WebGL2RenderingContext, disabled: readonly string[] = []) {
  const offered = gl.getSupportedExtensions() ?? [];
  return (name: string): boolean => offered.includes(name) && !disabled.includes(name);
}

function rendererInfo(gl: WebGL2RenderingContext, has: (name: string) => boolean) {
  return has('WEBGL_debug_renderer_info') ? gl.getExtension('WEBGL_debug_renderer_info') : null;
}

function sharedCaps(gl: WebGL2RenderingContext, has: (name: string) => boolean, debug = rendererInfo(gl, has)): SharedCaps {
  // Chrome and Safari still answer the debug query; Firefox reports a sanitized string through RENDERER itself.
  let renderer = String(gl.getParameter(gl.RENDERER) ?? '');
  if (debug) renderer = String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) ?? renderer);
  const viewport = gl.getParameter(gl.MAX_VIEWPORT_DIMS) as Int32Array | null;
  return {
    floatColor: has('EXT_color_buffer_float'),
    timerQuery: has('EXT_disjoint_timer_query_webgl2'),
    parallelCompile: has('KHR_parallel_shader_compile'),
    maxTextureSize: gl.getParameter(gl.MAX_TEXTURE_SIZE) as number,
    maxViewport: viewport ? Math.min(viewport[0], viewport[1]) : 0,
    renderer, isSoftware: isSoftwareRenderer(renderer),
  };
}

/** Reads the capabilities of a live context; disabled names extensions to report as absent. */
export function capsFromGl(gl: WebGL2RenderingContext, disabled?: readonly string[]): GlCaps {
  const has = extensions(gl, disabled), debug = rendererInfo(gl, has);
  // Only 3D exposes the vendor through engine.caps.
  let vendor = String(gl.getParameter(gl.VENDOR) ?? '');
  if (debug) vendor = String(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) ?? vendor);
  return {
    ...sharedCaps(gl, has, debug), vendor,
    floatLinear: has('OES_texture_float_linear'),
    s3tc: has('WEBGL_compressed_texture_s3tc'),
    bptc: has('EXT_texture_compression_bptc'),
    rgtc: has('EXT_texture_compression_rgtc'),
    astc: has('WEBGL_compressed_texture_astc'),
    etc2: has('WEBGL_compressed_texture_etc'),
    maxArrayLayers: gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS) as number,
    maxRenderbufferSize: gl.getParameter(gl.MAX_RENDERBUFFER_SIZE) as number,
    maxSamples: gl.getParameter(gl.MAX_SAMPLES) as number,
  };
}

/** The refusal every call over a lost context gives. */
export function contextLost(what: string): never {
  throw new EngineError(`${what}: The WebGL 2 context is lost. Destroy the engine and recreate it after restoration.`);
}

export function createGl(canvas: HTMLCanvasElement | OffscreenCanvas, gl: WebGL2RenderingContext, options: GlOptions = {}, held: Event | null = null): Gl {
  return openGl(canvas, gl, options, held, (gl, disabled) => {
    const caps = capsFromGl(gl, disabled);
    // The compressed texture enums only become valid when their extension is enabled.
    if (caps.bptc) gl.getExtension('EXT_texture_compression_bptc');
    if (caps.rgtc) gl.getExtension('EXT_texture_compression_rgtc');
    return caps;
  });
}

export function createGl2D(canvas: HTMLCanvasElement | OffscreenCanvas, gl: WebGL2RenderingContext, options: GlOptions = {}, held: Event | null = null): GlBase {
  return openGl(canvas, gl, options, held, (gl, disabled) => sharedCaps(gl, extensions(gl, disabled)));
}

/**
 * The engine's WebGL 2 record for a context acquireGl (gl-context.ts) returned. A lost context is an error. The
 * context keeps its listener until destroyGl. `held` is a loss that came while this module loaded (backend.ts
 * openBackend held it for the browser to give the context back): the record starts lost and reports it, as it would
 * have, had it listened then.
 */
function openGl<C extends SharedCaps>(
  canvas: HTMLCanvasElement | OffscreenCanvas, gl: WebGL2RenderingContext, options: GlOptions, held: Event | null,
  read: (gl: WebGL2RenderingContext, disabled?: readonly string[]) => C,
): Gl<C> {
  if (gl.isContextLost() && held === null) contextLost('WebGL 2 setup');
  // Errors an earlier user of the context left queued (an engine destroyed across a loss, say) are not this
  // engine's: drain them so its load-time checks see only its own. getError returns each flag once.
  for (let i = 0; i < 16 && gl.getError() !== gl.NO_ERROR; i++);
  const report = (message: string): void => {
    record.errorCount++;
    record.lastError = message;
    if (options.onError) options.onError(message);
    else console.error('[zorza gl]', message);
  };
  const record: Gl<C> = {
    gl, canvas, caps: read(gl, options.disableExtensions),
    errorCount: 0, lastError: '', lost: false, onError: options.onError ?? null, report,
    onContextLost: (e: Event) => {
      // Without preventDefault the browser never restores the context, and a new engine on this canvas could not start.
      e.preventDefault();
      if (record.lost) return;
      record.lost = true;
      report('WebGL 2 context lost');
    },
  };
  // Enabled, so programs can be asked whether they are done (programsSettled).
  if (record.caps.parallelCompile) gl.getExtension('KHR_parallel_shader_compile');
  canvas.addEventListener('webglcontextlost', record.onContextLost as EventListener);
  if (held !== null) record.onContextLost(held);
  return record;
}

/**
 * Lets go of the context: removes the listener and unbinds what the engine left bound. The context itself stays
 * with the canvas (a canvas cannot give it up), so a new engine on the same canvas gets it back. After a loss the
 * record touches nothing: a restored context may already serve the next engine.
 */
export function destroyGl(record: GlBase): void {
  record.canvas.removeEventListener('webglcontextlost', record.onContextLost as EventListener);
  const gl = record.gl;
  if (record.lost || gl.isContextLost()) return;
  gl.bindVertexArray(null);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.bindRenderbuffer(gl.RENDERBUFFER, null);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(gl.TEXTURE_2D, null);
  gl.bindSampler(0, null);
  gl.useProgram(null);
}

/** Throws the first pending GL error with `what` in the message. Load time only: getError stalls the pipeline. */
export function checkGlError(gl: WebGL2RenderingContext, what: string, error = gl.getError()): void {
  if (error !== gl.NO_ERROR && error !== gl.CONTEXT_LOST_WEBGL) {
    throw new EngineError(`${what}: WebGL error 0x${error.toString(16)}`);
  }
  if (gl.isContextLost()) contextLost(what);
}

/**
 * Compiles and links one program. Vertex shaders declare attribute locations. Load time only. Throws with the
 * info log of the failing stage; the shaders are deleted once linked, the program is the caller's.
 */
export function linkProgram(
  gl: WebGL2RenderingContext, label: string, vertex: string, fragment: string,
): WebGLProgram {
  return finishProgram(gl, startProgram(gl, label, vertex, fragment));
}

/**
 * A context that counts the programs finishProgram checked on it: the 3D renderer's stats.pipelines, and, inside a
 * frame, its stats.lateCompiles.
 */
export type CountedGl = WebGL2RenderingContext & { linked?: number };

/** A program handed to the driver by startProgram: compiled and linked, not yet checked. */
export interface StartedProgram {
  readonly label: string;
  readonly program: WebGLProgram;
  readonly vs: WebGLShader;
  readonly fs: WebGLShader;
}

/**
 * Hands a program's shaders to the driver, compiles and links it, and asks nothing back, so the driver can work on
 * it (on threads of its own with KHR_parallel_shader_compile) while the caller starts more programs or decodes
 * textures. finishProgram checks it, after programsSettled, and dropProgram deletes one that will not be finished.
 * Load time only.
 */
export function startProgram(
  gl: WebGL2RenderingContext, label: string, vertex: string, fragment: string,
): StartedProgram {
  const shader = (type: GLenum, source: string, previous: WebGLShader | null): WebGLShader => {
    const sh = gl.createShader(type);
    if (sh === null) {
      if (previous) gl.deleteShader(previous);
      throw new EngineError(`${label}: WebGL could not create a shader (context lost?)`);
    }
    gl.shaderSource(sh, source);
    gl.compileShader(sh);
    return sh;
  };
  const vs = shader(gl.VERTEX_SHADER, vertex, null), fs = shader(gl.FRAGMENT_SHADER, fragment, vs);
  const program = gl.createProgram();
  if (program === null) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new EngineError(`${label}: WebGL could not create a program (context lost?)`);
  }
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  return { label, program, vs, fs };
}

/** What the shader inspector (devtools/shaders.ts) is told: each program as it starts and, `done`, once checked. */
export type ProgramWatch = (gl: WebGL2RenderingContext, started: StartedProgram, done?: true) => void;

/**
 * Tells `watch` of every program until the returned call. The two functions are swapped, as resources.ts watchMemory
 * swaps createMemory, so that a build without the inspector holds no hook at all.
 */
export function watchPrograms(watch: ProgramWatch): () => void {
  const start = startProgram, finish = finishProgram;
  // @ts-expect-error a module may reassign its own function declaration, and its importers see the new one
  startProgram = (gl: WebGL2RenderingContext, label: string, vertex: string, fragment: string): StartedProgram => {
    const started = start(gl, label, vertex, fragment);
    watch(gl, started);
    return started;
  };
  // @ts-expect-error as above
  finishProgram = (gl: WebGL2RenderingContext, started: StartedProgram): WebGLProgram => {
    const program = finish(gl, started);
    watch(gl, started, true);
    return program;
  };
  return () => {
    // @ts-expect-error as above
    startProgram = start;
    // @ts-expect-error as above
    finishProgram = finish;
  };
}

/**
 * Checks a started program and lets go of its shaders. Throws, naming the label and the stage that failed with its
 * info log, after deleting the program. A lost context fails nothing here: its objects are gone with it.
 */
export function finishProgram(gl: WebGL2RenderingContext, s: StartedProgram): WebGLProgram {
  const { label, program, vs, fs } = s;
  if (!gl.isContextLost()) {
    const shaderError = (shader: WebGLShader, stage: string) => !gl.getShaderParameter(shader, gl.COMPILE_STATUS)
      && new EngineError(`${label}: ${stage} shader failed to compile: ${(gl.getShaderInfoLog(shader) ?? '').trim()}`);
    const problem = shaderError(vs, 'vertex') || shaderError(fs, 'fragment')
      || (!gl.getProgramParameter(program, gl.LINK_STATUS) &&
        new EngineError(`${label}: program failed to link: ${(gl.getProgramInfoLog(program) ?? '').trim()}`));
    // A query on a context lost meanwhile answers null: nothing failed that a restored context would not redo.
    if (problem && !gl.isContextLost()) {
      dropProgram(gl, s);
      throw problem;
    }
  }
  gl.detachShader(program, vs);
  gl.detachShader(program, fs);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  (gl as CountedGl).linked! += 1;
  return program;
}

/**
 * Finishes started programs in order (finishProgram). On a failure it deletes those finished before it and drops
 * those after it, then throws: the caller holds nothing of the list either way.
 */
export function finishPrograms(gl: WebGL2RenderingContext, started: readonly StartedProgram[]): WebGLProgram[] {
  const done: WebGLProgram[] = [];
  try {
    for (const s of started) done.push(finishProgram(gl, s));
  } catch (error) {
    for (const p of done) gl.deleteProgram(p);
    for (const s of started.slice(done.length + 1)) dropProgram(gl, s);
    throw error;
  }
  return done;
}

/** Deletes a started program and its shaders (a load that failed before finishing it). */
export function dropProgram(gl: WebGL2RenderingContext, s: StartedProgram): void {
  gl.deleteProgram(s.program);
  gl.deleteShader(s.vs);
  gl.deleteShader(s.fs);
}

/** KHR_parallel_shader_compile's query: whether the driver has finished compiling and linking a program. */
const COMPLETION_STATUS_KHR = 0x91b1;

/**
 * Resolves once the driver has finished every started program. With KHR_parallel_shader_compile (GlCaps
 * parallelCompile) it asks COMPLETION_STATUS_KHR, which never waits, between tasks, so the page and the caller's
 * other loading go on meanwhile. Without it, it resolves at once and finishProgram's first query waits instead.
 * `stopped` ends the wait early once its owner deleted the programs (an engine destroyed while they compile).
 */
export async function programsSettled(
  gl: WebGL2RenderingContext, parallel: boolean, started: readonly StartedProgram[], stopped?: () => boolean,
): Promise<void> {
  if (!parallel) return;
  let next = 0;
  while (next < started.length && !gl.isContextLost() && !stopped?.()) {
    // In order: the driver works through them in about the order they came, so a finished one is rarely asked twice.
    if (gl.getProgramParameter(started[next].program, COMPLETION_STATUS_KHR) !== false) { next++; continue; }
    await new Promise<void>(resolve => setTimeout(resolve, 1));
  }
}
