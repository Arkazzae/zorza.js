import { EngineError } from '../core/assert.ts';
import { bloomMipSizes } from '../gpu/bloom-size.ts';
import { dropProgram, finishPrograms, programsSettled, startProgram, type GlBase, type StartedProgram } from '../gpu/gl.ts';
import { createMemory, releaseScope, type GlTexture, type GpuMemory } from '../gpu/resources.ts';
import { createGlTexture } from '../gpu/resources-gl.ts';
import type { BloomConfig2D } from './bloom-options.ts';
import {
  BLOOM_DOWN_2D_GLSL, BLOOM_FIRST_2D_GLSL, BLOOM_FIRST_HDR_2D_GLSL, BLOOM_PRESENT_2D_GLSL, BLOOM_UP_2D_GLSL,
  BLOOM_VERTEX_2D_GLSL,
} from './bloom-gl-shaders.ts';

interface BloomLevel {
  readonly texture: GlTexture;
  readonly framebuffer: WebGLFramebuffer;
  readonly width: number;
  readonly height: number;
}

interface BloomFrame {
  readonly width: number;
  readonly height: number;
  readonly mem: GpuMemory;
  readonly color: GlTexture;
  readonly emissive: GlTexture | null;
  readonly framebuffer: WebGLFramebuffer;
  readonly levels: BloomLevel[];
  readonly attachments: WebGLFramebuffer[];
}

export async function makeBloomGl2D(owner: GlBase, mem: GpuMemory, config: BloomConfig2D) {
  const { gl } = owner;
  // The advertised extension must be enabled before attaching half-float colour.
  const hdr = owner.caps.floatColor && !config.forceSdr && gl.getExtension('EXT_color_buffer_float') !== null;
  const chainFormat = hdr ? gl.RGBA16F : gl.RGBA8;
  const bytes = hdr ? 8 : 4;
  const programs: WebGLProgram[] = [];
  const frames = new Map<object, BloomFrame>();
  const onCanvas = {};
  const empty = new Float32Array(4);
  let sampler: WebGLSampler | null = null;
  let strength = config.strength, radius = config.radius;

  // The four programs go to the driver together and are checked once it is done with them, at engine creation.
  let started: StartedProgram[] = [];

  function deleteFrame(frame: BloomFrame): void {
    if (!owner.lost) for (const fbo of frame.attachments) gl.deleteFramebuffer(fbo);
    releaseScope(frame.mem);
  }

  function remove(key: object): void {
    const frame = frames.get(key);
    if (frame) deleteFrame(frame);
    frames.delete(key);
  }

  function makeFrame(width: number, height: number, key: object): BloomFrame {
    const scope = createMemory(mem);
    const attachments: WebGLFramebuffer[] = [];
    function texture(label: string, w: number, h: number, format: GLenum, bpp: number): GlTexture {
      return createGlTexture(owner, scope, { label, width: w, height: h, internalFormat: format, bytesPerTexel: bpp }, 'target');
    }
    function attach(color: GlTexture, emission?: GlTexture | null): WebGLFramebuffer {
      const framebuffer = gl.createFramebuffer();
      if (!framebuffer) throw new EngineError('WebGL could not create a 2D bloom framebuffer');
      attachments.push(framebuffer);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, color.handle, 0);
      if (emission) {
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, emission.handle, 0);
        gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      }
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new EngineError('WebGL 2D bloom framebuffer is incomplete');
      return framebuffer;
    }
    try {
      const color = texture('2D bloom scene', width, height, hdr ? chainFormat : gl.SRGB8_ALPHA8, bytes);
      const emissive = hdr ? null : texture('2D SDR emission', width, height, gl.RGBA8, 4);
      const framebuffer = attach(color, emissive);
      const levels = bloomMipSizes(width, height, config.divisor, config.levels).map(([width, height], i) => {
        const level = texture(`2D bloom level ${i}`, width, height, chainFormat, bytes);
        return { texture: level, framebuffer: attach(level), width, height };
      });
      const frame = { width, height, mem: scope, color, emissive, framebuffer, levels, attachments };
      remove(key);
      frames.set(key, frame);
      return frame;
    } catch (problem) {
      if (!owner.lost) for (const fbo of attachments) gl.deleteFramebuffer(fbo);
      releaseScope(scope);
      throw problem;
    } finally {
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    }
  }

  function deleteObjects(): void {
    for (const key of frames.keys()) remove(key);
    if (!owner.lost) {
      for (const s of started) dropProgram(gl, s);
      for (const program of programs) gl.deleteProgram(program);
      if (sampler) gl.deleteSampler(sampler);
    }
    started = [];
    programs.length = 0;
    sampler = null;
  }

  try {
    started = [
      startProgram(gl, '2D bloom first', BLOOM_VERTEX_2D_GLSL, hdr ? BLOOM_FIRST_HDR_2D_GLSL : BLOOM_FIRST_2D_GLSL),
      startProgram(gl, '2D bloom down', BLOOM_VERTEX_2D_GLSL, BLOOM_DOWN_2D_GLSL),
      startProgram(gl, '2D bloom up', BLOOM_VERTEX_2D_GLSL, BLOOM_UP_2D_GLSL),
      startProgram(gl, '2D bloom present', BLOOM_VERTEX_2D_GLSL, BLOOM_PRESENT_2D_GLSL),
    ];
    await programsSettled(gl, owner.caps.parallelCompile, started);
    const batch = started;
    started = [];
    programs.push(...finishPrograms(gl, batch));
    for (const program of programs) {
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'src'), 0);
    }
    const [first, down, up, output] = programs;
    const glowStrength = gl.getUniformLocation(output, 'strength');
    const encodeSrgb = gl.getUniformLocation(output, 'encodeSrgb');
    gl.uniform1i(gl.getUniformLocation(output, 'bloom'), 1);
    gl.useProgram(null);
    sampler = gl.createSampler();
    if (!sampler) throw new EngineError('WebGL could not create the 2D bloom sampler');
    gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

    return {
      get enabled() { return strength > 0; },
      get radius() { return radius; },
      hdr,
      configure(nextStrength: number, nextRadius: number) {
        strength = nextStrength;
        radius = nextRadius;
        if (strength === 0) for (const key of frames.keys()) remove(key);
      },
      remove,
      destroy: deleteObjects,
      /** Explicit resize or first active render to this viewport. */
      frame(width: number, height: number, key = onCanvas): BloomFrame {
        const previous = frames.get(key);
        if (previous?.width === width && previous.height === height) return previous;
        return makeFrame(width, height, key);
      },
      clearEmission() {
        if (!hdr) gl.clearBufferfv(gl.COLOR, 1, empty);
      },
      encode(frame: BloomFrame, vao: WebGLVertexArrayObject, destination: WebGLFramebuffer | null): number {
        gl.bindVertexArray(vao);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindSampler(0, sampler);
        gl.disable(gl.BLEND);
        const { levels } = frame;
        let source = frame.emissive ?? frame.color;
        for (let i = 0; i < levels.length; i++) {
          const level = levels[i];
          if (i <= 1) gl.useProgram(i === 0 ? first : down);
          gl.bindFramebuffer(gl.FRAMEBUFFER, level.framebuffer);
          gl.viewport(0, 0, level.width, level.height);
          gl.bindTexture(gl.TEXTURE_2D, source.handle);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          source = level.texture;
        }
        const upCount = radius > 0 ? levels.length - 1 : 0;
        if (upCount > 0) {
          gl.enable(gl.BLEND);
          gl.blendColor(0, 0, 0, radius);
          gl.blendFunc(gl.CONSTANT_ALPHA, gl.ONE_MINUS_CONSTANT_ALPHA);
          gl.useProgram(up);
          for (let i = upCount - 1; i >= 0; i--) {
            const level = levels[i];
            gl.bindFramebuffer(gl.FRAMEBUFFER, level.framebuffer);
            gl.viewport(0, 0, level.width, level.height);
            gl.bindTexture(gl.TEXTURE_2D, levels[i + 1].texture.handle);
            gl.drawArrays(gl.TRIANGLES, 0, 3);
          }
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.BLEND);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, destination);
        gl.viewport(0, 0, frame.width, frame.height);
        gl.useProgram(output);
        gl.uniform1f(glowStrength, strength);
        gl.uniform1i(encodeSrgb, destination === null ? 1 : 0);
        gl.bindTexture(gl.TEXTURE_2D, frame.color.handle);
        gl.activeTexture(gl.TEXTURE1);
        gl.bindSampler(1, sampler);
        gl.bindTexture(gl.TEXTURE_2D, levels[0].texture.handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        return levels.length + upCount + 1;
      },
    };
  } catch (problem) {
    deleteObjects();
    throw problem;
  }
}
