// The strip visits (10,11,00,01) and keeps the diagonal of the two triangles in quad-gl-shaders.ts.
// Both backends use the same instance packing and premultiplied texture read.
export const GPU_READ: string = /* wgsl */ `@group(1) @binding(0) var source: texture_2d<f32>;
fn tap(p:vec2i)->vec4f {
  let c=textureLoad(source,p,0);
  return vec4f(c.rgb*c.a,c.a);
}
fn readQuad(i:Vertex)->vec4f {
  if i.tint.a>=0. {
    let c=textureSampleLevel(source,nearest,i.uv,0.)*i.tint;
    return vec4f(c.rgb*c.a,c.a);
  }
  let s=vec2f(textureDimensions(source));
  let h=round(i.r*s.xyxy);
  let t=i.uv*s;
  let p=select(clamp(t-.5,min(h.xy,h.zw),max(h.xy,h.zw)-select(vec2f(1.),vec2f(0.),h.xy==h.zw)),floor(t),h.xy==h.zw);
  let q=vec4i(vec4f(p,ceil(p)));
  let f=fract(p);
  return mix(mix(tap(q.xy),tap(q.zy),f.x),mix(tap(q.xw),tap(q.zw),f.x),f.y)*vec4f(i.tint.rgb,1)*-i.tint.a;
}`;

export const QUAD_WGSL: string = /* wgsl */ `
@group(0) @binding(0) var<uniform> camera: vec4f;
@group(0) @binding(1) var nearest: sampler;
${GPU_READ}

struct Vertex {
  @builtin(position) position:vec4f,
  @location(0) uv:vec2f,
  @location(3) @interpolate(flat) r:vec4f,
  @location(1) @interpolate(flat) tint: vec4f,
}

@vertex
fn vertex(@builtin(vertex_index) i:u32,
  @location(0) a:vec4f,
  @location(1) b:vec4f,
  @location(2) d:vec2f,
  @location(3) tint: vec4f,
)->Vertex {
  let p=vec2f(vec2u(1u-(i>>1u),i&1u));
  var clip:vec2f;
  if camera.x<0. {
    let projection=mat3x3f(vec3f(-camera.x,0,0),vec3f(0,camera.y,0),vec3f(camera.zw,1));
    let model=mat3x3f(vec3f(a.zw,0),vec3f(b.xy,0),vec3f(0,0,1));
    clip=((projection*model)*vec3f(a.xy+p,1)).xy;
  } else {
    clip=(a.xy+a.zw*p.x+b.xy*p.y)*camera.xy+camera.zw;
  }
  return Vertex(vec4f(clip,0,1),b.zw+d*p,vec4f(b.zw,b.zw+d),tint);
}

@fragment
fn fragment(in:Vertex)->@location(0) vec4f {
  return readQuad(in);
}
`;
