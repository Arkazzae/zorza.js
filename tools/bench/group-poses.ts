export const diagonals = [32, 96, 160, 224];
export const probeIndices = [0, 64, 128, 192];

export function groupPose(i: number, move: string) {
  const phase = i * Math.PI / 128;
  return { x: Math.round(24 * Math.sin(phase)), y: Math.round(24 * Math.cos(phase)),
    angle: move === 'translate' ? 0 : phase, scale: move === 'translate' ? 1 : 0.975 + 0.075 * Math.cos(phase) };
}

// For a quarter turn and integral translation the two axes have the same
// coverage. Count pixel centres inside the 100 disjoint sprite intervals.
export function expectedCoverage(i: number, move: string) {
  if (i < 4) return 160000;
  const scale = i === 8 ? 4 / 3 : groupPose(probeIndices[i - 4], move).scale;
  let length = 0;
  for (let x = -299; x < 299; x += 6) {
    length += Math.ceil((x + 4) * scale - 0.5) - Math.ceil(x * scale - 0.5);
  }
  return length * length;
}
