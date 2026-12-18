import { QUAD_BYTES } from './quad-layout.ts';
import { QUAD_FRAGMENT } from './quad-gl-shaders.ts';
import type { GroupDraw } from './render-group.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

// Form the local corner before projection to keep the same shared diagonal
// under a rotating root and avoid adding then subtracting the camera centre.
const vertex = /* glsl */ `#version 300 es
layout(location=0) in vec4 a;
layout(location=1) in vec4 b;
layout(location=2) in vec2 d;
layout(location=3) in vec4 tint;
uniform vec4 camera, pose;
out vec2 uv;
flat out vec4 color,r;
void main(){
  int i=gl_VertexID;
  vec2 p=vec2(22>>i&1,52>>i&1);
  mat2 m=mat2(pose.z,pose.w,-pose.w,pose.z);
  vec2 corner=a.xy+a.zw*p.x+b.xy*p.y;
  vec2 clip=(m*corner)*camera.xy+(pose.xy*camera.xy+camera.zw);
  gl_Position=vec4(clip,0,1);
  uv=b.zw+d*p;
  r=vec4(b.zw,b.zw+d);
  color=tint;
}`;

export async function createGroupDraw(base: GlBase2D): Promise<GroupDraw> {
  base.checkActive();
  const gl = base.record.gl;
  let program!: WebGLProgram;
  await base.compile('2D render group', vertex, QUAD_FRAGMENT, p => { program = p; });
  base.checkActive();
  const camera = gl.getUniformLocation(program, 'camera'), pose = gl.getUniformLocation(program, 'pose');
  return (scene, projection, transform) => {
    gl.useProgram(program);
    gl.uniform4fv(camera, projection);
    gl.uniform4fv(pose, transform);
    gl.bindVertexArray(base.quadArray);
    gl.enable(gl.BLEND);
    for (let i = 0; i < scene.batchCount; i++) {
      const start = scene.batchStart[i], end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
      gl.bindTexture(gl.TEXTURE_2D, (scene.batchTexture[i] as GlTextureRecord).texture.handle);
      base.pointQuadAttributes(start * QUAD_BYTES);
      gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
    }
    gl.disable(gl.BLEND);
  };
}
