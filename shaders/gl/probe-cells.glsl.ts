// WebGL 2 twin of ../probe-cells.wgsl.ts.

export function probeCellWalkGlsl(record: (index: string) => string, body: string): string {
  return `  ivec3 cell = ivec3(floor(p * ${record('0')}.x)) & ivec3(31, 7, 31);
  int list = 1 + 2 * (cell.x + 32 * (cell.y + 8 * cell.z));
  float left = 1.0;
  float covered = 0.0;
  for (int i = 0; i < 8 && left > 0.0; i++) {
    int box = int(${record('list + (i >> 2)')}[i & 3]);
    if (box == 0) break;
    vec4 rowX = ${record('box')};
    vec4 rowY = ${record('box + 1')};
    vec4 rowZ = ${record('box + 2')};
    vec4 extent = ${record('box + 3')};
    vec4 world = vec4(p, 1.0);
    vec3 local = vec3(dot(rowX, world), dot(rowY, world), dot(rowZ, world));
    vec3 edge = extent.xyz - abs(local);
    float inside = min(edge.x, min(edge.y, edge.z));
    if (inside <= 0.0) continue;
    vec4 held = ${record('box + 4')};
    float amount = held.x * smoothstep(0.0, extent.w, inside);
    if (amount <= 0.0) continue;
    float share = left * amount;
    int payload = int(held.y);
${body}
    left -= share;
    covered += amount;
  }
  float scale = left < 1.0 ? min(1.0, covered) / (1.0 - left) : 0.0;
`;
}
