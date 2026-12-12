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

import { EngineError, fail } from '../core/assert.ts';
import {
  checkGlError, destroyGl, dropProgram, finishProgram, programsSettled, startProgram, type Gl, type StartedProgram,
} from '../gpu/gl.ts';
import { createGlBuffer, createGlTexture, createMemory, release, releaseScope, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';
import { spriteHookArguments, type SpriteHookDef2D } from './sprite-hook-record.ts';
import { colorMapGlsl } from './color-map-gl-shaders.ts';
import { MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { textureFormatInfo, type TextureFormat2D, type TextureFormatInfo2D } from './texture-formats.ts';
import { QUAD_BYTES, type DrawScene, type Pixels2D, type TextureRecord } from './scene.ts';
import { SHAPE_GL_FRAGMENT, SHAPE_GL_VERTEX } from './shape-gl-shaders.ts';
import { SHAPE_BYTES, SHAPE_FLOATS } from './shapes.ts';

export interface GlTextureRecord extends TextureRecord {
  readonly texture: GlTexture;
  readonly format: TextureFormat2D;
  readonly formatInfo: TextureFormatInfo2D;
  readonly framebuffer: WebGLFramebuffer | null;
  readback?: GlBuffer;
}

const ORIGIN_AND_X = 0, Y_AND_UV = 1, UV_SIZE = 2, TINT = 3, EMISSION = 4;

/** `text` with its one `anchor` replaced: a shader that lost or repeats the anchor fails here instead of compiling unedited. */
function editOnce(text: string, anchor: string, by: string): string {
  const at = text.indexOf(anchor);
  if (at < 0 || text.includes(anchor, at + 1)) fail(`2D WebGL 2 shader edit: expected one ${JSON.stringify(anchor)}`);
  return text.slice(0, at) + by + text.slice(at + anchor.length);
}

function quadVertex(emission: boolean): string {
  return /* glsl */ `#version 300 es
layout(location = 0) in vec4 originAndX;
layout(location = 1) in vec4 yAndUv;
layout(location = 2) in vec2 uvSize;
layout(location = 3) in vec4 tint;${emission ? '\nlayout(location = 4) in float emission;\nflat out float glow;' : ''}
uniform vec4 camera;
out vec2 uv;
flat out vec4 color;

const vec2 corners[6] = vec2[6](vec2(0, 0), vec2(1, 0), vec2(0, 1), vec2(0, 1), vec2(1, 0), vec2(1, 1));

void main() {
  vec2 corner = corners[gl_VertexID];
  vec2 world = originAndX.xy + originAndX.zw * corner.x + yAndUv.xy * corner.y;
  gl_Position = vec4(world * camera.xy + camera.zw, 0.0, 1.0);
  uv = yAndUv.zw + uvSize * corner;
  color = tint;${emission ? '\n  glow = emission;' : ''}
}
`;
}

interface GlHookSource2D { readonly definition: SpriteHookDef2D; readonly code: string; readonly entry: string }

function quadFragment(emission: boolean, map?: 'float' | 'uint', hook?: GlHookSource2D, sdrBloom = false): string {
  const sample = hook ? `vec4 c = ${hook.entry}(${spriteHookArguments(hook.definition, 'uv', 'color', emission ? 'glow' : '0.0')}) * color;`
    : map ? 'PaletteSample value = samplePalette(uv);\n  vec4 c = value.color * color;'
      : 'vec4 c = texture(source, uv) * color;';
  const strength = emission ? `glow${map ? ' * value.emission' : ''}` : '0.0';
  return /* glsl */ `#version 300 es
precision highp float;
${hook ? 'precision highp int;\n' + hook.code
    : map ? 'precision highp int;\n' + colorMapGlsl(map === 'uint') : 'uniform highp sampler2D source;'}
in vec2 uv;
flat in vec4 color;${emission ? '\nflat in float glow;' : ''}
${sdrBloom ? 'layout(location = 0) out vec4 fragColor;\nlayout(location = 1) out vec4 bloomEmission;' : 'out vec4 fragColor;'}

void main() {
  ${sample}
  fragColor = vec4(c.rgb * c.a${emission ? ` * (1.0 + ${strength})` : ''}, c.a);${sdrBloom ? `\n  bloomEmission = vec4(c.rgb * c.a * ${strength}, c.a);` : ''}
}
`;
}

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
export async function createWebGL2Renderer2D(record: Gl, options: RendererOptions2D = {}): Promise<Renderer2D<GlTextureRecord, GlBuffer>> {
  const gl = record.gl, mem = createMemory();
  const programs: WebGLProgram[] = [];
  const arrays: WebGLVertexArrayObject[] = [];
  const targetFrames = new Set<WebGLFramebuffer>();
  const captureFences = new Set<WebGLSync>();
  let framebuffer: WebGLFramebuffer | null = null, sampler: WebGLSampler | null = null, target: GlTexture | null = null;
  const clear = new Float32Array(4);
  let passCount = 0;
  let bloom: Awaited<ReturnType<typeof import('./bloom-gl.ts')['makeBloomGl2D']>> | undefined;
  let timer: ReturnType<typeof import('../gpu/gl-timer.ts')['createGlTimer']> = null;
  // Programs handed to the driver and not yet checked, which a destroy drops; and the late-compile ledger: every
  // program starts at engine creation or in a scene's creation (loading), and one started otherwise counts as late.
  const pending = new Set<StartedProgram>();
  const compiling = new Map<string, Promise<void>>();
  let loading = 1, lateCompiles = 0;

  function deleteObjects(): void {
    bloom?.destroy();
    timer?.destroy();
    // After a loss these objects died with the context; a restored context may serve another engine by now.
    if (!record.lost) {
      for (const started of pending) dropProgram(gl, started);
      for (const program of programs) gl.deleteProgram(program);
      for (const array of arrays) gl.deleteVertexArray(array);
      gl.deleteFramebuffer(framebuffer);
      for (const target of targetFrames) gl.deleteFramebuffer(target);
      for (const fence of captureFences) gl.deleteSync(fence);
      gl.deleteSampler(sampler);
    }
    pending.clear(); programs.length = 0; arrays.length = 0; targetFrames.clear(); captureFences.clear();
    framebuffer = null; sampler = null; target = null;
  }

  /**
   * Hands a program to the driver now and checks it once the driver is done (with KHR_parallel_shader_compile without
   * blocking), then `setup` reads its uniforms. Programs started together compile together. A key already compiling
   * is not started twice: its waiters share one promise.
   */
  function compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void, waits: Promise<void>[]): void {
    let done = compiling.get(key);
    if (!done) {
      if (loading === 0) lateCompiles++;
      const started = startProgram(gl, key, vertex, fragment);
      pending.add(started);
      const stopped = (): boolean => !pending.has(started);
      done = programsSettled(gl, record.caps.parallelCompile, [started], stopped).then(() => {
        if (stopped()) throw new EngineError('2D engine was destroyed');
        if (record.lost) throw new EngineError('2D engine lost its WebGL 2 context');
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
    if (options.bloom) bloom = await (await import('./bloom-gl.ts')).makeBloomGl2D(record, mem, options.bloom);
    const sdr = bloom?.hdr === false;
    // Only an engine that samples GPU time loads the timer.
    timer = options.timestamps ? (await import('../gpu/gl-timer.ts')).createGlTimer(record) : null;
    const startup: Promise<void>[] = [];
    let quad: WebGLProgram = null!, present: WebGLProgram = null!, quadSdr: WebGLProgram | null = null;
    let camera: WebGLUniformLocation | null = null, cameraSdr: WebGLUniformLocation | null = null;
    compile('2D quads', quadVertex(false), quadFragment(false), program => {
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
    if (sdr) {
      compile('2D quads with SDR emission', quadVertex(false), quadFragment(false, undefined, undefined, true), program => {
        quadSdr = program;
        cameraSdr = gl.getUniformLocation(program, 'camera');
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
      }, startup);
    }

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
      if (!renderTarget) return { width, height, format, formatInfo, texture, framebuffer: null, users: 0 };
      const target = gl.createFramebuffer();
      try {
        if (!target) throw new EngineError('2D WebGL 2 could not create a framebuffer');
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.handle, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) throw new EngineError('2D WebGL 2 render target is incomplete');
        targetFrames.add(target);
        return { width, height, format, formatInfo, renderTarget, texture, framebuffer: target, users: 0 };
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

    const white = makeTexture(1, 1);
    writeTexture(white, new Uint8Array([255, 255, 255, 255]), 0, 0, 1, 1, 4, 0);
    if (!bloom?.enabled && gl.drawingBufferWidth > 0 && gl.drawingBufferHeight > 0) fitTarget(gl.drawingBufferWidth, gl.drawingBufferHeight);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    checkGlError(gl, '2D WebGL 2 setup');

    /** A vertex array whose first `attributeCount` attributes step per instance, deleted with the engine. */
    function instanceArray(label: string, attributeCount: number): WebGLVertexArrayObject {
      const array = gl.createVertexArray();
      if (!array) throw new EngineError(`WebGL could not create ${label} attributes`);
      arrays.push(array);
      gl.bindVertexArray(array);
      for (let i = 0; i < attributeCount; i++) {
        gl.enableVertexAttribArray(i);
        gl.vertexAttribDivisor(i, 1);
      }
      gl.bindVertexArray(null);
      return array;
    }

    interface QuadProgram { readonly program: WebGLProgram; readonly camera: WebGLUniformLocation | null }
    interface MapProgram extends QuadProgram { readonly lookup: WebGLUniformLocation | null }
    interface HookProgram extends QuadProgram {
      readonly words: WebGLUniformLocation | null;
      readonly derivativeY: WebGLUniformLocation | null;
    }
    // Blend modes are GL state, so programs vary by kind and emission only: slot 1 of each list has emission.
    let emissive: (QuadProgram & { readonly array: WebGLVertexArrayObject }) | undefined;
    let shape: { readonly program: WebGLProgram; readonly array: WebGLVertexArrayObject;
      readonly camera: WebGLUniformLocation | null; readonly pixel: WebGLUniformLocation | null } | undefined;
    const mapPrograms: Record<'float' | 'uint', MapProgram[]> = { float: [], uint: [] };

    function compileEmissive(waits: Promise<void>[]): void {
      if (emissive) return;
      compile('2D emissive quads', quadVertex(true), quadFragment(true, undefined, undefined, sdr), program => {
        const array = instanceArray('2D emissive quads', 5);
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
        gl.useProgram(null);
        emissive = { program, array, camera: gl.getUniformLocation(program, 'camera') };
      }, waits);
    }

    function compileMap(kind: 'float' | 'uint', emission: boolean, waits: Promise<void>[]): void {
      const slot = Number(emission);
      if (mapPrograms[kind][slot]) return;
      compile(`2D ${kind} colour map${emission ? ' with emission' : ''}`, quadVertex(emission), quadFragment(emission, kind, undefined, sdr), program => {
        gl.useProgram(program);
        gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
        gl.uniform1i(gl.getUniformLocation(program, 'palette'), 1);
        gl.uniform1i(gl.getUniformLocation(program, 'emissionPalette'), 2);
        gl.bindSampler(1, sampler);
        gl.bindSampler(2, sampler);
        gl.useProgram(null);
        mapPrograms[kind][slot] = { program, lookup: gl.getUniformLocation(program, 'lookup'), camera: gl.getUniformLocation(program, 'camera') };
      }, waits);
    }

    const hookDefs = options.spriteHookDefinitions;
    const hooks = hookDefs?.size ? new Map<SpriteHookDef2D, { source: GlHookSource2D; programs: HookProgram[] }>() : undefined;
    function compileHook(source: GlHookSource2D, emission: boolean, waits: Promise<void>[]): void {
      const slots = hooks!.get(source.definition)!.programs, slot = Number(emission);
      if (slots[slot]) return;
      const label = `2D sprite hook ${source.definition.name}${emission ? ' with emission' : ''}`;
      compile(label, quadVertex(emission), quadFragment(emission, undefined, source, sdr), program => {
        gl.useProgram(program);
        for (let i = 0; i < source.definition.textures.length; i++) {
          gl.uniform1i(gl.getUniformLocation(program, source.definition.textures[i].name), i);
          gl.bindSampler(i, sampler);
        }
        gl.useProgram(null);
        slots[slot] = { program, words: gl.getUniformLocation(program, 'spriteWords[0]'), camera: gl.getUniformLocation(program, 'camera'),
          derivativeY: gl.getUniformLocation(program, 'spriteDerivativeY') };
      }, waits);
    }
    if (hooks && hookDefs) {
      const { spriteHookGlsl } = await import('./sprite-hook-glsl.ts');
      for (const definition of hookDefs.values()) {
        const source = { definition, ...spriteHookGlsl(definition) };
        hooks.set(definition, { source, programs: [] });
        compileHook(source, false, startup);
      }
    }

    function compileShapes(waits: Promise<void>[]): void {
      if (shape) return;
      // The SDR bloom path adds the emission output that its quads write (quadFragment).
      const fragment = sdr ? editOnce(editOnce(SHAPE_GL_FRAGMENT,
        'out vec4 outColor;', 'layout(location = 0) out vec4 outColor;\nlayout(location = 1) out vec4 bloomEmission;'),
        'outColor = vec4(vTint.rgb * (1.0 + vStyle.w) * alpha, alpha);',
        'outColor = vec4(vTint.rgb * (1.0 + vStyle.w) * alpha, alpha);\n  bloomEmission = vec4(vTint.rgb * vStyle.w * alpha, alpha);')
        : SHAPE_GL_FRAGMENT;
      compile('2D shapes', SHAPE_GL_VERTEX, fragment, program => {
        shape = { program, array: instanceArray('2D shapes', 3), camera: gl.getUniformLocation(program, 'uCamera'),
          pixel: gl.getUniformLocation(program, 'uPixelWorld') };
      }, waits);
    }

    await Promise.all(startup);
    gl.useProgram(null);
    loading = 0;

    function pointQuadAttributes(base: number): void {
      gl.vertexAttribPointer(ORIGIN_AND_X, 4, gl.FLOAT, false, QUAD_BYTES, base);
      gl.vertexAttribPointer(Y_AND_UV, 4, gl.FLOAT, false, QUAD_BYTES, base + 16);
      gl.vertexAttribPointer(UV_SIZE, 2, gl.FLOAT, false, QUAD_BYTES, base + 32);
      gl.vertexAttribPointer(TINT, 4, gl.FLOAT, false, QUAD_BYTES, base + 40);
    }

    return {
      backend: 'webgl2', mem, white, maxTextureSize: caps.maxTextureSize, maxCanvasSize, maxBufferBytes: 0x7fffffff,
      lostWhat: 'WebGL 2 context',
      bloomMode: bloom ? bloom.hdr ? 'hdr' : 'sdr' : 'off',
      get bloomRadius() { return bloom?.radius ?? 0; },
      get passCount() { return passCount; },
      configureBloom(strength, radius) {
        bloom?.configure(strength, radius);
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
      writeTexture,
      releaseTexture(texture) {
        bloom?.remove(texture);
        if (texture.framebuffer && targetFrames.delete(texture.framebuffer) && !record.lost) gl.deleteFramebuffer(texture.framebuffer);
        release(mem, texture.texture);
        if (texture.readback) release(mem, texture.readback);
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
      prepareSpriteHook() {},
      writeSpriteHook() {},
      releaseSpriteHook() {},
      prepareStyles({ emission, shapeBlends, maps }) {
        const waits: Promise<void>[] = [];
        loading++;
        try {
          if (emission) compileEmissive(waits);
          if (maps & MAP_FLOAT) compileMap('float', emission, waits);
          if (maps & MAP_UINT) compileMap('uint', emission, waits);
          if (hooks && emission) for (const state of hooks.values()) compileHook(state.source, true, waits);
          if (shapeBlends) compileShapes(waits);
        } finally {
          loading--;
        }
        return waits.length ? Promise.all(waits).then(() => undefined) : null;
      },
      draw(scene: DrawScene<GlTextureRecord, GlBuffer>, projection, upload, frame, destination, pixelWorld = 1) {
        // The drawing buffer can be smaller than the canvas attributes request.
        const width = destination?.width ?? gl.drawingBufferWidth;
        const height = destination?.height ?? gl.drawingBufferHeight;
        const glowFrame = bloom?.enabled ? bloom.frame(width, height, destination) : null;
        if (!destination && !glowFrame) fitTarget(width, height);
        if (!destination) timer?.begin(frame);
        passCount = 1;
        gl.bindFramebuffer(gl.FRAMEBUFFER, glowFrame?.framebuffer ?? destination?.framebuffer ?? framebuffer);
        gl.viewport(0, 0, width, height);
        const c = scene.clear;
        clear[0] = c.r; clear[1] = c.g; clear[2] = c.b; clear[3] = c.a;
        gl.clearBufferfv(gl.COLOR, 0, clear);
        if (glowFrame) bloom!.clearEmission();
        const baseQuad = glowFrame?.emissive ? quadSdr! : quad;
        const baseCamera = glowFrame?.emissive ? cameraSdr : camera;
        gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
        if (upload > 0) gl.bufferSubData(gl.ARRAY_BUFFER, 0, scene.upload, 0, upload / 4);
        let extraUpload = 0;
        const shapes = scene.shapeStream, emission = scene.emissionBuffer;
        if (emission && upload > 0) {
          gl.bindBuffer(gl.ARRAY_BUFFER, emission.handle);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, scene.uploadEmission!, 0, scene.visible);
          extraUpload += scene.visible * 4;
        }
        if (scene.batchCount > 0 && !shapes && !emission && !scene.batchBlend && !scene.batchEffect) {
          gl.useProgram(baseQuad);
          // Offscreen textures keep the top world row at v=0, just like uploaded textures.
          const y = destination ? -1 : 1;
          gl.uniform4f(baseCamera, projection[0], y * projection[1], projection[2], y * projection[3]);
          gl.bindVertexArray(quadArray);
          gl.enable(gl.BLEND);
          for (let i = 0; i < scene.batchCount; i++) {
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            const base = start * QUAD_BYTES;
            gl.bindTexture(gl.TEXTURE_2D, scene.batchTexture[i]!.texture.handle);
            pointQuadAttributes(base);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
          }
          gl.disable(gl.BLEND);
        } else if (scene.batchCount > 0) {
          const y = destination ? -1 : 1;
          const styledQuad = emission ? emissive!.program : baseQuad;
          let currentProgram: WebGLProgram | undefined, currentBlend = 0;
          gl.enable(gl.BLEND);
          for (let i = 0; i < scene.batchCount; i++) {
            const shapeIndex = (scene.batchShape?.[i] ?? 0) - 1;
            const batch = shapeIndex >= 0 ? shapes!.batches[shapeIndex] : null;
            if (batch && !batch.count) continue;
            const blend = batch?.code ?? scene.batchBlend?.[i] ?? 0;
            if (blend !== currentBlend) {
              gl.blendFuncSeparate(blend === 2 ? gl.DST_COLOR : gl.ONE, blend === 1 ? gl.ONE : gl.ONE_MINUS_SRC_ALPHA,
                gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
              currentBlend = blend;
            }
            if (batch) {
              if (currentProgram !== shape!.program) {
                currentProgram = shape!.program;
                gl.useProgram(currentProgram);
                gl.uniform4f(shape!.camera, projection[0], y * projection[1], projection[2], y * projection[3]);
                gl.uniform1f(shape!.pixel, pixelWorld);
                gl.bindVertexArray(shape!.array);
              }
              gl.bindBuffer(gl.ARRAY_BUFFER, shapes!.buffer.handle);
              const offset = shapes!.offsets[shapeIndex];
              if (batch.dirty) {
                gl.bufferSubData(gl.ARRAY_BUFFER, offset, batch.records, 0, batch.count * SHAPE_FLOATS);
                batch.uploaded();
                extraUpload += batch.count * SHAPE_BYTES;
              }
              for (let location = 0; location < 3; location++) {
                gl.vertexAttribPointer(location, 4, gl.FLOAT, false, SHAPE_BYTES, offset + location * 16);
              }
              gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
            } else {
              const texture = scene.batchTexture[i]!, effect = scene.batchEffect?.[i];
              const map = effect?.kind === 'map' ? effect : undefined, hook = effect?.kind === 'hook' ? effect : undefined;
              const index = emission ? 1 : 0;
              const mapping = map ? mapPrograms[texture.format === 'r16uint' ? 'uint' : 'float'][index] : undefined;
              const hooked = hook ? hooks!.get(hook.definition)!.programs[index] : undefined;
              const selected = mapping?.program ?? hooked?.program ?? styledQuad;
              if (currentProgram !== selected) {
                currentProgram = selected;
                gl.useProgram(selected);
                const uniform = mapping?.camera ?? hooked?.camera ?? (emission ? emissive!.camera : baseCamera);
                gl.uniform4f(uniform, projection[0], y * projection[1], projection[2], y * projection[3]);
                if (hooked && hooked.derivativeY !== null) gl.uniform1f(hooked.derivativeY, -y);
                gl.bindVertexArray(emission ? emissive!.array : quadArray);
              }
              const start = scene.batchStart[i];
              const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
              if (emission) {
                gl.bindBuffer(gl.ARRAY_BUFFER, emission.handle);
                gl.vertexAttribPointer(EMISSION, 1, gl.FLOAT, false, 4, start * 4);
              }
              // Hook-only quads still have the scene's buffer from the pass setup.
              if (shapes || emission || !hooked) gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
              if (map) {
                gl.uniform4fv(mapping!.lookup, map.words);
                gl.activeTexture(gl.TEXTURE1);
                gl.bindTexture(gl.TEXTURE_2D, map.palette.texture.handle);
                gl.activeTexture(gl.TEXTURE2);
                gl.bindTexture(gl.TEXTURE_2D, (map.emission ?? white).texture.handle);
                gl.activeTexture(gl.TEXTURE0);
              } else if (hook) {
                if (hook.words.length) gl.uniform4fv(hooked!.words, hook.words);
                for (let unit = 1; unit < hook.textures.length; unit++) {
                  gl.activeTexture(gl.TEXTURE0 + unit);
                  gl.bindTexture(gl.TEXTURE_2D, hook.textures[unit].texture.handle);
                }
                if (hook.textures.length > 1) gl.activeTexture(gl.TEXTURE0);
              }
              gl.bindTexture(gl.TEXTURE_2D, texture.texture.handle);
              pointQuadAttributes(start * QUAD_BYTES);
              gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
            }
          }
          if (currentBlend !== 0) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          gl.disable(gl.BLEND);
        }
        gl.bindBuffer(gl.ARRAY_BUFFER, null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        if (glowFrame) {
          passCount += bloom!.encode(glowFrame, emptyArray, destination?.framebuffer ?? null);
          gl.bindSampler(0, sampler);
          gl.bindSampler(1, sampler);
          gl.bindVertexArray(null);
          if (!destination) timer?.end();
          return extraUpload;
        }
        if (destination) {
          gl.bindVertexArray(null);
          return extraUpload;
        }
        gl.useProgram(present);
        gl.bindVertexArray(emptyArray);
        gl.bindTexture(gl.TEXTURE_2D, target!.handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.bindVertexArray(null);
        passCount++;
        timer?.end();
        return extraUpload;
      },
      async readTexture(target, out) {
        const { width, height } = target;
        const buffer = target.readback ??= createGlBuffer(record, mem, '2D capture readback', width * height * 4, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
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
            // Leave time for the copy before polling again. Repeated zero-delay
            // polls reach the browser's nested-timer minimum before a large copy completes.
            await new Promise<void>(resolve => setTimeout(resolve, 1));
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
