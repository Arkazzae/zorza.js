import type { MaskPass } from './layer-mask.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

const vertex = /* glsl */ `#version 300 es
void main(){
  vec2 p=vec2(gl_VertexID<<1&2,gl_VertexID&2);
  gl_Position=vec4(p*2.-1.,0,1);
}`;

const fragment = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source, stencil;
uniform vec4 pose[2];
out vec4 result;
void main(){
  vec2 d=gl_FragCoord.xy-pose[0].xy;
  vec4 r=pose[1];
  vec2 q=vec2(dot(d,r.xy),dot(d,vec2(-r.y,r.x)))/pose[0].zw;
  vec2 uv=q+.5;
  float a=0.;
  if(all(greaterThanEqual(uv,vec2(0))) && all(lessThan(uv,vec2(1)))){
    a=r.z==2. ? texelFetch(stencil,ivec2(uv*vec2(textureSize(stencil,0))),0).a :
      (r.z==0. || dot(q,q)<=.25 ? 1. : 0.);
  }
  vec4 c=texelFetch(source,ivec2(gl_FragCoord.xy),0);
  c.a*=r.w==1. ? 1.-a : a;
  result=c.a>0. ? c : vec4(0.);
}`;

const programs = new WeakMap<GlBase2D, Promise<() => MaskPass>>();

export function prepare(base: GlBase2D) {
  let ready = programs.get(base);
  if (!ready) {
    ready = compile(base);
    programs.set(base, ready);
    ready.catch(() => programs.delete(base));
  }
  return ready;
}

async function compile(base: GlBase2D): Promise<() => MaskPass> {
  base.checkActive();
  const gl = base.record.gl;
  let program!: WebGLProgram;
  await base.compile('2D layer mask', vertex, fragment, p => { program = p; });
  base.checkActive();
  const pose = gl.getUniformLocation(program, 'pose[0]');
  gl.useProgram(program);
  gl.uniform1i(gl.getUniformLocation(program, 'stencil'), 1);
  return () => ({
    draw(source, alpha, output, words) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, (output as GlTextureRecord).framebuffer);
      gl.viewport(0, 0, output.width, output.height);
      gl.bindVertexArray(base.emptyArray);
      gl.disable(gl.BLEND);
      gl.useProgram(program);
      try {
        gl.uniform4fv(pose, words);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, (source as GlTextureRecord).texture.handle);
        gl.activeTexture(gl.TEXTURE0 + 1);
        gl.bindTexture(gl.TEXTURE_2D, (alpha as GlTextureRecord).texture.handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } finally {
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, null);
        gl.bindVertexArray(null);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    },
    release() {},
  });
}
