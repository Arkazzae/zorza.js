// The fixture has three saturated colours on black. Compare coverage per
// centre, since two different silhouettes can cover the same number of pixels.
export function pixelCounts(a: Uint8ClampedArray, b: Uint8ClampedArray, transparent: boolean, halfTurn: boolean) {
  let alphaErrors = 0, covered = 0, other = 0, coverageErrors = 0, texelChanges = 0, ties = 0;
  for (let i = 0; i < a.length; i += 4) {
    const alpha = a[i+3];
    if (alpha !== b[i+3] || (transparent ? alpha !== 0 && alpha !== 128 : alpha !== 255)) alphaErrors++;
    const first = !!(a[i] || a[i+1] || a[i+2]), second = !!(b[i] || b[i+1] || b[i+2]);
    if (first) covered++;
    if (second) other++;
    if (first !== second) coverageErrors++;
    else if (first && (a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2])) {
      texelChanges++;
      // Pose 128 has centre (512,488), scale 9/10 and a half turn. Its
      // inverse maps an offset d to -10d/9. Test integral texel boundaries
      // using twice the pixel-centre offset. Ties still fail the image check.
      if (halfTurn) {
        const x = (i / 4) % 1024, y = Math.floor(i / 4096);
        if ((2 * x + 1 - 1024) % 9 === 0 || (2 * y + 1 - 976) % 9 === 0) ties++;
      }
    }
  }
  return { alphaErrors, covered, other, coverageErrors, texelChanges, ties };
}

// Only inspect failed images. For each kind keep the pixel furthest from a
// plausible sampling boundary, so an early run of ties can't hide an outlier.
export function mismatchDetails(a: Uint8ClampedArray, b: Uint8ClampedArray, transparent: boolean,
  pose: { x: number; y: number; angle: number; scale: number }) {
  const c = Math.cos(pose.angle) / pose.scale, s = Math.sin(pose.angle) / pose.scale;
  const details: Record<string, string | number> = {};
  // Nearest sprite centre is -297 + 6k. Its local texels span [0,4].
  const local = (d: number) => d + 299 - 6 * Math.max(0, Math.min(99, Math.round((d + 297) / 6)));
  const inner = (d: number) => Math.abs(d - Math.max(1, Math.min(3, Math.round(d))));
  for (let i = 0; i < a.length; i += 4) {
    const alpha = a[i+3];
    const rgb = a[i] !== b[i] || a[i+1] !== b[i+1] || a[i+2] !== b[i+2];
    if (!rgb && alpha === b[i+3] && (transparent ? alpha === 0 || alpha === 128 : alpha === 255)) continue;
    const first = !!(a[i] || a[i+1] || a[i+2]), second = !!(b[i] || b[i+1] || b[i+2]);
    const kind = first !== second ? (first ? 'onlyA' : 'onlyB') : rgb ? 'color' : 'alpha';
    const x = (i / 4) % 1024, y = Math.floor(i / 4096);
    const dx = x + 0.5 - 512 - pose.x, dy = y + 0.5 - 512 - pose.y;
    const u = local(c * dx + s * dy), v = local(c * dy - s * dx);
    const du = Math.abs(u - 2) - 2, dv = Math.abs(v - 2) - 2;
    const distance = kind === 'color' ? Math.min(inner(u), inner(v))
      : du > 0 && dv > 0 ? Math.hypot(du, dv) : Math.abs(Math.max(du, dv));
    const key = kind + 'MaxTexelDistance';
    if (Number(details[key] ?? -1) >= distance) continue;
    details[key] = distance;
    details[kind] = `${x},${y}:${a.subarray(i,i+4)}/${b.subarray(i,i+4)} uv=${u.toFixed(7)},${v.toFixed(7)}`;
  }
  return details;
}
