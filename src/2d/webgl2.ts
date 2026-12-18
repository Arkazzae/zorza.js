// The WebGL 2 renderer of the 2D engine, drawing what webgpu.ts draws.
//
// Linear-light blending: use SRGB8_ALPHA8 on the drawing buffer where supported. Bloom and older contexts blend
// into a texture of the same format. A present pass fetches each texel (decoded to linear) and encodes it again
// in the shader, so the canvas receives the target's bytes unchanged.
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
  checkGlError, createGl2D, destroyGl, dropProgram, finishProgram, programsSettled, startProgram, type GlBase, type StartedProgram,
} from '../gpu/gl.ts';
import { createMemory, release, releaseScope, type GpuMemory, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import { createGlBuffer, createGlImage } from '../gpu/resources-gl.ts';
import { QUAD_FRAGMENT, QUAD_VERTEX } from './quad-gl-shaders.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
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
  readonly record: GlBase;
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
  readonly framebuffer: WebGLFramebuffer | null;
  compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void): Promise<void>;
  checkActive(): void;
  fitTarget(width: number, height: number): void;
  releaseTarget(): void;
  pointQuadAttributes(base: number): void;
  /** Copies the canvas frame's target to the canvas. */
  present(): void;
}

const ORIGIN_AND_X = 0, Y_AND_UV = 1, UV_SIZE = 2, TINT = 3;

// One triangle over the viewport: (-1, -1), (3, -1), (-1, 3).
const PRESENT_VERTEX = /* glsl */ `#version 300 es
void main(){
  vec2 p=vec2(gl_VertexID<<1&2,gl_VertexID&2);
  gl_Position=vec4(p*2.-1.,0,1);
}
`;

const PRESENT_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D scene;
out vec4 fragColor;
void main(){
  vec3 c=texelFetch(scene,ivec2(gl_FragCoord.xy),0).rgb;
  fragColor=vec4(mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(vec3(.0031308),c)),1);
}
`;

// Newer than some versions of lib.dom. A context without format reporting stays on the texture path.
type Surface = WebGL2RenderingContext & {
  readonly drawingBufferFormat?: GLenum;
  drawingBufferStorage?(format: GLenum, width: number, height: number): void;
};

/**
 * What engine.ts loads of this module: the context's record arrives with the renderer (gpu/backend.ts openBackend), so a
 * WebGPU start downloads none of gl.ts. One object read off the import, so the bundle keeps no namespace of the module.
 */
export const glStart2D = { createGl: createGl2D, destroyGl, createWebGL2Renderer2D };

/** Takes over `record`: a failed start releases what it made, and the caller lets go of the context. */
export async function createWebGL2Renderer2D(record: GlBase, options: RendererOptions2D = {}): Promise<Renderer2D<GlTextureRecord, GlBuffer>> {
  const gl = record.gl as Surface, mem = createMemory();
  const { TEXTURE_2D, FRAMEBUFFER, ARRAY_BUFFER, ONE_MINUS_SRC_ALPHA, FLOAT, ONE, UNPACK_ROW_LENGTH } = gl;
  const programs: WebGLProgram[] = [];
  const arrays: WebGLVertexArrayObject[] = [];
  const owned: { destroy(): void }[] = [];
  let framebuffer: WebGLFramebuffer | null = null, sampler: WebGLSampler | null = null, target: GlTexture | null = null;
  let timer: GlBase2D['timer'] = null;
  let variants: GlVariants2D | undefined, loading: Promise<GlVariants2D> | undefined;
  // Programs the driver has not finished yet. A destroy drops them.
  const pending = new Set<StartedProgram>();
  let direct = false;

  function storage(format: GLenum): void {
    gl.drawingBufferStorage!(format, gl.drawingBufferWidth, gl.drawingBufferHeight);
  }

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
      if (direct && !gl.isContextLost()) storage(gl.RGBA8);
    }
    pending.clear(); programs.length = 0; arrays.length = 0;
    framebuffer = null; sampler = null; target = null;
  }

  const destroyed = (): EngineError => new EngineError('2D engine was destroyed');

  function checkActive(): void {
    if (mem.released) throw destroyed();
    if (record.lost || gl.isContextLost()) throw new EngineError('2D engine lost its WebGL 2 context');
  }

  /** Hand a program to the driver now. Once it settles, check it and let setup read its uniforms. */
  function compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void): Promise<void> {
    const started = startProgram(gl, key, vertex, fragment);
    pending.add(started);
    const stopped = (): boolean => !pending.has(started);
    const done = programsSettled(gl, record.caps.parallelCompile, [started], stopped).then(() => {
      if (stopped()) throw destroyed();
      checkActive();
      pending.delete(started);
      const program = finishProgram(gl, started);
      programs.push(program);
      setup(program);
    });
    // The next program may throw before its caller awaits this one.
    done.catch(() => {});
    return done;
  }

  try {
    // The chosen format survives canvas resizes. Read it once, before making any resources. A canvas can
    // already have an alpha-disabled context. Bloom's final shader always encodes its output itself.
    if (gl.drawingBufferStorage && gl.drawingBufferFormat && gl.getContextAttributes()?.alpha) {
      if (!options.bloom) {
        storage(gl.SRGB8_ALPHA8);
        const error = gl.getError();
        if (error !== gl.INVALID_ENUM && error !== gl.INVALID_OPERATION) checkGlError(gl, '2D WebGL 2 setup', error);
        direct = gl.drawingBufferFormat === gl.SRGB8_ALPHA8;
      } else if (gl.drawingBufferFormat === gl.SRGB8_ALPHA8) storage(gl.RGBA8);
    }
    // Only an engine that samples GPU time loads the timer.
    if (options.timestamps) timer = await import('../gpu/gl-timer.ts').then(m => m.createGlTimer(record));
    const startup: Promise<void>[] = [];
    let quad: WebGLProgram = null!, present: WebGLProgram = null!;
    let camera: WebGLUniformLocation | null = null;
    // Each stock program has one sampler on unit zero, the initial value of a linked sampler uniform.
    startup.push(compile('2D quads', QUAD_VERTEX, QUAD_FRAGMENT, program => {
      quad = program;
      camera = gl.getUniformLocation(program, 'camera');
    }));
    if (!direct) {
      startup.push(compile('2D present', PRESENT_VERTEX, PRESENT_FRAGMENT, program => { present = program; }));
      framebuffer = gl.createFramebuffer();
    }

    // The quad attributes step per instance; each batch points them at its first quad (draw).
    const quadArray = gl.createVertexArray();
    if (quadArray) arrays.push(quadArray);
    const emptyArray = direct ? quadArray : gl.createVertexArray();
    if (!direct && emptyArray) arrays.push(emptyArray);
    sampler = gl.createSampler();
    if (!quadArray || !emptyArray || (!direct && !framebuffer) || !sampler) throw new EngineError('WebGL could not create the 2D objects (context lost?)');
    gl.bindVertexArray(quadArray);
    for (let location = ORIGIN_AND_X; location <= TINT; location++) {
      gl.enableVertexAttribArray(location);
      gl.vertexAttribDivisor(location, 1);
    }
    gl.bindVertexArray(null);

    // Nearest, clamped: WebGPU's default sampler.
    for (const filter of [gl.TEXTURE_MIN_FILTER, gl.TEXTURE_MAG_FILTER]) gl.samplerParameteri(sampler, filter, gl.NEAREST);
    for (const wrap of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T]) gl.samplerParameteri(sampler, wrap, gl.CLAMP_TO_EDGE);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindSampler(0, sampler);
    gl.blendFunc(ONE, ONE_MINUS_SRC_ALPHA);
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
      const texture = createGlImage(record, mem, '2d texture', width, height, gl[formatInfo.internal], formatInfo.bytesPerTexel, renderTarget);
      // engine.ts makes targets only when the engine declared them, which loaded the variants at its creation.
      return renderTarget ? variants!.makeTarget(width, height, format, formatInfo, texture)
        : { width, height, format, formatInfo, texture, framebuffer: null, users: 0 };
    }

    function writeTexture(
      texture: GlTextureRecord, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number,
    ): void {
      gl.bindTexture(TEXTURE_2D, texture.texture.handle);
      const info = texture.formatInfo, external = gl[info.external], element = gl[info.element];
      // UNPACK_ROW_LENGTH counts whole pixels. For a fractional stride, submit one row at a time.
      const whole = stride % info.bytesPerTexel === 0, rows = whole ? height : 1;
      if (whole) gl.pixelStorei(UNPACK_ROW_LENGTH, stride / info.bytesPerTexel);
      for (let row = 0; row < height; row += rows) {
        gl.texSubImage2D(TEXTURE_2D, 0, x, y + row, width, rows, external, element, data, (offset + row * stride) / info.bytesPerElement);
      }
      if (whole) gl.pixelStorei(UNPACK_ROW_LENGTH, 0);
    }

    /** The offscreen target, sized to the canvas: on the first frame and after a resize, never in between. */
    function fitTarget(width: number, height: number): void {
      if (!framebuffer || (target?.width === width && target.height === height)) return;
      release(mem, target);
      target = null;
      const next = createGlImage(record, mem, '2d target', width, height, gl.SRGB8_ALPHA8, 4, true);
      target = next;
      gl.bindFramebuffer(FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(FRAMEBUFFER, gl.COLOR_ATTACHMENT0, TEXTURE_2D, next.handle, 0);
      const status = gl.checkFramebufferStatus(FRAMEBUFFER);
      if (status !== gl.FRAMEBUFFER_COMPLETE && !gl.isContextLost()) {
        record.report(`2D WebGL 2 target ${width}×${height} is incomplete (0x${status.toString(16)})`);
      }
    }

    function pointAttribute(location: number, size: number, offset: number): void {
      gl.vertexAttribPointer(location, size, FLOAT, false, QUAD_BYTES, offset);
    }

    function pointQuadAttributes(base: number): void {
      pointAttribute(ORIGIN_AND_X, 4, base);
      pointAttribute(Y_AND_UV, 4, base + 16);
      pointAttribute(UV_SIZE, 2, base + 32);
      pointAttribute(TINT, 4, base + 40);
    }

    function presentTarget(): void {
      gl.useProgram(present);
      gl.bindVertexArray(emptyArray);
      gl.bindTexture(TEXTURE_2D, target!.handle);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindVertexArray(null);
    }

    const white = makeTexture(1, 1);
    writeTexture(white, new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1, 4, 0);

    const base: GlBase2D = {
      record, options, mem, sampler, white, quadArray, emptyArray, timer, arrays, owned,
      get quad() { return quad; },
      get camera() { return camera; },
      framebuffer,
      releaseTarget() { release(mem, target); target = null; },
      compile, fitTarget, pointQuadAttributes, present: presentTarget, checkActive,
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
    // What an engine declares compiles with it: targets, bloom and hooks need the variants now.
    if (options.renderTargets || options.bloom || options.spriteHookDefinitions?.size) await loadVariants(startup);
    if (!variants?.bloomEnabled) {
      const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
      if (width > 0 && height > 0) fitTarget(width, height);
    }
    gl.bindFramebuffer(FRAMEBUFFER, null);
    checkGlError(gl, '2D WebGL 2 setup');

    await Promise.all(startup);
    gl.useProgram(null);

    return {
      backend: 'webgl2', base, mem, white, maxTextureSize: caps.maxTextureSize, maxCanvasSize, maxBufferBytes: 0x7fffffff,
      lostWhat: 'WebGL 2 context',
      outputs: variants, timer,
      get passCount() { return variants?.passCount ?? (direct ? 1 : 2); },
      get lost() { return record.lost; },
      get gpuErrors() { return record.errorCount; },
      get lateCompiles() { return variants?.lateCompiles ?? 0; },
      fallbackAdapter: caps.isSoftware,
      makeTexture,
      copyImage(record, bitmap, copies) { copies.webgl2(gl, record.texture.handle, bitmap); },
      writeTexture,
      releaseTexture(texture) {
        variants?.releaseTexture(texture);
        release(mem, texture.texture);
      },
      createQuadBuffer(sceneMem, bytes) {
        const buffer = createGlBuffer(record, sceneMem, '2d instances', bytes, ARRAY_BUFFER);
        gl.bindBuffer(ARRAY_BUFFER, null);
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
          pending = variants ? variants.prepareStyles(styles) : loadVariants().then(loaded => loaded.prepareStyles(styles));
        }
        return Promise.resolve(pending).then(checkActive);
      },
      draw(scene: DrawScene<GlTextureRecord, GlBuffer>, projection, upload, frame, destination, pixelWorld) {
        if (variants && !scene.packed) return variants.draw(scene, projection, upload, frame, destination, pixelWorld);
        // Without variants a scene draws quads on the canvas, in any blend mode: anything else was declared and loaded them.
        const width = gl.drawingBufferWidth, height = gl.drawingBufferHeight;
        fitTarget(width, height);
        timer?.begin(frame);
        gl.bindFramebuffer(FRAMEBUFFER, framebuffer);
        gl.viewport(0, 0, width, height);
        gl.clearBufferfv(gl.COLOR, 0, scene.clear);
        gl.bindBuffer(ARRAY_BUFFER, scene.buffer.handle);
        if (upload > 0) {
          const start = scene.firstUpload * QUAD_BYTES;
          gl.bufferSubData(ARRAY_BUFFER, start, scene.upload, start / 4, upload / 4);
        }
        if (scene.packed) scene.packed.draw(scene, projection);
        else if (scene.batchCount > 0) {
          gl.useProgram(quad);
          gl.uniform4fv(camera, projection);
          gl.bindVertexArray(quadArray);
          gl.enable(gl.BLEND);
          let currentBlend = 0;
          for (let i = 0; i < scene.batchCount; i++) {
            const blend = scene.batchBlend?.[i] ?? 0;
            if (blend !== currentBlend) {
              gl.blendFuncSeparate(blend === 2 ? gl.DST_COLOR : ONE, blend === 1 ? ONE : ONE_MINUS_SRC_ALPHA,
                ONE, ONE_MINUS_SRC_ALPHA);
              currentBlend = blend;
            }
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            gl.bindTexture(TEXTURE_2D, scene.batchTexture[i]!.texture.handle);
            pointQuadAttributes(start * QUAD_BYTES);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
          }
          if (currentBlend !== 0) gl.blendFunc(ONE, ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.BLEND);
        }
        gl.bindBuffer(ARRAY_BUFFER, null);
        if (direct) gl.bindVertexArray(null);
        else {
          gl.bindFramebuffer(FRAMEBUFFER, null);
          presentTarget();
        }
        timer?.end();
        return 0;
      },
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
