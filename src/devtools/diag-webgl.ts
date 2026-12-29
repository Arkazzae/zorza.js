// Diagnostic views on WebGL 2. During the one recorded frame each draw into the main scene framebuffer is drawn once
// more into a target of this module's own, with the engine's vertex shader, bindings and state and a replacement
// fragment shader (OpenGL ES 3.0: a program may leave vertex outputs unread). Replacement programs are linked before
// the frame starts, never inside it. The state each extra draw changes is put back.
import { fail } from '../core/assert.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GlBuffer, GpuMemory } from '../gpu/resources.ts';
import { createGlBuffer, createGlRenderbuffer, createGlTexture } from '../gpu/resources-gl.ts';
import { materialSamples, type DiagnosticKind, type RawImage } from './diag-types.ts';
import type { DiagnosticBackend, DiagnosticRecorder } from './diag-webgpu.ts';
import type { GlNotes } from './diag-notes.ts';
import { override, type Session } from './frame-session.ts';

const HEADER = '#version 300 es\nprecision highp float;\nlayout(location = 0) out vec4 fragColor;\n';
const CONSTANT = (value: number): string => `${HEADER}void main() { fragColor = vec4(${value}.0, 0.0, 0.0, 1.0); }\n`;
/** What replaces main() of the engine's own forward fragment shader, whose declarations they use. */
const BODIES: Partial<Record<DiagnosticKind, string>> = {
  // Every light of the frame: a program without light clusters walks them all.
  lightCount: 'fragColor = vec4(float(frame.counts.x), 0.0, 0.0, 1.0);',
  mipLevel: `
#ifdef MAP_BASE
  vec2 size = vec2(textureSize(baseColorTex, 0));
  vec2 dx = dFdx(v_uv.xy * size), dy = dFdy(v_uv.xy * size);
  float top = floor(log2(max(size.x, size.y)));
  fragColor = vec4(clamp(0.5 * log2(max(max(dot(dx, dx), dot(dy, dy)), 1e-20)), 0.0, top), 0.0, 0.0, 1.0);
#else
  fragColor = vec4(0.0);
#endif`,
};
/** lightCount of a program with the clustered walk (shaders/gl/clusters.glsl.ts): the lamps of this fragment's froxel. */
const CLUSTERED_LIGHT_COUNT = 'fragColor = vec4(float(lampRange(frame.counts.x).y), 0.0, 0.0, 1.0);';
const FORWARD_ONLY: ReadonlySet<DiagnosticKind> = new Set(['lightCount', 'shaderComplexity', 'mipLevel']);
const DRAWS = ['drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced'] as const;

interface Replacement {
  readonly program: WebGLProgram;
  readonly label: string;
  readonly value: number;
  /** Default-block uniforms to copy before a draw: where to read, where to write, and the type. */
  readonly uniforms: readonly (readonly [WebGLUniformLocation, WebGLUniformLocation, number])[];
}

interface View {
  readonly kind: DiagnosticKind;
  readonly hidden: boolean;
  readonly replacements: Map<WebGLProgram, Replacement | null>;
}

const forwardText = (fragment: string): boolean => fragment.includes('sampleSurface(');
const velocityText = (fragment: string): boolean => fragment.includes('VelocityParams');

/** The views of a WebGL 2 context, from what was noted on it. */
export function diagnoseWebGl(record: Gl, notes: GlNotes): DiagnosticBackend {
  const gl = record.gl, programs = notes.programs;
  // The ledger scope of the recording under way; one frame is recorded at a time.
  let scope: (() => GpuMemory) | null = null;
  const views = new Set<View>();
  const link = (program: WebGLProgram): void => gl.linkProgram(program);

  const compile = (type: number, source: string): WebGLShader => {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    return shader;
  };

  /** Links the replacement of one program; null when the view has none for it. */
  const build = (view: View, original: WebGLProgram, sources: { vertex: string; fragment: string }): Replacement | null => {
    const forward = forwardText(sources.fragment);
    if (FORWARD_ONLY.has(view.kind) && !forward) return null;
    let vertex = sources.vertex;
    // Points have no size of their own in the engine's vertex shaders.
    if (view.kind === 'triangleDensity') vertex = `${vertex.replace(/\bvoid main\(\)/, 'void zzMain()')}\nvoid main() { zzMain(); gl_PointSize = 1.0; }\n`;
    const defines = Object.fromEntries([...sources.fragment.matchAll(/#define (MAP_\w+)/g)].map(m => [m[1], 1]));
    const value = view.kind === 'shaderComplexity'
      ? materialSamples({ MAP_BASE: 0, MAP_NORMAL: 0, MAP_ORM: 0, MAP_EMISSIVE: 0, ...defines }) : 1;
    const body = view.kind === 'lightCount' && sources.fragment.includes('uvec2 lampRange(') ? CLUSTERED_LIGHT_COUNT : BODIES[view.kind];
    const fragment = body === undefined ? CONSTANT(value)
      : `${sources.fragment.replace(/\bvoid main\(\)/, 'void zzMain()')}\nvoid main() {\n  ${body}\n}\n`;
    const program = gl.createProgram();
    const shaders = [compile(gl.VERTEX_SHADER, vertex), compile(gl.FRAGMENT_SHADER, fragment)];
    for (const shader of shaders) gl.attachShader(program, shader);
    const attributes = gl.getProgramParameter(original, gl.ACTIVE_ATTRIBUTES) as number;
    for (let i = 0; i < attributes; i++) {
      const { name } = gl.getActiveAttrib(original, i)!;
      const at = gl.getAttribLocation(original, name);
      if (at >= 0) gl.bindAttribLocation(program, at, name);
    }
    link(program);
    // The view's own program is not the engine's: replacing it would never end.
    programs.delete(program);
    for (const shader of shaders) gl.deleteShader(shader);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      const log = gl.getProgramInfoLog(program);
      gl.deleteProgram(program);
      fail(`diagnostics: the ${view.kind} program did not link: ${log}`);
    }
    const blocks = gl.getProgramParameter(program, gl.ACTIVE_UNIFORM_BLOCKS) as number;
    for (let i = 0; i < blocks; i++) {
      const at = gl.getUniformBlockIndex(original, gl.getActiveUniformBlockName(program, i)!);
      if (at !== gl.INVALID_INDEX) gl.uniformBlockBinding(program, i, gl.getActiveUniformBlockParameter(original, at, gl.UNIFORM_BLOCK_BINDING) as number);
    }
    const uniforms: [WebGLUniformLocation, WebGLUniformLocation, number][] = [];
    const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
    for (let i = 0; i < count; i++) {
      const { name, size, type } = gl.getActiveUniform(program, i)!;
      for (let e = 0; e < size; e++) {
        const element = size > 1 ? name.replace('[0]', `[${e}]`) : name;
        const from = gl.getUniformLocation(original, element), to = gl.getUniformLocation(program, element);
        if (from !== null && to !== null) uniforms.push([from, to, type]);
      }
    }
    const label = [...sources.fragment.matchAll(/#define (\w+)/g)].map(m => m[1]).join(' ');
    return { program, label, value, uniforms };
  };

  const prepare = (view: View): void => {
    if (view.kind === 'motion') return;
    // A copy: linking a replacement goes through the noting wrapper, which adds to the map.
    for (const [original, sources] of [...programs]) {
      if (view.replacements.has(original)) continue;
      // Deleted with its scene.
      if (!gl.isProgram(original)) { programs.delete(original); continue; }
      view.replacements.set(original, build(view, original, sources));
    }
  };

  const copyUniform = (original: WebGLProgram, [from, to, type]: Replacement['uniforms'][number]): void => {
    const v = gl.getUniform(original, from);
    switch (type) {
      case gl.FLOAT: gl.uniform1f(to, v); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(to, v); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(to, v); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(to, v); break;
      case gl.FLOAT_MAT3: gl.uniformMatrix3fv(to, false, v); break;
      case gl.FLOAT_MAT4: gl.uniformMatrix4fv(to, false, v); break;
      case gl.UNSIGNED_INT: gl.uniform1ui(to, v); break;
      case gl.UNSIGNED_INT_VEC2: gl.uniform2uiv(to, v); break;
      case gl.UNSIGNED_INT_VEC4: gl.uniform4uiv(to, v); break;
      case gl.INT_VEC2: gl.uniform2iv(to, v); break;
      case gl.INT_VEC4: gl.uniform4iv(to, v); break;
      // int, bool and every sampler.
      default: gl.uniform1i(to, Number(v));
    }
  };

  interface Target {
    readonly view: number;
    readonly fbo: WebGLFramebuffer;
    readonly colour: WebGLTexture;
    readonly depth: WebGLRenderbuffer;
    readonly unavailable: Set<string>;
    readonly seen: Map<string, number>;
    /** The size its textures were made at. */
    readonly made: { readonly width: number; readonly height: number };
    width: number;
    height: number;
  }

  const start = (view: View, session: Session, memory: () => GpuMemory): (() => Promise<RawImage[]>) => {
    scope = memory;
    prepare(view);
    const targets = new Map<string, Target>();
    const ids = new Map<WebGLFramebuffer | null, number>();
    const main = new Set<string>();
    const velocity = new Map<string, { view: number; fbo: WebGLFramebuffer; width: number; height: number }>();

    const target = (key: string, at: number, box: Int32Array): Target => {
      let t = targets.get(key);
      if (t !== undefined) return t;
      // WebGL cannot be asked a texture's size. The canvas holds every view of its own; a view target may be larger, and
      // the viewport of its first draw covers it.
      const made = {
        width: Math.max(gl.drawingBufferWidth, box[0] + box[2]),
        height: Math.max(gl.drawingBufferHeight, box[1] + box[3]),
      };
      const previous = {
        texture: gl.getParameter(gl.TEXTURE_BINDING_2D) as WebGLTexture | null,
        renderbuffer: gl.getParameter(gl.RENDERBUFFER_BINDING) as WebGLRenderbuffer | null,
      };
      // Both are left bound where they were made.
      const colour = createGlTexture(record, scope!(), {
        label: 'diagnostic', width: made.width, height: made.height, internalFormat: gl.RGBA16F, bytesPerTexel: 8,
      }, 'target').handle;
      const depth = createGlRenderbuffer(record, scope!(), 'diagnostic depth', gl.DEPTH_COMPONENT32F, made.width, made.height, 1, 4).handle;
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, colour, 0);
      gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, depth);
      const scissor = gl.isEnabled(gl.SCISSOR_TEST), mask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[];
      const depthMask = gl.getParameter(gl.DEPTH_WRITEMASK) as boolean, func = gl.getParameter(gl.DEPTH_FUNC) as number;
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(true, true, true, true);
      gl.depthMask(true);
      // The engine's depth is reversed (cleared to 0, nearer is greater); a conventional one clears to 1. clearBufferfv
      // leaves the clear values of the context alone.
      const reversed = func === gl.GEQUAL || func === gl.GREATER || func === gl.EQUAL;
      gl.clearBufferfv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.clearBufferfv(gl.DEPTH, 0, [reversed ? 0 : 1]);
      gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
      gl.depthMask(depthMask);
      if (scissor) gl.enable(gl.SCISSOR_TEST);
      gl.bindTexture(gl.TEXTURE_2D, previous.texture);
      gl.bindRenderbuffer(gl.RENDERBUFFER, previous.renderbuffer);
      targets.set(key, t = { view: at, fbo, colour, depth, unavailable: new Set(), seen: new Map(), made, width: 0, height: 0 });
      return t;
    };

    /** Draws once more, with the view's program, into the view's target. */
    const again = (draw: () => void): void => {
      const original = gl.getParameter(gl.CURRENT_PROGRAM) as WebGLProgram | null;
      const fbo = gl.getParameter(gl.DRAW_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const sources = original === null ? undefined : programs.get(original);
      if (sources === undefined || (session.only !== 'all' && session.only !== session.view)) return;
      let id = ids.get(fbo);
      if (id === undefined) ids.set(fbo, id = ids.size);
      const key = `${session.view}:${id}`;
      const box = gl.getParameter(gl.VIEWPORT) as Int32Array;
      if (view.kind === 'motion') {
        if (velocityText(sources.fragment) && fbo !== null) velocity.set(key, { view: session.view, fbo, width: box[0] + box[2], height: box[1] + box[3] });
        return;
      }
      if (forwardText(sources.fragment)) main.add(key);
      if (!main.has(key)) return;
      const readFbo = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const t = target(key, session.view, box);
      const right = box[0] + box[2], top = box[1] + box[3];
      if (right > t.made.width || top > t.made.height) t.unavailable.add('the pixels outside the first viewport of this framebuffer');
      t.width = Math.min(t.made.width, Math.max(t.width, right));
      t.height = Math.min(t.made.height, Math.max(t.height, top));
      const made = view.replacements.get(original!);
      if (!made) {
        t.unavailable.add(made === null ? 'a draw of a program that is not part of this view' : 'a program linked during the frame');
      } else {
        t.seen.set(made.label, made.value);
        const blend = gl.isEnabled(gl.BLEND), depthTest = gl.isEnabled(gl.DEPTH_TEST);
        const factors = [gl.BLEND_SRC_RGB, gl.BLEND_DST_RGB, gl.BLEND_SRC_ALPHA, gl.BLEND_DST_ALPHA].map(p => gl.getParameter(p) as number);
        const equations = [gl.BLEND_EQUATION_RGB, gl.BLEND_EQUATION_ALPHA].map(p => gl.getParameter(p) as number);
        const mask = gl.getParameter(gl.COLOR_WRITEMASK) as boolean[], coverage = gl.isEnabled(gl.SAMPLE_ALPHA_TO_COVERAGE);
        // A draw against a depth prepass tests for equality; here the view's own depth has to be built by these draws.
        const func = gl.getParameter(gl.DEPTH_FUNC) as number, depthMask = gl.getParameter(gl.DEPTH_WRITEMASK) as boolean;
        if (func === gl.EQUAL) { gl.depthFunc(gl.GEQUAL); gl.depthMask(true); }
        gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
        gl.useProgram(made.program);
        for (const uniform of made.uniforms) copyUniform(original!, uniform);
        gl.colorMask(true, true, true, true);
        if (coverage) gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        const additive = view.kind === 'overdraw' || view.kind === 'triangleDensity';
        if (additive) { gl.enable(gl.BLEND); gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE); } else gl.disable(gl.BLEND);
        if (view.kind === 'triangleDensity' || (view.kind === 'overdraw' && view.hidden)) gl.disable(gl.DEPTH_TEST);
        draw();
        gl.useProgram(original);
        if (func === gl.EQUAL) { gl.depthFunc(func); gl.depthMask(depthMask); }
        if (blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
        gl.blendFuncSeparate(factors[0], factors[1], factors[2], factors[3]);
        gl.blendEquationSeparate(equations[0], equations[1]);
        if (depthTest) gl.enable(gl.DEPTH_TEST); else gl.disable(gl.DEPTH_TEST);
        if (coverage) gl.enable(gl.SAMPLE_ALPHA_TO_COVERAGE);
        gl.colorMask(mask[0], mask[1], mask[2], mask[3]);
      }
      gl.bindFramebuffer(gl.DRAW_FRAMEBUFFER, fbo);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
    };

    const restore = DRAWS.map(name => override(gl, name, original => ((...args: unknown[]) => {
      const call = original as (...a: unknown[]) => void;
      call(...args);
      // gl.POINTS is 0, and the primitive is the first argument of every draw.
      again(() => call(...(view.kind === 'triangleDensity' ? [gl.POINTS, ...args.slice(1)] : args)));
    }) as typeof original));

    /** Reads a framebuffer's colour through a pixel buffer and a fence, so that nothing waits on the GPU. */
    const read = async (fbo: WebGLFramebuffer, width: number, height: number): Promise<Float32Array> => {
      const readFbo = gl.getParameter(gl.READ_FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
      const packed = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null;
      const mem = scope!();
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
      // Created bound to PIXEL_PACK_BUFFER, where readPixels writes.
      const buffer: GlBuffer = createGlBuffer(record, mem, 'diagnostic', width * height * 16, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, packed);
      gl.bindFramebuffer(gl.READ_FRAMEBUFFER, readFbo);
      const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (sync === null) fail('diagnostics: WebGL made no fence (context lost?)');
      gl.flush();
      try {
        for (;;) {
          const state = gl.clientWaitSync(sync, 0, 0);
          if (state === gl.ALREADY_SIGNALED || state === gl.CONDITION_SATISFIED) break;
          if (state === gl.WAIT_FAILED || gl.isContextLost()) fail('diagnostics: waiting for the GPU failed');
          await new Promise(resolve => setTimeout(resolve, 2));
        }
        if (mem.released) fail('diagnostics: the engine was destroyed before the pixels were read');
        const pixels = new Float32Array(width * height * 4), previous = gl.getParameter(gl.PIXEL_PACK_BUFFER_BINDING) as WebGLBuffer | null;
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle as WebGLBuffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, pixels);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, previous);
        // WebGL reads bottom row first.
        const out = new Float32Array(pixels.length), row = width * 4;
        for (let y = 0; y < height; y++) out.set(pixels.subarray((height - 1 - y) * row, (height - y) * row), y * row);
        return out;
      } finally {
        gl.deleteSync(sync);
      }
    };

    return () => {
      for (const off of restore) off();
      const images = [...targets.values()].map(async (t) => {
        const rgba = await read(t.fbo, t.width, t.height);
        gl.deleteFramebuffer(t.fbo);
        return { view: t.view, width: t.width, height: t.height, rgba, unavailable: [...t.unavailable], pipelines: [...t.seen].map(([label, value]) => ({ label, value })) };
      });
      for (const v of velocity.values()) {
        images.push(read(v.fbo, v.width, v.height).then(rgba => ({ view: v.view, width: v.width, height: v.height, rgba, unavailable: [], pipelines: [] })));
      }
      return Promise.all(images);
    };
  };

  return {
    async open(kind, hidden): Promise<DiagnosticRecorder> {
      const view: View = { kind, hidden, replacements: new Map() };
      views.add(view);
      prepare(view);
      return {
        record: (session, memory) => start(view, session, memory),
        close() {
          views.delete(view);
          for (const made of view.replacements.values()) if (made) gl.deleteProgram(made.program);
          view.replacements.clear();
        },
      };
    },
  };
}
