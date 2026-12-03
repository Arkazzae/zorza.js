import {
  PLUME_COLOR, PLUME_EMITTERS, PLUME_GRAVITY, PLUME_SIZE, SOFT_COLOR, SOFT_DISTANCE, SOFT_SIZE,
  WALL_Z, plumeRecords, softRecord, type ClosedFormParticles,
} from '../shared/closed-form-particles.ts';

export const S5_CORNERS = Float32Array.of(-1, -1, 0, 1, -1, 0, -1, 1, 0, 1, 1, 0);
export const S5_INDICES = Uint16Array.of(0, 1, 2, 2, 1, 3);

export function s5Batches(spec: ClosedFormParticles): Float32Array[] {
  const batches = Array.from({ length: PLUME_EMITTERS }, (_, i) => plumeRecords(spec.sources, i));
  batches.push(softRecord());
  return batches;
}

/**
 * The reference shaders reproduce the plane's view depth analytically.
 * The control billboard projects fully inside the plane, and the engine's
 * hardware depth test still clips against the actual opaque geometry.
 */
export function s5GLSL(control: boolean, soft: boolean, record: string, view: string, projection: string, corner: string) {
  const color = (control ? SOFT_COLOR : PLUME_COLOR).join(', ');
  const half = (control ? SOFT_SIZE : PLUME_SIZE) * 0.5;
  const motion = control ? 'center.z -= spawn.w * s5Time;' : `center.y += spawn.w * s5Time + ${PLUME_GRAVITY * 0.5} * s5Time * s5Time;`;
  const gap = control && soft ? ` * clamp((s5Z - (${WALL_Z}.0)) / ${SOFT_DISTANCE}, 0.0, 1.0)` : '';
  return {
    vertex: `
      uniform float s5Time;
      varying vec2 s5Corner;
      varying float s5Z;
      void main(void) {
        vec4 spawn = ${record};
        vec3 center = spawn.xyz;
        ${motion}
        s5Corner = ${corner}.xy;
        s5Z = center.z;
        vec4 p = ${view} * vec4(center, 1.0);
        p.xy += s5Corner * ${half};
        gl_Position = ${projection} * p;
      }`,
    fragment: `
      varying vec2 s5Corner;
      varying float s5Z;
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
  const gap = control && soft ? ` * clamp((input.s5Z - (${WALL_Z}.0)) / ${SOFT_DISTANCE}, 0.0, 1.0)` : '';
  const vertexBody = (input: string, output: string) => `
      let spawn = ${input}.${record};
      let t = ${clock};
      let center = spawn.xyz + ${motion};
      let corner = ${input}.${corner}.xy;
      ${output}.s5Corner = corner;
      ${output}.s5Z = center.z;
      let p = ${matrices}.${view} * vec4f(center, 1.0);
      ${output}.position = ${matrices}.${projection} * vec4f(p.xy + corner * ${half}, p.zw);
  `;
  const fragmentBody = (output: string) => `
      let c = vec4f(${color});
      let radial = max(0.0, 1.0 - dot(input.s5Corner, input.s5Corner));
      let a = c.a * radial * radial${gap};
      ${output}.color = vec4f(c.rgb * a, ${control ? 'a' : '0.0'});
  `;
  const varyings = 'varying s5Corner: vec2f;\nvarying s5Z: f32;';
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
      ${babylon ? `@fragment fn main(input: FragmentInputs) -> FragmentOutputs { ${fragmentBody('fragmentOutputs')} }`
        : `@fragment fn fragmentMain(input: FragmentInput) -> FragmentOutput { var output: FragmentOutput; ${fragmentBody('output')} return output; }`}
    `,
  };
}
