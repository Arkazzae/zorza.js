// The low bits of 22 and 52 give the x and y coordinates of (00,10,11,00,11,01), in draw order.
// a holds the origin and horizontal axis, b the vertical axis and UV origin, d the signed UV size.
export const QUAD_VERTEX: string = /* glsl */ `#version 300 es
layout(location=0) in vec4 a;
layout(location=1) in vec4 b;
layout(location=2) in vec2 d;
layout(location = 3) in vec4 tint;
uniform vec4 camera;
out vec2 uv;
flat out vec4 color,r;
void main(){
  int i=gl_VertexID;
  vec2 p=vec2(22>>i&1,52>>i&1);
  vec2 clip=camera.x<0. ? mat2(a.zw,b.xy)*(a.xy+p)*vec2(-camera.x,camera.y)+camera.zw
    : (a.xy+a.zw*p.x+b.xy*p.y)*camera.xy+camera.zw;
  gl_Position=vec4(clip,0,1);
  uv=b.zw+d*p;
  r=vec4(b.zw,b.zw+d);
  color = tint;
}
`;

// Both paths return premultiplied colour. Only linear reads use the opposite sign of tint alpha.
// q packs the two opposite texels. Swizzling its components gives all four neighbours.
export const GL_READ: string = /* glsl */ `uniform highp sampler2D source;
flat in vec4 r;
vec4 tap(ivec2 p){
  vec4 c=texelFetch(source,p,0);
  return vec4(c.rgb*c.a,c.a);
}
vec4 readQuad(){
  if(color.a>=0.){
    vec4 c=textureLod(source,uv,0.)*color;
    return vec4(c.rgb*c.a,c.a);
  }
  vec2 s=vec2(textureSize(source,0));
  vec4 h=round(r*s.xyxy);
  vec2 t=uv*s;
  vec2 p=clamp(t-.5,min(h.xy,h.zw),max(h.xy,h.zw)-1.+vec2(equal(h.xy,h.zw)));
  p=mix(p,floor(t),equal(h.xy,h.zw));
  ivec4 q=ivec4(p,ceil(p));
  vec2 f=fract(p);
  return mix(mix(tap(q.xy),tap(q.zy),f.x),mix(tap(q.xw),tap(q.zw),f.x),f.y)*vec4(color.rgb,1)*-color.a;
}`;

export const QUAD_FRAGMENT: string = /* glsl */ `#version 300 es
precision highp float;
in vec2 uv;
flat in vec4 color;
out vec4 fragColor;
${GL_READ}
void main(){
  vec4 c=readQuad();
  fragColor=c;
}
`;
