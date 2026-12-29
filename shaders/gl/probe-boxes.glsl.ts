// WebGL 2 twin of ../probe-boxes.wgsl.ts.

import { probeCellWalkGlsl } from './probe-cells.glsl.ts';

export const PROBE_BOXES_GLSL = /* glsl */`
vec4 gridDiffuse(vec3 p, vec3 n, vec3 ng) {
  vec4 sum = vec4(0);
${probeCellWalkGlsl(i => `gridRecord(${i})`, `    sum += share * gridCellDiffuse(payload, local, vec3(dot(rowX.xyz, n), dot(rowY.xyz, n), dot(rowZ.xyz, n)),
      vec3(dot(rowX.xyz, ng), dot(rowY.xyz, ng), dot(rowZ.xyz, ng)));`)}  return sum * scale;
}
`;
