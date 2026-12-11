import { makeField, OCCLUDER } from './base/bench/volume/field.ts';

const { fields: [density], n, halfSize, position } = makeField('cloud');
const clamp = (x, max) => Math.min(max, Math.max(0, x));
const occupancy = size => {
  const b = Math.ceil(n / size), cells = new Uint8Array(b ** 3);
  for (let z = 0; z < b; z++) for (let y = 0; y < b; y++) for (let x = 0; x < b; x++) {
    scan: for (let tz = Math.max(0, z * size - 1); tz <= Math.min(n - 1, (z + 1) * size); tz++) {
      for (let ty = Math.max(0, y * size - 1); ty <= Math.min(n - 1, (y + 1) * size); ty++) {
        for (let tx = Math.max(0, x * size - 1); tx <= Math.min(n - 1, (x + 1) * size); tx++) {
          if (!density[(tz * n + ty) * n + tx]) continue;
          cells[(z * b + y) * b + x] = 1;
          break scan;
        }
      }
    }
  }
  return { size, b, cells };
};
const grids = [4, 8, 13].map(occupancy);
const rgb = [];
let zeroTexels = 0;
for (const val of density) zeroTexels += Number(val === 0);
for (const [width, height] of [[1920,1080],[2560,1664]]) {
  const lowWidth = Math.ceil(width / 2), lowHeight = Math.ceil(height / 2);
  const counts = grids.map(({ size, b, cells }) => ({
    brickSide: size, bricks: b ** 3, emptyBricks: b ** 3 - cells.reduce((a,v)=>a+v,0),
    emptySamples: 0, totalBrickVisits: 0, emptyBrickVisits: 0,
  }));
  let rays = 0, clippedRays = 0, totalSamples = 0, exactEmptySamples = 0;
  const start = performance.now();
  for (let y = 0; y < lowHeight; y += 2) for (let x = 0; x < lowWidth; x += 2) {
    const wy = (0.5 - (y + 0.5) / lowHeight) * 6;
    const wx = ((x + 0.5) / lowWidth - 0.5) * 6 * width / height;
    const u = (wx - position[0]) / (2 * halfSize[0]) + 0.5;
    const v = (wy - position[1]) / (2 * halfSize[1]) + 0.5;
    if (u < 0 || u > 1 || v < 0 || v > 1) continue;
    const clipped = Math.abs(wx - OCCLUDER.x) < OCCLUDER.width / 2 && Math.abs(wy - OCCLUDER.y) < OCCLUDER.height / 2;
    const dither = ((52.9829189 * (((x+0.5) * 0.06711056 + (y+0.5) * 0.00583715) % 1)) % 1);
    // Medium tier, 40 sample centers. The orthographic ray travels from +z to -z, or to z=0 against the building.
    rays++;
    clippedRays += Number(clipped);
    const xy0 = [u,v].map(p => Math.floor(clamp(p * n - 0.5, n - 1)));
    const xy1 = xy0.map(p => Math.min(n - 1, p + 1));
    const previousBricks = grids.map(() => -1);
    for (let i = 0; i < 40; i++) {
      const w = 1 - (i + dither) / 40 * (clipped ? 0.5 : 1);
      const z0 = Math.floor(clamp(w * n - 0.5, n - 1)), z1 = Math.min(n - 1, z0 + 1);
      const isEmpty = (z,y,x) => density[(z*n+y)*n+x] === 0;
      if ([z0,z1].every(z => [xy0[1],xy1[1]].every(y => [xy0[0],xy1[0]].every(x => isEmpty(z,y,x))))) exactEmptySamples++;
      for (let index = 0; index < grids.length; index++) {
        const { b, size, cells } = grids[index];
        const coord = p => clamp(Math.floor(p * n / size), b - 1);
        const brick = (coord(w) * b + coord(v)) * b + coord(u);
        const empty = cells[brick] === 0;
        counts[index].emptySamples += Number(empty);
        if (previousBricks[index] !== brick) {
          counts[index].totalBrickVisits++;
          counts[index].emptyBrickVisits += Number(empty);
          previousBricks[index] = brick;
        }
      }
      totalSamples++;
    }
  }
  rgb.push({ width, height, rays, clippedRays, totalSamples, exactEmptySamples, counts, analysisMs: performance.now() - start });
}
console.log(JSON.stringify({ densitySide:n, zeroTexels, voxels:density.length, marchSamples:40, screenStride:2, sizes:rgb }, null, 2));
