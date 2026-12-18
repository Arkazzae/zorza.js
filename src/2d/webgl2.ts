// The WebGL 2 renderer of the 2D engine, drawing what webgpu.ts draws.
//
// Linear-light blending: a WebGL drawing buffer is never sRGB, so quads blend into an SRGB8_ALPHA8 target, which
// stores sRGB bytes and blends in linear light as WebGPU's sRGB canvas view does. A present pass fetches each texel
// (decoded to linear) and encodes it again in the shader, so the canvas receives the target's bytes unchanged.
// blitFramebuffer is not used: its sRGB conversion differs between implementations.
//
// WebGL 2 has no first-instance draw parameter, so each batch points the instanced attributes at its first quad.
// Pixel rows: textures upload top row first and sample with v = 0 at that row, as on WebGPU; the target and the
// canvas share GL's bottom-left origin, so the present pass copies pixel for pixel.
//
// This module draws quads on the canvas in any blend mode (GL state). Render targets, bloom, hooks and the programs a
// scene's emission, shapes and colour maps need, with the draw that chooses between them, come with variants-gl.ts,
// which loads with the engine or the first scene that declares what needs it.

import { EngineError } from '../core/assert.ts';
import {
  checkGlError, createGl, destroyGl, dropProgram, finishProgram, programsSettled, startProgram, type Gl, type StartedProgram,
} from '../gpu/gl.ts';
import { createMemory, release, releaseScope, type GpuMemory, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../gpu/resources-gl.ts';
import { QUAD_FRAGMENT, QUAD_VERTEX } from './quad-gl-shaders.ts';
import type { Renderer2D, RendererOptions2D, SceneStyles2D } from './renderer.ts';
import { textureFormatInfo, type TextureFormat2D, type TextureFormatInfo2D } from './texture-formats.ts';
import { QUAD_BYTES, type DrawScene, type Pixels2D, type TextureRecord } from './scene.ts';
import type { GlVariants2D } from './variants-gl.ts';

export interface GlTextureRecord extends TextureRecord {
  readonly texture: GlTexture;
  readonly format: TextureFormat2D;
  readonly formatInfo: TextureFormatInfo2D;
  readonly framebuffer: WebGLFramebuffer | null;
  readback?: GlBuffer;
}

/** What variants-gl.ts draws with: the engine's context, objects and stock programs. */
export interface GlBase2D {
  readonly record: Gl;
  readonly options: RendererOptions2D;
  readonly mem: GpuMemory;
  readonly sampler: WebGLSampler;
  readonly white: GlTextureRecord;
  readonly quadArray: WebGLVertexArrayObject;
  readonly emptyArray: WebGLVertexArrayObject;
  readonly timer: ReturnType<typeof import('../gpu/gl-timer.ts')['createGlTimer']>;
  /** What the engine deletes as it is destroyed, beyond the stock program and framebuffer. */
  readonly arrays: WebGLVertexArrayObject[];
  readonly owned: { destroy(): void }[];
  /** The stock quad program and its camera, and the canvas frame's framebuffer, once the engine has started. */
  readonly quad: WebGLProgram;
  readonly camera: WebGLUniformLocation | null;
  readonly framebuffer: WebGLFramebuffer;
  compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void, waits: Promise<void>[]): void;
  /** Runs `start`, which starts a scene's programs, counting them as started in time. */
  inTime<T>(start: () => T): T;
  fitTarget(width: number, height: number): void;
  pointQuadAttributes(base: number): void;
  /** Copies the canvas frame's target to the canvas. */
  present(): void;
  /** The errors of work that outlived the engine or its context (made here, so their codes stay this file's). */
  destroyed(): EngineError;
  lost(): EngineError;
}

const ORIGIN_AND_X = 0, Y_AND_UV = 1, UV_SIZE = 2, TINT = 3;

// One triangle over the viewport: (-1, -1), (3, -1), (-1, 3).
const PRESENT_VERTEX = /* glsl */ `#version 300 es
void main() {
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const PRESENT_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D scene;
out vec4 fragColor;

void main() {
  vec3 c = texelFetch(scene, ivec2(gl_FragCoord.xy), 0).rgb;
  vec3 encoded = mix(c * 12.92, 1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055, step(vec3(0.0031308), c));
  fragColor = vec4(encoded, 1.0);
}
`;

/** Context attributes the 2D engine asks for: no depth, stencil or MSAA; opaque presentation as on WebGPU. */
export const GL_ATTRIBUTES_2D: WebGLContextAttributes = {
  alpha: false, depth: false, stencil: false, antialias: false, premultipliedAlpha: true, preserveDrawingBuffer: false,
};

/**
 * What engine.ts loads of this module: the context's record arrives with the renderer (gpu/backend.ts openBackend), so a
 * WebGPU start downloads none of gl.ts. One object read off the import, so the bundle keeps no namespace of the module.
 */
export const glStart2D = { createGl, destroyGl, createWebGL2Renderer2D };

/** Takes over `record`: a failed start releases what it made, and the caller lets go of the context. */
export async function createWebGL2Renderer2D(record: Gl, options: RendererOptions2D = {}): Promise<Renderer2D<GlTextureRecord, GlBuffer>> {
  const gl = record.gl, mem = createMemory();
  const programs: WebGLProgram[] = [];
  const arrays: WebGLVertexArrayObject[] = [];
  const owned: { destroy(): void }[] = [];
  let framebuffer: WebGLFramebuffer | null = null, sampler: WebGLSampler | null = null, target: GlTexture | null = null;
  const clear = new Float32Array(4);
  let timer: GlBase2D['timer'] = null;
  let variants: GlVariants2D | undefined, loading: Promise<GlVariants2D> | undefined;
  // Programs handed to the driver and not yet checked, which a destroy drops; and the late-compile ledger: every
  // program starts at engine creation or in a scene's creation (starting), and one started otherwise counts as late.
  const pending = new Set<StartedProgram>();
  const compiling = new Map<string, Promise<void>>();
  let starting = 1, lateCompiles = 0;

  function deleteObjects(): void {
    for (const object of owned) object.destroy();
    owned.length = 0;
    timer?.destroy();
    // After a loss these objects died with the context; a restored context may serve another engine by now.
    if (!record.lost) {
      for (const started of pending) dropProgram(gl, started);
      for (const program of programs) gl.deleteProgram(program);
      for (const array of arrays) gl.deleteVertexArray(array);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteSampler(sampler);
    }
    pending.clear(); programs.length = 0; arrays.length = 0;
    framebuffer = null; sampler = null; target = null;
  }

  const destroyed = (): EngineError => new EngineError('2D engine was destroyed');
  const lost = (): EngineError => new EngineError('2D engine lost its WebGL 2 context');

  function checkActive(): void {
    if (mem.released) throw destroyed();
    if (record.lost || gl.isContextLost()) throw lost();
  }

  /**
   * Hands a program to the driver now and checks it once the driver is done (with KHR_parallel_shader_compile without
   * blocking), then `setup` reads its uniforms. Programs started together compile together. A key already compiling
   * is not started twice: its waiters share one promise.
   */
  function compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void, waits: Promise<void>[]): void {
    let done = compiling.get(key);
    if (!done) {
      if (starting === 0) lateCompiles++;
      const started = startProgram(gl, key, vertex, fragment);
      pending.add(started);
      const stopped = (): boolean => !pending.has(started);
      done = programsSettled(gl, record.caps.parallelCompile, [started], stopped).then(() => {
        if (stopped()) throw destroyed();
        checkActive();
        pending.delete(started);
        const program = finishProgram(gl, started);
        programs.push(program);
        setup(program);
      }).finally(() => compiling.delete(key));
      // Its waiters see a failure; this keeps one that a throwing scene start never awaited from going unhandled.
      done.catch(() => {});
      compiling.set(key, done);
    }
    waits.push(done);
  }

  try {
    // Only an engine that samples GPU time loads the timer.
    timer = options.timestamps ? (await import('../gpu/gl-timer.ts')).createGlTimer(record) : null;
    const startup: Promise<void>[] = [];
    let quad: WebGLProgram = null!, present: WebGLProgram = null!;
    let camera: WebGLUniformLocation | null = null;
    compile('2D quads', QUAD_VERTEX, QUAD_FRAGMENT, program => {
      quad = program;
      camera = gl.getUniformLocation(program, 'camera');
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
    }, startup);
    compile('2D present', PRESENT_VERTEX, PRESENT_FRAGMENT, program => {
      present = program;
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'scene'), 0);
    }, startup);

    // The quad attributes step per instance; each batch points them at its first quad (draw).
    const quadArray = gl.createVertexArray();
    const emptyArray = gl.createVertexArray();
    framebuffer = gl.createFramebuffer();
    sampler = gl.createSampler();
    if (!quadArray || !emptyArray || !framebuffer || !sampler) throw new EngineError('WebGL could not create the 2D objects (context lost?)');
    arrays.push(quadArray, emptyArray);
    gl.bindVertexArray(quadArray);
    for (const location of [ORIGIN_AND_X, Y_AND_UV, UV_SIZE, TINT]) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);

    // Nearest, clamped: WebGPU's default sampler.
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(0, sampler);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    // Dithering is on by default and may perturb the last bit of a blended pixel on some GPUs; WebGPU never dithers.
    gl.disable(gl.DITHER);
    // Uploads read rows as the caller laid them out: no flip, no premultiplication, no colour conversion.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);

    const caps = record.caps, maxCanvasSize = Math.min(caps.maxTextureSize, caps.maxViewport);

    function makeTexture(width: number, height: number, renderTarget = false, format: TextureFormat2D = 'rgba8'): GlTextureRecord {
      const formatInfo = textureFormatInfo(format);
      const texture = createGlTexture(record, mem, { label: '2d texture', width, height, internalFormat: gl[formatInfo.internal],
        bytesPerTexel: formatInfo.bytesPerTexel }, renderTarget ? 'target' : 'texture');
      // engine.ts makes targets only when the engine declared them, which loaded the variants at its creation.
      return renderTarget ? variants!.makeTarget(width, height, format, formatInfo, texture)
        : { width, height, format, formatInfo, texture, framebuffer: null, users: 0 };
    }

    function writeTexture(
      texture: GlTextureRecord, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number,
    ): void {
      gl.bindTexture(gl.TEXTURE_2D, texture.texture.handle);
      const info = texture.formatInfo, external = gl[info.external], element = gl[info.element];
      if (stride % info.bytesPerTexel === 0) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride / info.bytesPerTexel);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, external, element, data, offset / info.bytesPerElement);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      } else {
        // UNPACK_ROW_LENGTH counts whole pixels: a stride that is not one takes a row at a time.
        for (let row = 0; row < height; row++) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y + row, width, 1, external, element, data, (offset + row * stride) / info.bytesPerElement);
        }
      }
    }

    /** The offscreen target, sized to the canvas: on the first frame and after a resize, never in between. */
    function fitTarget(width: number, height: number): void {
      if (target !== null && target.width === width && target.height === height) return;
      release(mem, target);
      target = null;
      const next = createGlTexture(record, mem, { label: '2d target', width, height, internalFormat: gl.SRGB8_ALPHA8, bytesPerTexel: 4 }, 'target');
      target = next;
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, next.handle, 0);
      const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
        record.report(`2D WebGL 2 target ${width}×${height} is incomplete (0x${status.toString(16)})`);
      }
    }

    function pointQuadAttributes(base: number): void {
      gl.vertexAttribPointer(ORIGIN_AND_X, 4, gl.FLOAT, false, QUAD_BYTES, base);
      gl.vertexAttribPointer(Y_AND_UV, 4, gl.FLOAT, false, QUAD_BYTES, base + 16);
      gl.vertexAttribPointer(UV_SIZE, 2, gl.FLOAT, false, QUAD_BYTES, base + 32);
      gl.vertexAttribPointer(TINT, 4, gl.FLOAT, false, QUAD_BYTES, base + 40);
    }

    function presentTarget(): void {
      gl.useProgram(present);
      gl.bindVertexArray(emptyArray);
      gl.bindTexture(gl.TEXTURE_2D, target!.handle);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    }

    const white = makeTexture(1, 1);
    writeTexture(white, new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1, 4, 0);

    const base: GlBase2D = {
      record, options, mem, sampler, white, quadArray, emptyArray, timer, arrays, owned,
      get quad() { return quad; },
      get camera() { return camera; },
      get framebuffer() { return framebuffer!; },
      compile, fitTarget, pointQuadAttributes, present: presentTarget, destroyed, lost, inTime,
    };
    /** Loads the variants once; a load that failed is tried again by the next scene that needs them. */
    function loadVariants(startup: Promise<void>[] = []): Promise<GlVariants2D> {
      if (!loading) {
        loading = import('./variants-gl.ts').then(async module => {
          checkActive();
          return variants = await module.createGlVariants2D(base, startup);
        });
        loading.catch(() => { loading = undefined; });
      }
      return loading;
    }
    /** Starts a scene's programs, counted as started in time. */
    function inTime<T>(start: () => T): T {
      checkActive();
      starting++;
      try {
        return start();
      } finally {
        starting--;
      }
    }
    function prepare(loaded: GlVariants2D, styles: SceneStyles2D): Promise<void> | null {
      return inTime(() => loaded.prepareStyles(styles));
    }
    // What an engine declares compiles with it: targets, bloom and hooks need the variants now.
    if (options.renderTargets || options.bloom || options.spriteHookDefinitions?.size) await loadVariants(startup);
    if (!variants?.bloomEnabled && gl.drawingBufferWidth > 0 && gl.drawingBufferHeight > 0) fitTarget(gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    checkGlError(gl, '2D WebGL 2 setup');

    await Promise.all(startup);
    gl.useProgram(null);
    starting = 0;

    return {
      backend: 'webgl2', mem, white, maxTextureSize: caps.maxTextureSize, maxCanvasSize, maxBufferBytes: 0x7fffffff,
      lostWhat: 'WebGL 2 context',
      bloomMode: variants?.bloomMode ?? 'off',
      get bloomRadius() { return variants?.bloomRadius ?? 0; },
      // Without variants the canvas frame is the quad pass and the present pass.
      get passCount() { return variants?.passCount ?? 2; },
      configureBloom(strength, radius) {
        variants?.configureBloom(strength, radius);
        if (strength > 0 && target) {
          release(mem, target);
          target = null;
        }
      },
      get lost() { return record.lost; },
      get gpuErrors() { return record.errorCount; },
      get lateCompiles() { return lateCompiles; },
      software: caps.isSoftware,
      get gpuPassMs() { return timer?.samples ? timer.ms : null; },
      get gpuSamples() { return timer?.samples ?? 0; },
      get gpuSampleFrame() { return timer?.frame ?? 0; },
      makeTexture,
      // The unpack state set above keeps the bitmap's straight alpha and its bytes; UNPACK_ROW_LENGTH is back at 0.
      uploadImage(bitmap) {
        const texture = makeTexture(bitmap.width, bitmap.height);
        gl.bindTexture(gl.TEXTURE_2D, texture.texture.handle);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, bitmap);
        return texture;
      },
      writeTexture,
      releaseTexture(texture) {
        variants?.releaseTexture(texture);
        release(mem, texture.texture);
      },
      createQuadBuffer(sceneMem, bytes) {
        const buffer = createGlBuffer(record, sceneMem, '2d instances', bytes, gl.ARRAY_BUFFER);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        return buffer;
      },
      // Maps and hooks bind at draw time; their programs compiled with the engine and the scene (prepareStyles). Each
      // batch uploads its record's words as uniforms, so words changed in place reach the next draw without a write.
      prepareColorMap() {},
      writeColorMap() {},
      releaseColorMap() {},
      prepareStyles(styles) {
        // Blend modes are GL state. Only a scene that declares a program loads the variants and compiles one.
        let pending: Promise<void | null> | null = null;
        if (styles.emission || styles.shapeBlends || styles.maps || styles.features) {
          pending = variants ? prepare(variants, styles) : loadVariants().then(loaded => prepare(loaded, styles));
        }
        return Promise.resolve(pending).then(checkActive);
      },
      draw(scene: DrawScene<GlTextureRecord, GlBuffer>, projection, upload, frame, destination, pixelWorld) {
        if (variants) return variants.draw(scene, projection, upload, frame, destination, pixelWorld);
        // Without variants a scene draws quads on the canvas, in any blend mode: anything else was declared and loaded them.
        const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
        fitTarget(width, height);
        timer?.begin(frame);
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.viewport(0, 0, width, height);
        const c = scene.clear;
        clear[0] = c.r; clear[1] = c.g; clear[2] = c.b; clear[3] = c.a;
        gl.clearBufferfv(gl.COLOR, 0, clear);
        gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
        if (upload > 0) {
          const start = scene.firstUpload * QUAD_BYTES;
          gl.bufferSubData(gl.ARRAY_BUFFER, start, scene.upload, start / 4, upload / 4);
        }
        if (scene.batchCount > 0) {
          gl.useProgram(quad);
          gl.uniform4f(camera, projection[0], projection[1], projection[2], projection[3]);
          gl.bindVertexArray(quadArray);
          gl.enable(gl.BLEND);
          let currentBlend = 0;
          for (let i = 0; i < scene.batchCount; i++) {
            const blend = scene.batchBlend?.[i] ?? 0;
            if (blend !== currentBlend) {
              gl.blendFuncSeparate(blend === 2 ? gl.DST_COLOR : gl.ONE, blend === 1 ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA,
                gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
              currentBlend = blend;
            }
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            gl.bindTexture(gl.TEXTURE_2D, scene.batchTexture[i]!.texture.handle);
            pointQuadAttributes(start * QUAD_BYTES);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
          }
          if (currentBlend !== 0) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.BLEND);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        presentTarget();
        timer?.end();
        return 0;
      },
      readTexture(target, out) { return variants!.readTexture(target, out); },
      destroy() {
        releaseScope(mem);
        deleteObjects();
        destroyGl(record);
      },
    };
  } catch (error) {
    releaseScope(mem);
    deleteObjects();
    throw error;
  }
}
