// The WebGL 2 renderer of the 2D engine, drawing what webgpu.ts draws (docs/development/plan-0.6.0.md, milestone 5).
//
// Linear-light blending: a WebGL drawing buffer is never sRGB, so quads blend into an SRGB8_ALPHA8 target, which
// stores sRGB bytes and blends in linear light as WebGPU's sRGB canvas view does. A present pass fetches each texel
// (decoded to linear) and encodes it again in the shader, so the canvas receives the target's bytes unchanged.
// blitFramebuffer is not used: its sRGB conversion differs between implementations.
//
// WebGL 2 has no first-instance draw parameter, so each batch points the instanced attributes at its first quad.
// Pixel rows: textures upload top row first and sample with v = 0 at that row, as on WebGPU; the target and the
// canvas share GL's bottom-left origin, so the present pass copies pixel for pixel.

import { EngineError } from '../core/assert.ts';
import { checkGlError, destroyGl, linkProgram, type Gl } from '../gpu/gl.ts';
import { createGlBuffer, createGlTexture, createMemory, release, releaseScope, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene, type Pixels2D, type TextureRecord } from './scene.ts';

export interface GlTextureRecord extends TextureRecord {
  readonly texture: GlTexture;
  readonly framebuffer: WebGLFramebuffer | null;
  readback?: GlBuffer;
}

const ORIGIN_AND_X = 0, Y_AND_UV = 1, UV_SIZE = 2, TINT = 3;

const QUAD_VERTEX = /* glsl */ `#version 300 es
layout(location = 0) in vec4 originAndX;
layout(location = 1) in vec4 yAndUv;
layout(location = 2) in vec2 uvSize;
layout(location = 3) in vec4 tint;
uniform vec4 camera;
out vec2 uv;
flat out vec4 color;

const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));

void main() {
  vec2 corner = corners[gl_VertexID];
  vec2 world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  gl_Position = vec4(world * camera.xy + camera.zw, 0.0, 1.0);
  uv = yAndUv.zw + uvSize * corner;
  color = tint;
}
`;

const QUAD_FRAGMENT = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
in vec2 uv;
flat in vec4 color;
out vec4 fragColor;

void main() {
  vec4 c = texture(source, uv) * color;
  fragColor = vec4(c.rgb * c.a, c.a);
}
`;

const PRESENT_VERTEX = /* glsl */ `#version 300 es
void main() {
  // One triangle over the viewport: (-1, -1), (3, -1), (-1, 3).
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

/** Takes over `record`: a failed start releases what it made, and the caller lets go of the context. */
export async function createWebGL2Renderer2D(record: Gl, _options: RendererOptions2D = {}): Promise<Renderer2D<GlTextureRecord, GlBuffer>> {
  const gl = record.gl, mem = createMemory();
  const programs: WebGLProgram[] = [];
  const arrays: WebGLVertexArrayObject[] = [];
  const targetFrames = new Set<WebGLFramebuffer>();
  const captureFences = new Set<WebGLSync>();
  let framebuffer: WebGLFramebuffer | null = null, sampler: WebGLSampler | null = null, target: GlTexture | null = null;
  const clear = new Float32Array(4);

  function deleteObjects(): void {
    // After a loss these objects died with the context; a restored context may serve another engine by now.
    if (!record.lost) {
      for (const program of programs) gl.deleteProgram(program);
      for (const array of arrays) gl.deleteVertexArray(array);
      gl.deleteFramebuffer(framebuffer);
      for (const target of targetFrames) gl.deleteFramebuffer(target);
      for (const fence of captureFences) gl.deleteSync(fence);
      gl.deleteSampler(sampler);
    }
    programs.length = 0; arrays.length = 0; targetFrames.clear(); captureFences.clear();
    framebuffer = null; sampler = null; target = null;
  }

  try {
    const quad = linkProgram(gl, '2D quads', QUAD_VERTEX, QUAD_FRAGMENT);
    programs.push(quad);
    const present = linkProgram(gl, '2D present', PRESENT_VERTEX, PRESENT_FRAGMENT);
    programs.push(present);
    const camera = gl.getUniformLocation(quad, 'camera');
    gl.useProgram(quad);
    gl.uniform1i(gl.getUniformLocation(quad, 'source'), 0);
    gl.useProgram(present);
    gl.uniform1i(gl.getUniformLocation(present, 'scene'), 0);
    gl.useProgram(null);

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

    function makeTexture(width: number, height: number, renderTarget = false): GlTextureRecord {
      const texture = createGlTexture(record, mem, { label: '2d texture', width, height, internalFormat: gl.SRGB8_ALPHA8, bytesPerTexel: 4 },
        renderTarget ? 'target' : 'texture');
      if (!renderTarget) return { width, height, texture, framebuffer: null, users: 0 };
      const target = gl.createFramebuffer();
      try {
        if (!target) throw new EngineError('2D WebGL 2 could not create a framebuffer');
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.handle, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) throw new EngineError('2D WebGL 2 render target is incomplete');
        targetFrames.add(target);
        return { width, height, renderTarget, texture, framebuffer: target, users: 0 };
      } catch (error) {
        if (target) gl.deleteFramebuffer(target);
        release(mem, texture);
        throw error;
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    }

    function writeTexture(
      texture: GlTextureRecord, data: Pixels2D, x: number, y: number, width: number, height: number, stride: number, offset: number,
    ): void {
      gl.bindTexture(gl.TEXTURE_2D, texture.texture.handle);
      if (stride % 4 === 0) {
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, stride / 4);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, width, height, gl.RGBA, gl.UNSIGNED_BYTE, data, offset);
        gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
      } else {
        // UNPACK_ROW_LENGTH counts whole pixels: a stride that is not one takes a row at a time.
        for (let row = 0; row < height; row++) {
          gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y + row, width, 1, gl.RGBA, gl.UNSIGNED_BYTE, data, offset + row * stride);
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

    const white = makeTexture(1, 1);
    writeTexture(white, new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1, 4, 0);
    if (gl.drawingBufferWidth > 0 && gl.drawingBufferHeight > 0) fitTarget(gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    checkGlError(gl, '2D WebGL 2 setup');

    return {
      backend: 'webgl2', mem, white, maxTextureSize: caps.maxTextureSize, maxCanvasSize, maxBufferBytes: 0x7fffffff,
      lostWhat: 'WebGL 2 context',
      get lost() { return record.lost; },
      get gpuErrors() { return record.errorCount; },
      // Every program is linked above; none is ever made during a frame.
      lateCompiles: 0,
      software: caps.isSoftware,
      gpuPassMs: null, gpuSamples: 0, gpuSampleFrame: 0,
      makeTexture,
      writeTexture,
      releaseTexture(texture) {
        if (texture.framebuffer && targetFrames.delete(texture.framebuffer) && !record.lost) gl.deleteFramebuffer(texture.framebuffer);
        release(mem, texture.texture);
        if (texture.readback) release(mem, texture.readback);
      },
      createQuadBuffer(sceneMem, bytes) {
        const buffer = createGlBuffer(record, sceneMem, '2d instances', bytes, gl.ARRAY_BUFFER);
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        return buffer;
      },
      draw(scene: DrawScene<GlTextureRecord, GlBuffer>, projection, upload, _frame, destination) {
        // The drawing buffer can be smaller than the canvas attributes request.
        const width = destination?.width ?? gl.drawingBufferWidth;
        const height = destination?.height ?? gl.drawingBufferHeight;
        if (!destination) fitTarget(width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, destination?.framebuffer ?? framebuffer);
        gl.viewport(0, 0, width, height);
        const c = scene.clear;
        clear[0] = c.r; clear[1] = c.g; clear[2] = c.b; clear[3] = c.a;
        gl.clearBufferfv(gl.COLOR, 0, clear);
        gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
        if (upload > 0) gl.bufferSubData(gl.ARRAY_BUFFER, 0, scene.upload, 0, upload / 4);
        if (scene.batchCount > 0) {
          gl.useProgram(quad);
          // Offscreen textures keep the top world row at v=0, just like uploaded textures.
          const y = destination ? -1 : 1;
          gl.uniform4f(camera, projection[0], y * projection[1], projection[2], y * projection[3]);
          gl.bindVertexArray(quadArray);
          gl.enable(gl.BLEND);
          for (let i = 0; i < scene.batchCount; i++) {
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            const base = start * QUAD_BYTES;
            gl.bindTexture(gl.TEXTURE_2D, scene.batchTexture[i]!.texture.handle);
            gl.vertexAttribPointer(ORIGIN_AND_X, 4, gl.FLOAT, false, QUAD_BYTES, base);
            gl.vertexAttribPointer(Y_AND_UV, 4, gl.FLOAT, false, QUAD_BYTES, base + 16);
            gl.vertexAttribPointer(UV_SIZE, 2, gl.FLOAT, false, QUAD_BYTES, base + 32);
            gl.vertexAttribPointer(TINT, 4, gl.FLOAT, false, QUAD_BYTES, base + 40);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
          }
          gl.disable(gl.BLEND);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (destination) {
          gl.bindVertexArray(null);
          return;
        }
        gl.useProgram(present);
        gl.bindVertexArray(emptyArray);
        gl.bindTexture(gl.TEXTURE_2D, target!.handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
      },
      async readTexture(target, out) {
        const { width, height } = target;
        const buffer = target.readback ??= createGlBuffer(record, mem, '2D capture readback', width * height * 4, gl.PIXEL_PACK_BUFFER);
        gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
        const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (!fence) throw new EngineError('2D WebGL 2 could not create a capture fence');
        captureFences.add(fence);
        gl.flush();
        try {
          let status: GLenum;
          do {
            await new Promise<void>(resolve => setTimeout(resolve, 0));
            if (mem.released) throw new EngineError('2D engine was destroyed');
            if (record.lost || gl.isContextLost()) throw new EngineError('2D engine lost its WebGL 2 context');
            status = gl.clientWaitSync(fence, 0, 0);
          } while (status === gl.TIMEOUT_EXPIRED);
          if (status === gl.WAIT_FAILED) throw new EngineError('2D WebGL 2 capture fence failed');
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle);
          try {
            gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out, 0, width * height * 4);
          } finally {
            gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
          }
          return out;
        } finally {
          if (captureFences.delete(fence) && !record.lost && !gl.isContextLost()) gl.deleteSync(fence);
        }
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
