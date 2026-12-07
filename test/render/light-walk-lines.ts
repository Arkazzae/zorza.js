// What the uniform flat light walk (shaders/forward.wgsl.ts LOCAL_LIGHT, shadeSurface) changed in the forward module
// texts: the local lights' one loop, over lightRange()'s list, became a branch on frame.clusterDims.w between a flat loop
// whose light index is uniform across the wave (so each light's record loads once per wave, not once per invocation)
// and the clustered loop, both around the same body. Undoing it gives each text of before byte for byte, which
// test/render/shader-hashes.test.ts and additive.test.ts check against their fixtures; nothing else in any text changed.

const HEAD = `  // The local lights: in the flat walk every invocation takes the same index, uniform across the wave, so the GPU
  // loads each light's record once per wave instead of once per invocation; the clustered walk takes this fragment's
  // froxel's. Both visit lights in ascending index order, so they sum identically (LOCAL_LIGHT is the one body).
  if (frame.clusterDims.w == 0u) {
  for (var li = 0u; li < frame.counts.x; li++) {
`;
const MIDDLE = `  }
  } else {
  let range = lightRange(in.clip);
  for (var k = 0u; k < range.y; k++) {
    let li = lightIndex(range.x, k);
`;
const TAIL = '  }\n  }\n';
const BEFORE_HEAD = `  let range = lightRange(in.clip);
  for (var k = 0u; k < range.y; k++) {
    let li = lightIndex(range.x, k);
`;

/** The text before the flat walk; throws unless the branch occurs once with the same body twice (`name` in the message). */
export function undoLocalLightWalk(text: string, name: string): string {
  const h = text.indexOf(HEAD);
  if (h < 0 || text.indexOf(HEAD, h + 1) >= 0) throw new Error(`${name}: the flat light walk does not occur once`);
  const bodyStart = h + HEAD.length;
  const m = text.indexOf(MIDDLE, bodyStart);
  if (m < 0) throw new Error(`${name}: the clustered light walk is missing`);
  const body = text.slice(bodyStart, m);
  const second = m + MIDDLE.length;
  if (text.slice(second, second + body.length) !== body || !text.startsWith(TAIL, second + body.length)) {
    throw new Error(`${name}: the two light walks differ`);
  }
  return `${text.slice(0, h)}${BEFORE_HEAD}${body}  }\n${text.slice(second + body.length + TAIL.length)}`;
}
