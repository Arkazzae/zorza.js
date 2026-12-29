// The walk of one froxel's lamps on WebGL 2, shared by the forward text (clusters.glsl.ts), the volume march
// (volume.glsl.ts) and the lit particles (particles-lit.glsl.ts), which differ in how they find their pixel and depth.
// The grid lies in the lights table behind the light records, from texel frame.clusterDepth.w: the cells, four a
// texel, each one word (first index in its low 20 bits, count above), then the indices, four a texel
// (src/render/gl/clusters.ts). While frame.clusterDims.w is 0 the walk is the flat one.

/** froxelLamps and lampIndex over the lights table bound as sampler `table`; after the frame block and tableCoord. */
export function froxelGlsl(table: string): string {
  return `// shaders/gl/froxel.glsl.ts: the lamps (first, count) of the froxel at uv (rows from the top) and view depth, or all.
uvec2 froxelLamps(uint count, vec2 uv, float depth) {
  if (frame.clusterDims.w == 0u) { return uvec2(0u, count); }
  uvec3 dims = frame.clusterDims.xyz;
  uvec2 tile = min(uvec2(uv * vec2(dims.xy)), dims.xy - 1u);
  float slice = floor(log2(depth) * frame.clusterDepth.y + frame.clusterDepth.z);
  uint cell = (uint(clamp(slice, 0.0, float(dims.z - 1u))) * dims.y + tile.y) * dims.x + tile.x;
  uint word = texelFetch(${table}, tableCoord(uint(frame.clusterDepth.w) + (cell >> 2u)), 0)[cell & 3u];
  return uvec2(word & 0xfffffu, word >> 20u);
}

uint lampIndex(uint first, uint k) {
  if (frame.clusterDims.w == 0u) { return first + k; }
  uvec3 dims = frame.clusterDims.xyz;
  uint list = uint(frame.clusterDepth.w) + ((dims.x * dims.y * dims.z + 3u) >> 2u);
  uint at = first + k;
  return texelFetch(${table}, tableCoord(list + (at >> 2u)), 0)[at & 3u];
}
`;
}
