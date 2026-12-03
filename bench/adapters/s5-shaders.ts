import {
  PLUME_COLOR, PLUME_EMITTERS, PLUME_GRAVITY, PLUME_SIZE, SOFT_COLOR, SOFT_DISTANCE, SOFT_SIZE,
  plumeRecords, softRecord, type ClosedFormParticles,
} from '../shared/closed-form-particles.ts';

export const S5_CORNERS = Float32Array.of(-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0);
export const S5_INDICES = Uint16Array.of(0, 1, 2, 2, 1, 3);

export function s5Batches(spec: ClosedFormParticles): Float32Array[] {
  const batches = Array.from({ length: PLUME_EMITTERS }, (_, i) => plumeRecords(spec.sources, i));
  batches.push(softRecord());
  return batches;
}

export function s5GLSL(control: boolean, soft: boolean, renderer: 'three' | 'babylon' | 'playcanvas') {
  const [record, view, projection, corner] = {
    three: ['s5Record', 'viewMatrix', 'projectionMatrix', 'position'],
    babylon: ['world0', 'view', 'projection', 'position'],
    playcanvas: ['s5Record', 'matrix_view', 'matrix_projection', 'vertex_position'],
  }[renderer];
  const color = (control ? SOFT_COLOR : PLUME_COLOR).join(', ');
  const half = (control ? SOFT_SIZE : PLUME_SIZE) * 0.5;
  const motion = control ? 'center.z -= spawn.w * s5Time;' : `center.y += spawn.w * s5Time + ${PLUME_GRAVITY * 0.5} * s5Time * s5Time;`;
  const depth = control && soft;
  const depthShader = {
    three: `uniform highp sampler2D s5Depth;
      uniform float s5Near;
      uniform float s5Far;
      float s5SceneDepth() {
        float z = texelFetch(s5Depth, ivec2(gl_FragCoord.xy), 0).r;
        return (s5Near * s5Far) / (s5Far - z * (s5Far - s5Near));
      }`,
    babylon: `uniform highp sampler2D s5Depth;
      float s5SceneDepth() {
        float viewZ = texelFetch(s5Depth, ivec2(gl_FragCoord.xy), 0).r;
        return viewZ < 0.0 ? -viewZ : s5ViewDepth + ${SOFT_DISTANCE};
      }`,
    playcanvas: `#include "screenDepthPS"
      float s5SceneDepth() { return getLinearScreenDepth(); }`,
  }[renderer];
  const gap = depth ? ` * clamp((s5SceneDepth() - s5ViewDepth) / ${SOFT_DISTANCE}, 0.0, 1.0)` : '';
  const varying = depth ? 'varying float s5ViewDepth;' : '';
  return {
    vertex: `
      uniform float s5Time;
      varying vec2 s5Corner;
      ${varying}
      void main(void) {
        vec4 spawn = ${record};
        vec3 center = spawn.xyz;
        ${motion}
        s5Corner = ${corner}.xy;
        vec4 p = ${view} * vec4(center, 1.0);
        ${depth ? 's5ViewDepth = -p.z;' : ''}
        p.xy += s5Corner * ${half};
        gl_Position = ${projection} * p;
      }`,
    fragment: `
      varying vec2 s5Corner;
      ${varying}
      ${depth ? depthShader : ''}
      void main(void) {
        const vec4 c = vec4(${color});
        float radial = max(0.0, 1.0 - dot(s5Corner, s5Corner));
        float a = c.a * radial * radial${gap};
        gl_FragColor = vec4(c.rgb * a, ${control ? 'a' : '0.0'});
      }`,
  };
}

export function s5WGSL(control: boolean, soft: boolean, renderer: 'babylon' | 'playcanvas') {
  const babylon = renderer === 'babylon';
  const record = babylon ? 'world0' : 's5Record', corner = babylon ? 'position' : 'vertex_position';
  const view = babylon ? 'view' : 'matrix_view', projection = babylon ? 'projection' : 'matrix_projection';
  const matrices = babylon ? 'scene' : 'uniform';
  const clock = babylon ? 's5Clock.time' : 'uniform.s5Time';
  const color = (control ? SOFT_COLOR : PLUME_COLOR).join(', ');
  const half = (control ? SOFT_SIZE : PLUME_SIZE) * 0.5;
  const motion = control ? 'vec3f(0.0, 0.0, -spawn.w * t)' : `vec3f(0.0, spawn.w * t + ${PLUME_GRAVITY * 0.5} * t * t, 0.0)`;
  const depth = control && soft;
  const depthShader = babylon ? `var s5Depth: texture_2d<f32>;
      fn s5SceneDepth(coord: vec2f, particleDepth: f32) -> f32 {
        let viewZ = textureLoad(s5Depth, vec2i(coord), 0).r;
        return select(particleDepth + ${SOFT_DISTANCE}, -viewZ, viewZ < 0.0);
      }` : '#include "screenDepthPS"';
  const sceneDepth = babylon ? 's5SceneDepth(fragmentInputs.position.xy, input.s5ViewDepth)' : 'getLinearScreenDepthFrag()';
  const gap = depth ? ` * clamp((${sceneDepth} - input.s5ViewDepth) / ${SOFT_DISTANCE}, 0.0, 1.0)` : '';
  const vertexBody = (input: string, output: string) => `
      let spawn = ${input}.${record};
      let t = ${clock};
      let center = spawn.xyz + ${motion};
      let corner = ${input}.${corner}.xy;
      ${output}.s5Corner = corner;
      let p = ${matrices}.${view} * vec4f(center, 1.0);
      ${depth ? `${output}.s5ViewDepth = -p.z;` : ''}
      ${output}.position = ${matrices}.${projection} * vec4f(p.xy + corner * ${half}, p.zw);
  `;
  const fragmentBody = (output: string) => `
      let c = vec4f(${color});
      let radial = max(0.0, 1.0 - dot(input.s5Corner, input.s5Corner));
      let a = c.a * radial * radial${gap};
      ${output}.color = vec4f(c.rgb * a, ${control ? 'a' : '0.0'});
  `;
  const varyings = `varying s5Corner: vec2f;${depth ? '\nvarying s5ViewDepth: f32;' : ''}`;
  return {
    vertex: `
      attribute ${corner}: vec3f;
      attribute ${record}: vec4f;
      ${babylon ? `#include<sceneUboDeclaration>
      struct S5Clock { time: f32, };
      var<uniform> s5Clock: S5Clock;`
        : `uniform ${view}: mat4x4f;
      uniform ${projection}: mat4x4f;
      uniform s5Time: f32;`}
      ${varyings}
      ${babylon ? `@vertex fn main(input: VertexInputs) -> FragmentInputs { ${vertexBody('vertexInputs', 'vertexOutputs')} }`
        : `@vertex fn vertexMain(input: VertexInput) -> VertexOutput { var output: VertexOutput; ${vertexBody('input', 'output')} return output; }`}
    `,
    fragment: `
      ${varyings}
      ${depth ? depthShader : ''}
      ${babylon ? `@fragment fn main(input: FragmentInputs) -> FragmentOutputs { ${fragmentBody('fragmentOutputs')} }`
        : `@fragment fn fragmentMain(input: FragmentInput) -> FragmentOutput { var output: FragmentOutput; ${fragmentBody('output')} return output; }`}
    `,
  };
}
