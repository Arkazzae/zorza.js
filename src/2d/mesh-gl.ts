import { fail } from '../core/assert.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import type { GpuMemory } from '../gpu/resources.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';
import type { TriangleBatch, MeshDraw } from './mesh.ts';

const vertex = /* glsl */ `#version 300 es
layout(location=0) in vec2 world;
layout(location=1) in vec2 coords;
layout(location=2) in vec4 color;
uniform vec4 camera;
out vec2 uv;
out vec4 tint;
void main(){
  gl_Position=vec4(world*camera.xy+camera.zw,0,1);
  uv=coords;
  tint=color;
}
`;
// SDR bloom uses a second attachment. A mesh emits no light but its coverage
// attenuates emission behind it. With strength zero GL discards output 1.
function fragment(sdr: boolean, textured: boolean): string {
  return /* glsl */ `#version 300 es
precision highp float;
${textured ? 'uniform highp sampler2D source;\nin vec2 uv;' : ''}
in vec4 tint;
${sdr ? 'layout(location=0) out vec4 fragColor;\nlayout(location=1) out vec4 bloomEmission;' : 'out vec4 fragColor;'}
void main(){
  vec4 c=${textured ? 'textureLod(source,uv,0.)*tint' : 'tint'};
  fragColor=vec4(c.rgb*c.a,c.a);
  ${sdr ? 'bloomEmission=vec4(0.,0.,0.,c.a);' : ''}
}
`;
}

const texturedPrograms = new WeakMap<GlBase2D, Promise<WebGLProgram>>();
const colorPrograms = new WeakMap<GlBase2D, Promise<WebGLProgram>>();

export async function prepare(base: GlBase2D, mem: GpuMemory, mesh: TriangleBatch): Promise<MeshDraw> {
  const { record } = base, gl = record.gl;
  base.checkActive();
  // The mesh's texture is fixed at creation. Untextured paths already have
  // all their paint in vertex colors and need no white texture lookup.
  const textured = !!mesh.texture, programs = textured ? texturedPrograms : colorPrograms;
  let pending = programs.get(base);
  if (!pending) {
    let result!: WebGLProgram;
    pending = base.compile('2D triangles', vertex, fragment(base.variants?.bloomMode === 'sdr', textured), p => { result = p; }).then(() => result);
    programs.set(base, pending);
    pending.catch(() => programs.delete(base));
  }
  const program = await pending;
  base.checkActive();
  if (mem.released) fail('2D mesh: scene destroyed');
  const camera = gl.getUniformLocation(program, 'camera');
  const array = gl.createVertexArray() ?? fail('2D mesh: could not create vertex array');
  gl.bindVertexArray(array);
  const buffers: WebGLBuffer[] = [];
  const uvOffset = mesh.coords ? mesh.positions.byteLength : 0;
  try {
    for (let k = 0; k < 4; k++) {
      const target = k === 3 ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER;
      const data = k === 0 && mesh.coords ? mesh.coords : mesh.streams[k];
      buffers.push(k === 1 && uvOffset ? buffers[0] : createGlBuffer(record, mem, '2d mesh', data.byteLength, target).handle);
      if (k < 3 && (textured || k !== 1)) {
        gl.enableVertexAttribArray(k);
        gl.vertexAttribPointer(k, k === 2 ? 4 : 2, gl.FLOAT, false, 0, k === 1 ? uvOffset : 0);
      }
    }
  } catch (error) {
    gl.deleteVertexArray(array);
    throw error;
  } finally {
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
  }
  return {
    close() { if (!record.lost) gl.deleteVertexArray(array); },
    draw(m, p, y) {
      gl.useProgram(program);
      gl.uniform4f(camera, p[0], y * p[1], p[2], y * p[3]);
      gl.bindVertexArray(array);
      let bytes = 0;
      const coords = (m.mask & 3) === 3 ? m.coords : undefined;
      if (coords) {
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers[0]);
        gl.bufferSubData(gl.ARRAY_BUFFER, 0, coords);
        bytes = coords.byteLength;
      }
      for (let k = coords ? 2 : 0; k < 4; k++) if (m.mask & (1 << k)) {
        const target = k === 3 ? gl.ELEMENT_ARRAY_BUFFER : gl.ARRAY_BUFFER;
        gl.bindBuffer(target, buffers[k]);
        gl.bufferSubData(target, k === 1 ? uvOffset : 0, m.streams[k]);
        bytes += m.streams[k].byteLength;
      }
      if (textured) gl.bindTexture(gl.TEXTURE_2D, (m.source as GlTextureRecord).texture.handle);
      gl.drawElements(gl.TRIANGLES, m.indexCount, gl.UNSIGNED_INT, 0);
      return bytes;
    },
  };
}
