// A 120-frame flight through near, mixed and far cuts. The second fixture uses three opaque materials.
export const frames = 120;
export function viewpoint(frame: number, width: number, height: number, multi = false, second = false) {
  const phase = frame % frames / frames * Math.PI * 2;
  const p = 0.5 - 0.5 * Math.cos(phase);
  const z = 9 + p * (multi ? 78 : 58), x = (second ? -1 : 1) * (2 + 5 * Math.sin(phase));
  const y = 3 + 12 * p;
  return { position: [x, y, z], forward: [-x, 1.8 - y, -z - 3], projection: 'perspective' as const,
    fovY: 0.71 + 0.12 * Math.sin(phase), outputWidth: width, outputHeight: height, near: 0.1 };
}

export function instances(multi: boolean) {
  return (multi ? [[0, 0, 0], [-24.5, 1, -6], [24.5, -0.5, 2]] : [[0, 0, 0]]).map(position => ({
    position, matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, ...position, 1],
  }));
}
