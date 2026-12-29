// The irradiance receiver of src/render/probe-boxes.ts. irradiance-grid.wgsl.ts puts it after gridCellDiffuse, which reads
// one box's grid in the box's own space.

import { probeCellWalkWgsl } from './probe-cells.wgsl.ts';

export const PROBE_BOXES_WGSL = /* wgsl */`
fn gridDiffuse(p: vec3f, n: vec3f, ng: vec3f) -> vec4f {
  var sum = vec4f(0.0);
${probeCellWalkWgsl(i => `probes[${i}]`, `    sum += share * gridCellDiffuse(payload, local, vec3f(dot(rowX.xyz, n), dot(rowY.xyz, n), dot(rowZ.xyz, n)),
      vec3f(dot(rowX.xyz, ng), dot(rowY.xyz, ng), dot(rowZ.xyz, ng)));`)}  return sum * scale;
}
`;
