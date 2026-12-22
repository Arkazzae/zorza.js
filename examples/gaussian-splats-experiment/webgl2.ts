// The splat renderer on WebGL 2 (renderer.ts): as webgpu.ts, with the splat data in an RGBA32UI texture read by
// texelFetch. Clip z stays in GL's -1..1, so reverse-Z depth uses the window range 0.5..1: order is preserved.

import { fail } from '../../src/core/assert.ts';
import { CUTOFF, MAX_SIGMA } from './project.ts';
import type { SplatRenderer, SplatView } from './renderer.ts';

/** Splats per texture row; three texels each. */
const PER_ROW = 682;

const SPLAT_VS = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;
uniform mat4 viewProj;
uniform vec4 frame; // viewport width, height, blur, near
uniform usampler2D splats;
layout(location = 0) in uint index;
out vec4 color;
out vec2 corner;
void main() {
  ivec2 at = ivec2(int(index % ${PER_ROW}u) * 3, int(index / ${PER_ROW}u));
  uvec4 a = texelFetch(splats, at, 0);
  vec4 b = uintBitsToFloat(texelFetch(splats, at + ivec2(1, 0), 0));
  vec4 c = uintBitsToFloat(texelFetch(splats, at + ivec2(2, 0), 0));
  vec4 clip = viewProj * vec4(uintBitsToFloat(a.xyz), 1.0);
  corner = vec2(float(gl_VertexID & 1), float(gl_VertexID >> 1)) * 2.0 - 1.0;
  color = vec4(uvec4(a.w, a.w >> 8, a.w >> 16, a.w >> 24) & 255u) / 255.0;
  if (!(clip.w > frame.w)) { gl_Position = vec4(0.0, 0.0, 2.0, 1.0); return; }
  vec2 ndc = clip.xy / clip.w;
  mat4 m = transpose(viewProj);
  vec3 ju = (m[0].xyz - ndc.x * m[3].xyz) * (0.5 * frame.x / clip.w);
  vec3 jv = (m[1].xyz - ndc.y * m[3].xyz) * (0.5 * frame.y / clip.w);
  mat3 cov = mat3(b.x, b.y, b.z, b.y, b.w, c.x, b.z, c.x, c.y);
  vec3 cu = cov * ju;
  float xx = dot(ju, cu) + frame.z, xy = dot(jv, cu), yy = dot(jv, cov * jv) + frame.z;
  float mean = 0.5 * (xx + yy), spread = length(vec2(0.5 * (xx - yy), xy));
  float major = mean + spread, minor = max(mean - spread, 0.0);
  vec2 axis = xx >= yy ? vec2(major - yy, xy) : vec2(xy, major - xx);
  float norm = length(axis);
  axis = norm > 1e-6 * mean ? axis / norm : vec2(1.0, 0.0);
  vec2 offset = axis * (corner.x * ${CUTOFF}.0 * min(sqrt(major), ${MAX_SIGMA}.0))
    + vec2(-axis.y, axis.x) * (corner.y * ${CUTOFF}.0 * min(sqrt(minor), ${MAX_SIGMA}.0));
  gl_Position = vec4(clip.xy + offset * 2.0 / frame.xy * clip.w, clip.zw);
}`;

const SPLAT_FS = `#version 300 es
precision highp float;
in vec4 color;
in vec2 corner;
out vec4 fragment;
void main() {
  float r2 = dot(corner, corner);
  if (r2 > 1.0) discard;
  float alpha = color.a * exp(${(-0.5 * CUTOFF * CUTOFF).toFixed(3)} * r2);
  fragment = vec4(color.rgb * alpha, alpha);
}`;

const TRIANGLE_VS = `#version 300 es
uniform mat4 viewProj;
layout(location = 0) in vec3 position;
layout(location = 1) in vec3 color;
out vec3 flatColor;
void main() { flatColor = color; gl_Position = viewProj * vec4(position, 1.0); }`;

const TRIANGLE_FS = `#version 300 es
precision highp float;
in vec3 flatColor;
out vec4 fragment;
void main() { fragment = vec4(flatColor, 1.0); }`;

export function createWebGl2Renderer(canvas: HTMLCanvasElement): SplatRenderer {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: true, powerPreference: 'high-performance' })
    ?? fail('splats: the canvas gives no WebGL 2 context');
  const width = canvas.width, height = canvas.height;
  const program = (vs: string, fs: string): WebGLProgram => {
    const p = gl.createProgram()!;
    for (const [type, source] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]] as const) {
      const s = gl.createShader(type)!;
      gl.shaderSource(s, source);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) fail(`splats: ${gl.getShaderInfoLog(s)}`);
      gl.attachShader(p, s);
    }
    gl.linkProgram(p);
    if (!gl.getProgramParameter(p, gl.LINK_STATUS)) fail(`splats: ${gl.getProgramInfoLog(p)}`);
    return p;
  };
  const splat = program(SPLAT_VS, SPLAT_FS), flat = program(TRIANGLE_VS, TRIANGLE_FS);
  const splatMatrix = gl.getUniformLocation(splat, 'viewProj'), splatFrame = gl.getUniformLocation(splat, 'frame');
  const flatMatrix = gl.getUniformLocation(flat, 'viewProj');
  const orders = gl.createBuffer()!, triangles = gl.createBuffer()!, texture = gl.createTexture()!;
  const splatArray = gl.createVertexArray()!, flatArray = gl.createVertexArray()!;
  gl.bindVertexArray(splatArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, orders);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribIPointer(0, 1, gl.UNSIGNED_INT, 4, 0);
  gl.vertexAttribDivisor(0, 1);
  gl.bindVertexArray(flatArray);
  gl.bindBuffer(gl.ARRAY_BUFFER, triangles);
  for (let i = 0; i < 2; i++) { gl.enableVertexAttribArray(i); gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 24, i * 12); }
  gl.bindVertexArray(null);
  const found: string[] = [];
  let count = 0, triangleVertices = 0, sceneBytes = 0;
  const draw = (view: SplatView): void => {
    gl.viewport(0, 0, width, height);
    gl.clearColor(view.background[0], view.background[1], view.background[2], 1);
    gl.depthMask(true);
    gl.clearDepth(0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GREATER);
    if (triangleVertices > 0) {
      gl.disable(gl.BLEND);
      gl.useProgram(flat);
      gl.uniformMatrix4fv(flatMatrix, false, view.viewProj);
      gl.bindVertexArray(flatArray);
      gl.drawArrays(gl.TRIANGLES, 0, triangleVertices);
    }
    gl.depthMask(false);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.useProgram(splat);
    gl.uniformMatrix4fv(splatMatrix, false, view.viewProj);
    gl.uniform4f(splatFrame, width, height, view.blur, view.near);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.bindVertexArray(splatArray);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    gl.bindVertexArray(null);
  };
  const info = gl.getExtension('WEBGL_debug_renderer_info');
  return {
    backend: 'webgl2',
    adapter: String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER)),
    get gpuBytes() { return sceneBytes; },
    setScene(splats, n, tris) {
      count = n;
      const rows = Math.ceil(n / PER_ROW), limit = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      if (rows > limit) fail(`splats: ${n} splats need a texture of ${rows} rows, the device allows ${limit}`);
      const words = new Uint32Array(splats.buffer, splats.byteOffset, splats.length);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32UI, PER_ROW * 3, rows, 0, gl.RGBA_INTEGER, gl.UNSIGNED_INT, null);
      const full = Math.floor(n / PER_ROW), rest = n - full * PER_ROW;
      if (full > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, PER_ROW * 3, full, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words);
      if (rest > 0) gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, full, rest * 3, 1, gl.RGBA_INTEGER, gl.UNSIGNED_INT, words, full * PER_ROW * 12);
      gl.bindBuffer(gl.ARRAY_BUFFER, orders);
      gl.bufferData(gl.ARRAY_BUFFER, n * 4, gl.DYNAMIC_DRAW);
      triangleVertices = tris.length / 6;
      gl.bindBuffer(gl.ARRAY_BUFFER, triangles);
      gl.bufferData(gl.ARRAY_BUFFER, tris, gl.STATIC_DRAW);
      sceneBytes = PER_ROW * 48 * rows + n * 4 + tris.byteLength;
    },
    setOrder(order) {
      gl.bindBuffer(gl.ARRAY_BUFFER, orders);
      gl.bufferSubData(gl.ARRAY_BUFFER, 0, order);
    },
    draw,
    read(view) {
      draw(view);
      const rows = new Uint8Array(width * height * 4), out = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, rows);
      for (let y = 0; y < height; y++) out.set(rows.subarray((height - 1 - y) * width * 4, (height - y) * width * 4), y * width * 4);
      return Promise.resolve(out);
    },
    finish() {
      // A one-pixel read returns only after the GPU has drawn what was issued before it.
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
      return Promise.resolve();
    },
    errors() {
      const e = gl.getError();
      if (e !== gl.NO_ERROR) found.push(`GL error ${e}`);
      return found;
    },
    destroy() { gl.getExtension('WEBGL_lose_context')?.loseContext(); },
  };
}
