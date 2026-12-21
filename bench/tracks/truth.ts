// The reference object IDs and linear depth of a track frame, rasterised by a pass of its own from the fixture's plain
// data: every placement, one sample per pixel centre, no culling by anything but the view volume. It shares no code
// with the engine's visibility, so a surface the engine fails to draw is still here. It is written twice, here for
// WebGL 2 and in truth-webgpu.ts, because Chrome on Linux offers the API under test but not reliably the other.
// Alpha-masked materials are cut out with a bilinear fetch of the base texture's first level, which differs from the
// engine's mipmapped coverage at small sizes.

import { create, mul } from '../../src/core/math/mat4.ts';
import type { FrameArrays, Scene } from '../shared/types.ts';

export interface Truth {
  /** Metres along the view axis; 0 where nothing is. Rows top to bottom. */
  readonly depth: Float32Array;
  /** Placement + 1: statics first, then moving instances; 0 where nothing is. */
  readonly id: Uint32Array;
}

export interface TruthPass {
  /** The frame seen with `proj` and `view`, `jitter` in pixels (+X right, +Y down) as the engine applies it. */
  render(proj: Float32Array, view: Float32Array, jitter: readonly [number, number], near: number): Promise<Truth>;
  destroy(): void;
}

/** The placements of one mesh and material, drawn instanced. */
export interface TruthBatch {
  readonly mesh: number;
  readonly material: number;
  /** 8 floats per placement (StaticSet.trs); rewritten from the frame arrays when `first` is not null. */
  readonly trs: Float32Array<ArrayBuffer>;
  readonly ids: Uint32Array<ArrayBuffer>;
  /** The batch's first moving instance, or null for statics. */
  readonly first: number | null;
}

export function truthBatches(scene: Scene): TruthBatch[] {
  const statics = scene.statics, moving = scene.instances;
  const batches: TruthBatch[] = [];
  const groups = new Map<number, number[]>();
  for (let i = 0; i < statics.count; i++) {
    const k = statics.mesh[i] * scene.materials.length + statics.material[i];
    let list = groups.get(k);
    if (!list) groups.set(k, list = []);
    list.push(i);
  }
  for (const list of groups.values()) {
    const trs = new Float32Array(list.length * 8), ids = new Uint32Array(list.length);
    list.forEach((i, n) => { trs.set(statics.trs.subarray(i * 8, i * 8 + 8), n * 8); ids[n] = i + 1; });
    batches.push({ mesh: statics.mesh[list[0]], material: statics.material[list[0]], trs, ids, first: null });
  }
  // Moving instances are grouped by mesh already.
  for (let i = 0; moving && i < moving.count;) {
    let end = i + 1;
    while (end < moving.count && moving.mesh[end] === moving.mesh[i]) end++;
    const ids = Uint32Array.from({ length: end - i }, (_, n) => statics.count + i + n + 1);
    batches.push({ mesh: moving.mesh[i], material: moving.materialOfMesh[moving.mesh[i]], trs: new Float32Array((end - i) * 8), ids, first: i });
    i = end;
  }
  return batches;
}

/** taa-math.ts taaBeginFrame: the jitter as a translation of NDC after the projection, then the view. */
export function jitteredViewProj(out: Float32Array, proj: Float32Array, view: Float32Array, jitter: readonly [number, number], width: number, height: number): Float32Array {
  const jx = 2 * jitter[0] / width, jy = -2 * jitter[1] / height;
  const jittered = new Float32Array(proj);
  for (let k = 0; k < 4; k++) { jittered[k * 4] += jx * proj[k * 4 + 3]; jittered[k * 4 + 1] += jy * proj[k * 4 + 3]; }
  return mul(out, jittered, view) as Float32Array;
}

const VERTEX = `#version 300 es
layout(location = 0) in vec3 position;
layout(location = 1) in vec2 uv;
layout(location = 2) in vec4 place;
layout(location = 3) in vec4 rotation;
layout(location = 4) in uint id;
uniform mat4 viewProj;
uniform float near;
out vec2 vUv;
flat out uint vId;
void main() {
  vec3 p = position * place.w;
  p += 2.0 * cross(rotation.xyz, cross(rotation.xyz, p) + rotation.w * p);
  vec4 clip = viewProj * vec4(p + place.xyz, 1.0);
  // z = w - 2 near puts the near plane at NDC -1 and leaves the rest inside; the depth test reads gl_FragDepth.
  gl_Position = vec4(clip.xy, clip.w - 2.0 * near, clip.w);
  vUv = uv;
  vId = id;
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp int;
uniform sampler2D map;
uniform float cutoff;
uniform float near;
in vec2 vUv;
flat in uint vId;
layout(location = 0) out uint outId;
layout(location = 1) out float outDepth;
void main() {
  if (cutoff > 0.0 && texture(map, vUv).a < cutoff) discard;
  gl_FragDepth = near * gl_FragCoord.w;
  outId = vId;
  outDepth = 1.0 / gl_FragCoord.w;
}`;

interface Batch {
  readonly vao: WebGLVertexArrayObject;
  readonly indices: number;
  readonly type: number;
  readonly cutoff: number;
  readonly map: WebGLTexture | null;
  readonly count: number;
  readonly places: WebGLBuffer;
  readonly source: TruthBatch;
}

export function createTruthPass(scene: Scene, arrays: FrameArrays, width: number, height: number): TruthPass {
  const canvas = new OffscreenCanvas(width, height);
  const gl = canvas.getContext('webgl2', { antialias: false })!;
  if (!gl || !gl.getExtension('EXT_color_buffer_float')) throw new Error(`the reference pass needs WebGL 2 with float targets (context ${gl ? 'without EXT_color_buffer_float' : 'refused'})`);
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, VERTEX], [gl.FRAGMENT_SHADER, FRAGMENT]] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(`reference pass: ${gl.getProgramInfoLog(program)}`);
  const uViewProj = gl.getUniformLocation(program, 'viewProj'), uNear = gl.getUniformLocation(program, 'near');
  const uCutoff = gl.getUniformLocation(program, 'cutoff');

  const fbo = gl.createFramebuffer()!;
  gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
  const attach = (point: number, format: number): void => {
    const buffer = gl.createRenderbuffer()!;
    gl.bindRenderbuffer(gl.RENDERBUFFER, buffer);
    gl.renderbufferStorage(gl.RENDERBUFFER, format, width, height);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, point, gl.RENDERBUFFER, buffer);
  };
  attach(gl.COLOR_ATTACHMENT0, gl.R32UI);
  attach(gl.COLOR_ATTACHMENT1, gl.R32F);
  attach(gl.DEPTH_ATTACHMENT, gl.DEPTH_COMPONENT32F);
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) throw new Error('reference pass: incomplete targets');

  const textures = scene.textures.map(t => {
    const texture = gl.createTexture()!;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, t.width, t.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, t.pixels);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    return texture;
  });

  const buffer = (target: number, data: ArrayBufferView, usage: number = gl.STATIC_DRAW): WebGLBuffer => {
    const b = gl.createBuffer()!;
    gl.bindBuffer(target, b);
    gl.bufferData(target, data as ArrayBufferView<ArrayBuffer>, usage);
    return b;
  };
  const floatAttribute = (location: number, b: WebGLBuffer, size: number, stride: number, offset: number, divisor: number): void => {
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.enableVertexAttribArray(location);
    gl.vertexAttribPointer(location, size, gl.FLOAT, false, stride, offset);
    gl.vertexAttribDivisor(location, divisor);
  };

  const batches: Batch[] = truthBatches(scene).map(t => {
    const mesh = scene.meshes[t.mesh], m = scene.materials[t.material];
    const vao = gl.createVertexArray()!;
    gl.bindVertexArray(vao);
    floatAttribute(0, buffer(gl.ARRAY_BUFFER, mesh.positions), 3, 0, 0, 0);
    floatAttribute(1, buffer(gl.ARRAY_BUFFER, mesh.uvs), 2, 0, 0, 0);
    const places = buffer(gl.ARRAY_BUFFER, t.trs, t.first === null ? gl.STATIC_DRAW : gl.DYNAMIC_DRAW);
    floatAttribute(2, places, 4, 32, 0, 1);
    floatAttribute(3, places, 4, 32, 16, 1);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer(gl.ARRAY_BUFFER, t.ids));
    gl.enableVertexAttribArray(4);
    gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, 0, 0);
    gl.vertexAttribDivisor(4, 1);
    buffer(gl.ELEMENT_ARRAY_BUFFER, mesh.indices);
    gl.bindVertexArray(null);
    return {
      vao, indices: mesh.indices.length, type: mesh.indices instanceof Uint32Array ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT,
      cutoff: m.alpha?.mode === 'mask' ? m.alpha.cutoff : -1, map: m.map === undefined ? null : textures[m.map],
      count: t.ids.length, places, source: t,
    };
  });

  const viewProj = create() as Float32Array;
  const ids = new Uint32Array(width * height * 4), depths = new Float32Array(width * height * 4);
  return {
    async render(proj, view, jitter, near) {
      jitteredViewProj(viewProj, proj, view, jitter, width, height);

      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
      gl.viewport(0, 0, width, height);
      gl.clearBufferuiv(gl.COLOR, 0, [0, 0, 0, 0]);
      gl.clearBufferfv(gl.COLOR, 1, [0, 0, 0, 0]);
      gl.clearBufferfv(gl.DEPTH, 0, [0]);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.GREATER);
      gl.enable(gl.CULL_FACE);
      gl.useProgram(program);
      gl.uniformMatrix4fv(uViewProj, false, viewProj);
      gl.uniform1f(uNear, near);
      for (const b of batches) {
        const { first, trs } = b.source;
        if (first !== null) {
          trs.set(arrays.instanceTrs.subarray(first * 8, (first + b.count) * 8));
          gl.bindBuffer(gl.ARRAY_BUFFER, b.places);
          gl.bufferSubData(gl.ARRAY_BUFFER, 0, trs);
        }
        gl.uniform1f(uCutoff, b.cutoff);
        gl.bindTexture(gl.TEXTURE_2D, b.map);
        gl.bindVertexArray(b.vao);
        gl.drawElementsInstanced(gl.TRIANGLES, b.indices, b.type, 0, b.count);
      }
      gl.bindVertexArray(null);

      const id = new Uint32Array(width * height), depth = new Float32Array(width * height);
      gl.readBuffer(gl.COLOR_ATTACHMENT0);
      gl.readPixels(0, 0, width, height, gl.RGBA_INTEGER, gl.UNSIGNED_INT, ids);
      gl.readBuffer(gl.COLOR_ATTACHMENT1);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.FLOAT, depths);
      for (let y = 0; y < height; y++) {
        const row = (height - 1 - y) * width;
        for (let x = 0; x < width; x++) { id[y * width + x] = ids[(row + x) * 4]; depth[y * width + x] = depths[(row + x) * 4]; }
      }
      if (gl.getError() !== gl.NO_ERROR) throw new Error('reference pass: GL error');
      return { depth, id };
    },
    destroy() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}
