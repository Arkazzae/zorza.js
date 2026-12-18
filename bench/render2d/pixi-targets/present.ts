// The fixture uses primary colours only. In this explicit comparison Pixi's
// attachments blend linear premultiplied samples, including the final
// composition. Only the last draw encodes for the browser. No CPU readback.
export function linearPresenter(P: any, source: any) {
  const wgsl = `
struct Out {
  @builtin(position) position: vec4f,
}
@vertex fn mainVertex(@location(0) aPosition: vec2f) -> Out {
  return Out(vec4f(aPosition,0.,1.));
}
@group(2) @binding(0) var pixels: texture_2d<f32>;
@fragment fn mainFragment(@builtin(position) pos: vec4f) -> @location(0) vec4f {
  let c=textureLoad(pixels,vec2i(pos.xy),0);
  if c.a==0. {return vec4f(0.);}
  let v=clamp(c.rgb/c.a,vec3f(0.),vec3f(1.));
  let rgb=select(12.92*v,1.055*pow(v,vec3f(1./2.4))-.055,v>vec3f(.0031308));
  return vec4f(rgb*c.a,c.a);
}`;
  const vertex = `#version 300 es
in vec2 aPosition;
void main(){gl_Position=vec4(aPosition,0.,1.);}`;
  const fragment = `#version 300 es
precision highp float;
uniform highp sampler2D pixels;
out vec4 result;
void main(){
  ivec2 p=ivec2(gl_FragCoord.xy);
  p.y=textureSize(pixels,0).y-1-p.y;
  vec4 c=texelFetch(pixels,p,0);
  vec3 v=c.a>0.?clamp(c.rgb/c.a,0.,1.):vec3(0.);
  vec3 rgb=mix(v*12.92,1.055*pow(v,vec3(1./2.4))-.055,step(vec3(.0031308),v));
  result=vec4(rgb*c.a,c.a);
}`;
  const shader = P.Shader.from({
    gl: { vertex, fragment },
    gpu: { vertex: { source: wgsl, entryPoint: 'mainVertex' }, fragment: { source: wgsl, entryPoint: 'mainFragment' } },
    resources: { pixels: source },
  });
  const geometry = new P.MeshGeometry({ positions: new Float32Array([-1,-1, 1,-1, 1,1, -1,1]) });
  const mesh = new P.Mesh({ geometry, shader });
  mesh.blendMode = 'none';
  const container = new P.Container();
  container.addChild(mesh);
  return { container, destroy() { container.destroy({ children: true }); geometry.destroy(); shader.destroy(); } };
}
