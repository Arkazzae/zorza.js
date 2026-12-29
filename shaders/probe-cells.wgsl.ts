// The shader half of src/render/probe-cells.ts (its header gives the layout): the walk over the boxes that cover a point.
// It knows nothing of what a box holds.

/**
 * A walk over the boxes around the world position `p`, smallest first, for the inside of a function. `record(i)` reads
 * vec4 `i` of the buffer. For each box that takes part, `body` runs with `share` (the part of the result this box
 * gets), `local` (p in the box's axes), `rowX`, `rowY` and `rowZ` (world to box) and `payload`.
 *
 * The smallest box takes its weight, the next one that part of what is left, and so on. A box's weight rises from 0 at
 * its faces to its full value `fade` inward. After the walk, multiply what the bodies summed by `scale`: the shares are
 * brought back to a whole where the weights add to 1 or more, so two boxes that overlap by their fade width let nothing
 * else through, and one box alone fades out at its faces.
 */
export function probeCellWalkWgsl(record: (index: string) => string, body: string): string {
  return `  // Wraps negative cells too: & on two's complement is the remainder of a power of two.
  let cell = vec3u(vec3i(floor(p * ${record('0')}.x)) & vec3i(31, 7, 31));
  let list = 1u + 2u * (cell.x + 32u * (cell.y + 8u * cell.z));
  var left = 1.0;
  var covered = 0.0;
  for (var i = 0u; i < 8u && left > 0.0; i++) {
    let box = u32(${record('list + (i >> 2u)')}[i & 3u]);
    if (box == 0u) { break; }
    let rowX = ${record('box')};
    let rowY = ${record('box + 1u')};
    let rowZ = ${record('box + 2u')};
    let extent = ${record('box + 3u')};
    let world = vec4f(p, 1.0);
    let local = vec3f(dot(rowX, world), dot(rowY, world), dot(rowZ, world));
    let edge = extent.xyz - abs(local);
    let inside = min(edge.x, min(edge.y, edge.z));
    if (inside <= 0.0) { continue; }
    let held = ${record('box + 4u')};
    let amount = held.x * smoothstep(0.0, extent.w, inside);
    if (amount <= 0.0) { continue; }
    let share = left * amount;
    let payload = u32(held.y);
${body}
    left -= share;
    covered += amount;
  }
  let scale = select(0.0, min(1.0, covered) / (1.0 - left), left < 1.0);
`;
}
