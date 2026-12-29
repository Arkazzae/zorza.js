// Clustered lamps in the WebGL 2 forward text (src/render/gl/clusters.ts): the light loop of shadeSurface walks
// the lamps of the fragment's froxel in place of all of them, as forward.wgsl.ts lightRange and lightIndex do on
// WebGPU. froxel.glsl.ts says where the grid lies and reads it. Lamps stay in index order inside a cell, so both
// walks sum in the same order. Loaded only for a scene that can use it; every other scene's text is unchanged.

import { fail } from '../../src/core/assert.ts';
import { froxelGlsl } from './froxel.glsl.ts';

const FUNCTIONS = `${froxelGlsl('lights')}
// The lamps of this fragment's froxel. Rows run top to bottom in the grid, bottom to top in gl_FragCoord.
uvec2 lampRange(uint count) {
  vec2 uv = vec2(gl_FragCoord.x, frame.viewport.y - gl_FragCoord.y) * frame.viewport.zw;
  return froxelLamps(count, uv, fragDepth(gl_FragCoord));
}

`;

const SHADE = 'vec3 shadeSurface(Surface s) {';
const LOOP = '  for (uint li = 0u; li < count; li++) {\n';
const WALK = `  uvec2 lamps = lampRange(count);
  for (uint lampAt = 0u; lampAt < lamps.y; lampAt++) {
    uint li = lampIndex(lamps.x, lampAt);
`;

function once(text: string, anchor: string, by: string): string {
  const at = text.indexOf(anchor);
  if (at < 0 || text.indexOf(anchor, at + 1) >= 0) fail(`clustered lamps: the forward text must hold '${anchor.trim()}' once`);
  return text.slice(0, at) + by + text.slice(at + anchor.length);
}

/** A WebGL 2 forward fragment text with the froxel walk. An unlit text has no light loop and stays as it is. */
export function clusterGlsl(fragment: string): string {
  if (!fragment.includes(LOOP)) return fragment;
  return once(once(fragment, LOOP, WALK), SHADE, `${FUNCTIONS}${SHADE}`);
}
