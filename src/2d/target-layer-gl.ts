import type { Resolve } from './target-layer.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

export const vertex: string = /* glsl */ `#version 300 es
void main(){
  vec2 p=vec2(gl_VertexID<<1&2,gl_VertexID&2);
  gl_Position=vec4(p*2.-1.,0,1);
}`;

// A filtered layer already stores straight RGBA. Its first row maps to the top of the canvas.
export const presentFragment: string = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
out vec4 fragColor;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  p.y=textureSize(source,0).y-1-p.y;
  vec4 v=texelFetch(source,p,0);
  vec3 c=v.rgb;
  fragColor=vec4(mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(vec3(.0031308),c)),1)*v.a;
}`;

// Both attachments are sRGB. Fetch decodes RGB before division, the
// framebuffer re-encodes the result, and alpha stays linear throughout.
const fragment = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
out vec4 result;
void main(){
  vec4 c=texelFetch(source,ivec2(gl_FragCoord.xy),0);
  result=c.a>0. ? vec4(c.rgb/c.a,c.a) : vec4(0.);
}`;

export async function prepare(base: GlBase2D): Promise<Resolve> {
  base.checkActive();
  const gl = base.record.gl;
  let program!: WebGLProgram;
  await base.compile('2D straight alpha', vertex, fragment, p => { program = p; });
  base.checkActive();
  return (scratch, target) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, (target as GlTextureRecord).framebuffer);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, (scratch as GlTextureRecord).texture.handle);
    gl.bindVertexArray(base.emptyArray);
    gl.disable(gl.BLEND);
    gl.useProgram(program);
    try { gl.drawArrays(gl.TRIANGLES, 0, 3); }
    finally {
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.bindVertexArray(null);
    }
  };
}

// Nearest stock sprites can reuse the premultiplied attachment. Quantization can put RGB just above coverage.
export const layerFragment: string = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D source;
in vec2 uv;
flat in vec4 color;
out vec4 fragColor;
void main(){
  vec4 c=textureLod(source,uv,0.);
  fragColor=vec4(min(c.rgb,vec3(c.a))*color.rgb,c.a)*color.a;
}`;
