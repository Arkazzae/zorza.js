import { fail } from '../core/assert.ts';
import type { Step, FilterPass } from './group-filters.ts';
import type { TextureRecord } from './scene.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';

const vertex = `#version 300 es
void main(){
  vec2 p=vec2(gl_VertexID<<1&2,gl_VertexID&2);
  gl_Position=vec4(p*2.-1.,0,1);
}`;
const bodies = {
  blur: `ivec2 d=ivec2(params[0].xy);
    result=sampleAt(p)*.250301+(sampleAt(p-d)+sampleAt(p+d))*.221461+(sampleAt(p-2*d)+sampleAt(p+2*d))*.153388;`,
  matrix: `vec4 c=sampleAt(p-ivec2(params[5].xy));
    if(c.a>0.) c.rgb/=c.a;
    vec4 m=clamp(mat4(params[0],params[1],params[2],params[3])*c+params[4],0.,1.);
    result=vec4(m.rgb*m.a,m.a);`,
  offset: `vec2 d=(texelFetch(field,p,0).rg-.5)*params[0].xy;
    result=textureLod(source,(gl_FragCoord.xy+d-params[1].xy)/params[0].zw,0.);`,
};
const samplers = new WeakMap<GlBase2D, WebGLSampler>();
function linearSampler(base: GlBase2D): WebGLSampler {
  const gl = base.record.gl;
  let sampler = samplers.get(base);
  if (sampler) return sampler;
  sampler = gl.createSampler() ?? fail("2D filter sampler unavailable");
  gl.samplerParameteri(sampler, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(sampler, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  samplers.set(base, sampler);
  base.owned.push({ destroy() { if (!base.record.lost) gl.deleteSampler(sampler!); } });
  return sampler;
}

const cache = new WeakMap<GlBase2D, Map<string, Promise<WebGLProgram>>>();

export async function prepare(base: GlBase2D, step: Step, input: TextureRecord, output: TextureRecord, last: boolean): Promise<FilterPass> {
  const gl = base.record.gl;
  let programs = cache.get(base);
  if (!programs) cache.set(base, programs = new Map());
  const key = step.kind + Number(last);
  let pending = programs.get(key);
  if (!pending) {
    const fragment = `#version 300 es
precision highp float;
uniform highp sampler2D source, field;
uniform vec4 params[6];
out vec4 result;
vec4 sampleAt(ivec2 p){return texelFetch(source,clamp(p,ivec2(0),textureSize(source,0)-1),0);}
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  ${bodies[step.kind]}
  ${last ? "result=result.a>0.?vec4(result.rgb/result.a,result.a):vec4(0.);" : ""}
}`;
    let program!: WebGLProgram;
    pending = base.compile('2D filter ' + key, vertex, fragment, p => { program = p; }).then(() => program);
    programs.set(key, pending);
    pending.catch(() => programs.delete(key));
  }
  const program = await pending;
  base.checkActive();
  const field = gl.getUniformLocation(program, 'field'), params = gl.getUniformLocation(program, 'params[0]');
  const linear = step.map ? linearSampler(base) : null;
  const values = step.data.subarray(0, step.kind === 'matrix' ? 24 : step.map ? 8 : 4);
  return {
    draw() {
      gl.bindFramebuffer(gl.FRAMEBUFFER, (output as GlTextureRecord).framebuffer);
      gl.bindVertexArray(base.emptyArray);
      gl.disable(gl.BLEND);
      gl.useProgram(program);
      gl.uniform4fv(params, values);
      try {
        if (linear) {
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, (step.map as GlTextureRecord).texture.handle);
          gl.uniform1i(field, 1);
          gl.bindSampler(0, linear);
        }
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, (input as GlTextureRecord).texture.handle);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
      } finally {
        if (linear) {
          gl.bindSampler(0, base.sampler);
          gl.activeTexture(gl.TEXTURE1);
          gl.bindTexture(gl.TEXTURE_2D, null);
          gl.activeTexture(gl.TEXTURE0);
        }
        if (last) {
          gl.bindTexture(gl.TEXTURE_2D, null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
      }
    },
    release() { /* Programs and sampler belong to the engine. */ },
  };
}
