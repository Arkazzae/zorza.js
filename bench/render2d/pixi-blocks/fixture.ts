export const count = 10_000, half = count / 2, width = 1000, height = 1000;
export type Angles = 'repeat' | 'unique' | 'mixed';

// Two opaque, asymmetric 6 × 4 images. Each sprite stays within its own 10 × 10 cell.
export const pixels = [0, 1].map(k => {
  const data = new Uint8Array(6 * 4 * 4);
  for (let i = 0; i < 24; i++) data.set([40 + 100 * k, 10 + 9 * i, 32 + 32 * (i % 6), 255], 4 * i);
  return data;
});

// Stay clear of rasterization edges and nearest-texel ties at every pixel centre.
function safe(angle: number): boolean {
  const c = Math.cos(angle), s = Math.sin(angle);
  for (let y = -3.5; y <= 3.5; y++) for (let x = -3.5; x <= 3.5; x++) {
    const u = x * c + y * s, v = y * c - x * s;
    if (Math.abs(u) > 3.02 || Math.abs(v) > 2.02) continue;
    if (Math.min(Math.abs(u - Math.round(u)), Math.abs(v - Math.round(v))) < 0.02) return false;
  }
  return true;
}

export function motion(mode: Angles): Float64Array[] {
  const safeAngles: number[] = [];
  for (let i = 1; i < 1570; i++) if (safe(i / 1000)) safeAngles.push(i / 1000);
  if (safeAngles.length < 32) throw new Error('Too few safe rotations');
  const frames = Array.from({ length: 32 }, (_, t) => {
    const poses = new Float64Array(3 * count), directions = new Set<number>();
    for (let i = 0; i < count; i++) {
      // In each mixed block the first 256 angles change and the rest can reuse their cached rotation.
      const step = mode === 'mixed' && i % half >= 256 ? 0 : t;
      const phase = (13 * i + 7 * step) & 31;
      poses[3 * i] = 10 * (i % 100) + 5 + ((i + t) & 1 ? 1 : -1);
      poses[3 * i + 1] = 10 * Math.floor(i / 100) + 5 + (((i >> 1) + t) & 1 ? 1 : -1);
      // The base headings are at least 0.001 radians apart. Within a moving or fixed
      // section, equal headings are 32 indices apart. Pad boundaries by 16 so even
      // adjacent angles in different sections stay distinct after a Float32 upload.
      const zone = mode === 'mixed' ? 2 * Math.floor(i / half) + Number(i % half >= 256) : 0;
      const offset = mode === 'repeat' ? 0 : (i + 1 + 16 * zone) * 1e-8;
      const angle = safeAngles[Math.floor(phase * safeAngles.length / 32)] + offset;
      poses[3 * i + 2] = angle;
      directions.add(angle);
    }
    if (directions.size !== (mode === 'repeat' ? 32 : count)) throw new Error('Unexpected number of directions');
    return poses;
  });
  for (let t = 0; t < frames.length; t++) {
    const current = frames[t], next = frames[(t + 1) % frames.length];
    for (let i = 0; i < current.length; i++) {
      const fixed = mode === 'mixed' && i % 3 === 2 && Math.floor(i / 3) % half >= 256;
      if ((current[i] === next[i]) !== fixed) throw new Error('Unexpected pose change');
    }
  }
  return frames;
}

/** Inverse rotation of each pixel centre, over opaque black. No renderer contributes to this reference. */
export function expected(poses: Float64Array): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 3; i < rgba.length; i += 4) rgba[i] = 255;
  for (let i = 0; i < count; i++) {
    const tx = poses[3 * i], ty = poses[3 * i + 1], a = poses[3 * i + 2];
    const c = Math.cos(a), s = Math.sin(a), data = pixels[i < half ? 0 : 1];
    for (let y = -4; y < 4; y++) for (let x = -4; x < 4; x++) {
      const u = Math.floor((x + 0.5) * c + (y + 0.5) * s + 3);
      const v = Math.floor((y + 0.5) * c - (x + 0.5) * s + 2);
      if (u < 0 || u >= 6 || v < 0 || v >= 4) continue;
      const src = 4 * (u + 6 * v), dst = 4 * (tx + x + (ty + y) * width);
      rgba[dst] = data[src]; rgba[dst + 1] = data[src + 1]; rgba[dst + 2] = data[src + 2];
    }
  }
  return rgba;
}
