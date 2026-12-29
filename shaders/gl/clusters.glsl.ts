// Clustered lamps in the WebGL 2 forward text (src/render/gl/clusters.ts): the light loop of shadeSurface walks
// the lamps of the fragment's froxel in place of all of them, as forward.wgsl.ts lightRange and lightIndex do on
// WebGPU. The grid lies in the lights table behind the light records, from texel frame.clusterDepth.w: the cells,
// four a texel, each one word (first index in its low 20 bits, count above), then the indices, four a texel. While
// frame.clusterDims.w is 0 the walk is the flat one. Lamps stay in index order inside a cell, so both walks sum in
// the same order. Loaded only for a scene that can use it; every other scene's text is unchanged.

import { fail } from '../../src/core/assert.ts';

const FUNCTIONS = `// shaders/gl/clusters.glsl.ts: the lamps of this fragment's froxel (first, count), or all of them.
uvec2 lampRange(uint count) {
  if (frame.clusterDims.w == 0u) { return uvec2(0u, count); }
  uvec3 dims = frame.clusterDims.xyz;
  // Rows run top to bottom in the grid, bottom to top in gl_FragCoord.
  vec2 at = vec2(gl_FragCoord.x, frame.viewport.y - gl_FragCoord.y) * frame.viewport.zw;
  uvec2 tile = min(uvec2(at * vec2(dims.xy)), dims.xy - 1u);
  float slice = floor(log2(fragDepth(gl_FragCoord)) * frame.clusterDepth.y + frame.clusterDepth.z);
  uint cell = (uint(clamp(slice, 0.0, float(dims.z - 1u))) * dims.y + tile.y) * dims.x + tile.x;
  uint word = texelFetch(lights, tableCoord(uint(frame.clusterDepth.w) + (cell >> 2u)), 0)[cell & 3u];
  return uvec2(word & 0xfffffu, word >> 20u);
}

uint lampIndex(uint first, uint k) {
  if (frame.clusterDims.w == 0u) { return first + k; }
  uvec3 dims = frame.clusterDims.xyz;
  uint list = uint(frame.clusterDepth.w) + ((dims.x * dims.y * dims.z + 3u) >> 2u);
  uint at = first + k;
  return texelFetch(lights, tableCoord(list + (at >> 2u)), 0)[at & 3u];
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
