import { EngineError } from '../core/assert.ts';
import type { PackedBlocks } from './many.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

const vertex = /* glsl */ `#version 300 es
layout(location=0) in vec4 corner;
layout(location=1) in vec4 tint;
layout(location=2) in vec3 pose;
uniform vec4 camera;
out vec2 uv;
flat out vec4 color;
void main(){
  float c=cos(pose.z),s=sin(pose.z);
  vec2 world=pose.xy+mat2(c,s,-s,c)*corner.xy;
  gl_Position=vec4(world*camera.xy+camera.zw,0,1);
  uv=corner.zw;
  color=tint;
}
`;

const fragment = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
in vec2 uv;
flat in vec4 color;
out vec4 fragColor;
void main(){
  vec4 c=textureLod(source,uv,0.)*color;
  fragColor=vec4(c.rgb*c.a,c.a);
}
`;

export async function createBlockDraw(base: GlBase2D): Promise<PackedBlocks['draw']> {
  base.checkActive();
  const gl = base.record.gl;
  const array = gl.createVertexArray();
  if (!array) throw new EngineError('WebGL could not create the 2D objects (context lost?)');
  base.arrays.push(array);
  let program!: WebGLProgram;
  try {
    await base.compile('2D sprite blocks', vertex, fragment, p => { program = p; });
    base.checkActive();
  } catch (error) {
    // Teardown may already have released the array while compilation was pending.
    const index = base.arrays.indexOf(array);
    if (index >= 0) {
      base.arrays.splice(index, 1);
      if (!base.record.lost) gl.deleteVertexArray(array);
    }
    throw error;
  }
  const camera = gl.getUniformLocation(program, 'camera');
  gl.bindVertexArray(array);
  for (let i = 0; i < 3; i++) gl.enableVertexAttribArray(i);
  gl.vertexAttribDivisor(2, 1);
  gl.bindVertexArray(null);
  return (scene, projection) => {
    gl.useProgram(program);
    gl.uniform4fv(camera, projection);
    gl.bindVertexArray(array);
    gl.enable(gl.BLEND);
    for (let i = 0; i < scene.batchCount; i++) {
      const start = scene.batchStart[i], end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
      const offset = scene.visible * 12 + i * 128;
      gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 32, offset);
      gl.vertexAttribPointer(1, 4, gl.FLOAT, false, 32, offset + 16);
      gl.vertexAttribPointer(2, 3, gl.FLOAT, false, 12, start * 12);
      gl.bindTexture(gl.TEXTURE_2D, (scene.batchTexture[i] as GlTextureRecord).texture.handle);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, end - start);
    }
    gl.disable(gl.BLEND);
  };
}
