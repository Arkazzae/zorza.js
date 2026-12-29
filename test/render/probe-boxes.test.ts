import assert from 'node:assert/strict';
import test from 'node:test';
import { gridCell, irradianceGridGlsl } from '../../shaders/gl/irradiance-grid.glsl.ts';
import { PROBE_BOXES_GLSL } from '../../shaders/gl/probe-boxes.glsl.ts';
import type { Gl } from '../../src/gpu/gl.ts';
import { createMemory, releaseScope } from '../../src/gpu/resources.ts';
import { packIrradianceField, type IrradianceGridChange } from '../../src/render/irradiance-grid.ts';
import { loadGpuIrradianceGrid } from '../../src/render/irradiance-grid-webgpu.ts';
import { packProbeBoxes, probeBoxes, type ProbeBoxDesc, type ProbeBoxesOptions } from '../../src/render/probe-boxes.ts';
import { PROBE_BOX_BASE, PROBE_BOX_VEC4, probeCellsVec4 } from '../../src/render/probe-cells.ts';

const irradiance = (probes: number, value: number): Float32Array => new Float32Array(probes * 18).fill(value);
function room(x: number, probes = 2): ProbeBoxDesc {
  return { position: [x, 0, 0], size: [4, 3, 2], probes: [probes, 2, 2], fade: 0.5, irradiance: irradiance(probes * 4, Math.abs(x) + 1) };
}
const options = (over: Partial<ProbeBoxesOptions> = {}): ProbeBoxesOptions =>
  ({ maxBoxes: 4, maxProbes: 64, boxes: [{ id: 'a', ...room(0) }, { id: 'b', ...room(10) }], ...over });

/** The vec4 where the grid of the box in `slot` starts. */
const gridOf = (data: Float32Array, slot: number): number => data[(PROBE_BOX_BASE + slot * PROBE_BOX_VEC4) * 4 + 17];

test('each box is a grid in its own space behind the table and the records', () => {
  const packed = packProbeBoxes(options({ includesSky: true }));
  const pool = probeCellsVec4(4);
  // 4 boxes of 4 vec4 header each and 64 probes of 8 vec4.
  assert.equal(packed.data.length, (pool + 4 * 4 + 64 * 8) * 4);
  assert.equal(packed.probes, 16);
  assert.equal(packed.active, 2);
  assert.deepEqual([gridOf(packed.data, 0), gridOf(packed.data, 1)], [pool, pool + 4 + 8 * 8]);
  const grid = gridOf(packed.data, 1) * 4;
  // Bounds are the half sizes about the box's centre; one probe spacing is 4, 3 and 2 m, and the sky flag is set.
  assert.deepEqual([...packed.data.subarray(grid, grid + 3)], [-2, -1.5, -1]);
  assert.deepEqual([...packed.data.subarray(grid + 12, grid + 16)], [2, 1.5, 1, 1]);
  assert.equal(packed.data[grid + 16], 11);
  assert.equal(packed.data[3], 0);
  assert.equal(packProbeBoxes(options({ addToLightmaps: true })).data[3], -1);
});

test('boxes arrive, move, refill and leave, and the named ranges carry every change', () => {
  const packed = packProbeBoxes(options()), mirror = packed.data.slice();
  const apply = (change: IrradianceGridChange): number => {
    packed.write(change);
    let floats = 0;
    packed.flush((first, end) => { mirror.set(packed.data.subarray(first, end), first); floats += end - first; }, {} as never);
    assert.deepEqual(Buffer.from(mirror.buffer), Buffer.from(packed.data.buffer));
    return floats;
  };
  apply({ boxId: 'c', box: room(-20, 4) });
  assert.deepEqual([packed.probes, packed.active], [32, 3]);
  assert.equal(gridOf(packed.data, 2), probeCellsVec4(4) + 2 * (4 + 64));
  // A move inside the same cells uploads the record alone: five vec4s.
  assert.equal(apply({ boxId: 'a', position: [0.01, 0, 0] }), 20);
  assert.equal(apply({ boxId: 'a', weight: 0 }), 4);
  assert.equal(packed.active, 2);
  // A range of two probes is 64 floats.
  assert.equal(apply({ boxId: 'c', firstProbe: 3, irradiance: irradiance(2, 7) }), 64);
  assert.equal(packed.data[(gridOf(packed.data, 2) + 4 + 3 * 8) * 4], 7);
  apply({ boxId: 'a', box: null });
  assert.equal(packed.probes, 24);
  // The freed room is the first run that fits again.
  apply({ boxId: 'd', box: room(30) });
  assert.equal(gridOf(packed.data, 0), probeCellsVec4(4));
  // Replacing a box keeps its slot.
  apply({ boxId: 'b', box: room(10) });
  assert.equal(packed.probes, 32);
  const report: Record<string, number> = {};
  packed.flush(() => {}, report as never);
  assert.deepEqual(report, { probes: 32, boxes: 3, crowdedCells: 0 });
});

test('a probe range may repeat the placement the box has, not change it', () => {
  const packed = packProbeBoxes(options()), desc = room(10);
  const own = { min: [-2, -1.5, -1], max: [2, 1.5, 1] } as const;
  // The whole description and a producer's grid in the box's space, each with a range of two probes.
  packed.write({ ...desc, irradiance: irradiance(8, 5), boxId: 'b', position: [10, 0, 0], firstProbe: 1, probeCount: 2 } as IrradianceGridChange);
  packed.write({ boxId: 'b', irradiance: irradiance(8, 6), bounds: own, size: [4, 3, 2], firstProbe: 0, probeCount: 1 } as never);
});

test('a changed placement with a probe range is refused', () => {
  const packed = packProbeBoxes(options()), before = packed.data.slice();
  for (const over of [{ position: [10.5, 0, 0] }, { rotation: [0, 1, 0, 0] }, { size: [4, 3, 3] }, { bounds: { min: [-2, -1.5, -1], max: [2, 1.5, 2] } }]) {
    assert.throws(() => packed.write({ boxId: 'b', irradiance: irradiance(8, 5), ...over } as IrradianceGridChange), /new size needs a new box/);
  }
  assert.deepEqual(Buffer.from(packed.data.buffer), Buffer.from(before.buffer));
});

test('an added box without probes is empty until filled', () => {
  const packed = packProbeBoxes(options({ boxes: [] }));
  packed.write({ boxId: 'a', box: { position: [0, 0, 0], size: [1, 1, 1], probes: [2, 2, 2], fade: 0.1, weight: 0 } });
  assert.equal(packed.active, 0);
  const grid = gridOf(packed.data, 0);
  // Radiance 0 in every lobe; with visibility absent the first moments read 1.
  assert.equal(packed.data[(grid + 4) * 4], 0);
});

test('bad input is refused with the box named, and leaves the set as it was', () => {
  assert.throws(() => packProbeBoxes(options({ maxBoxes: 0 })), /maxBoxes/);
  assert.throws(() => packProbeBoxes(options({ maxProbes: 4 })), /maxProbes/);
  assert.throws(() => packProbeBoxes(options({ cellSize: 0 })), /cellSize/);
  assert.throws(() => packProbeBoxes(options({ includesSky: true, addToLightmaps: true })), /baked sky/);
  assert.throws(() => packProbeBoxes(options({ boxes: [{ id: 'a', ...room(0) }, { id: 'a', ...room(1) }] })), /two boxes/);
  const packed = packProbeBoxes(options()), before = packed.data.slice();
  const bad = (change: unknown, message: RegExp): void => {
    assert.throws(() => packed.write(change as IrradianceGridChange), message);
    assert.deepEqual(Buffer.from(packed.data.buffer), Buffer.from(before.buffer), String(message));
  };
  bad({ boxId: 'x', weight: 1 }, /unknown boxId 'x'/);
  bad({ boxId: 'x', box: null }, /unknown boxId/);
  bad({ gridId: 'a', weight: 1 }, /boxId/);
  bad({ boxId: 'c', box: { ...room(0), fade: 0 } }, /'c'.*fade/);
  bad({ boxId: 'c', box: { ...room(0), size: [1, 0, 1] } }, /'c'.*size/);
  bad({ boxId: 'c', box: { ...room(0), rotation: [0, 0, 0, 2] } }, /'c'.*quaternion/);
  bad({ boxId: 'c', box: { ...room(0), probes: [1, 2, 2] } }, /2–32/);
  bad({ boxId: 'a', box: { ...room(0), irradiance: irradiance(8, -1) } }, /finite nonnegative/);
  bad({ boxId: 'a', position: [NaN, 0, 0] }, /position/);
  bad({ boxId: 'a', rotation: [1, 1, 0, 0] }, /quaternion/);
  bad({ boxId: 'a' }, /expected box, weight/);
  bad({ boxId: 'a', weight: 2 }, /weight/);
  bad({ boxId: 'a', irradiance: irradiance(8, 1), bounds: { min: [0, 0, 0], max: [1, 1, 1] } }, /new size needs a new box/);
  // 64 probes: 16 are taken, 9 x 4 = 36 fit, a second such box does not.
  packed.write({ boxId: 'c', box: room(0, 9) });
  assert.throws(() => packed.write({ boxId: 'd', box: room(0, 9) }), /no room for 36 probes.*12 probes are free of maxProbes 64/);
  packed.write({ boxId: 'd', box: room(0) });
  assert.throws(() => packed.write({ boxId: 'e', box: room(0) }), /maxBoxes is 4/);
});

test('a source gives each scene a copy of its own, and a grid set refuses box changes', () => {
  const source = probeBoxes(options());
  const first = source.pack(), second = packIrradianceField(source);
  first.write({ boxId: 'a', box: null });
  assert.equal(first.probes, 8);
  assert.equal(second.probes, 16);
  const grid = { bounds: { min: [0, 0, 0], max: [1, 1, 1] }, size: [2, 2, 2], irradiance: irradiance(8, 1) } as const;
  assert.throws(() => packIrradianceField(grid).write({ boxId: 'a', weight: 1 }), /grid set/);
  assert.throws(() => packIrradianceField(grid).write({ boxId: 'a', irradiance: irradiance(8, 1) }), /probe boxes/);
  assert.throws(() => packIrradianceField({ grids: [{ ...grid, id: 'g', fade: 1 }] }).write({ boxId: 'a', box: null }), /no boxes/);
});

test('a source loads the code of the backend asked for', async () => {
  const source = probeBoxes(options());
  assert.equal((await source.load('webgpu')).name, 'createGpuProbeBoxes');
  assert.equal((await source.load('webgl2')).name, 'prepareGlProbeBoxes');
});

test('WebGPU uploads each changed range into one storage buffer and releases it', async () => {
  const writes: number[][] = [];
  let made = 0, destroyed = 0;
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 27, maxBufferSize: 1 << 28 },
    createBuffer: ({ size }: { size: number }) => ({ size, destroy: () => { destroyed++; }, id: made++ }),
    queue: { writeBuffer: (_b: unknown, offset: number, _d: unknown, first: number, count: number) => writes.push([offset, first, count]) },
  } as unknown as GPUDevice;
  const g = globalThis as Record<string, unknown>;
  g.GPUBufferUsage ??= { STORAGE: 1, COPY_DST: 2 };
  const mem = createMemory();
  const grid = await loadGpuIrradianceGrid(device, mem, probeBoxes(options()));
  assert.equal(grid.caps.supported, true);
  assert.deepEqual([grid.caps.boxes, grid.caps.probes, grid.caps.activeGrids], [2, 16, 2]);
  assert.equal(grid.mode, 256 | 1024);
  assert.equal(made, 1);
  writes.length = 0;
  const before = grid.caps.uploadBytes;
  grid.update({ boxId: 'a', weight: 0 });
  assert.deepEqual(writes, [[(PROBE_BOX_BASE * 4 + 16) * 4, PROBE_BOX_BASE * 4 + 16, 4]]);
  assert.equal(grid.caps.uploadBytes - before, 16);
  assert.equal(grid.caps.activeGrids, 1);
  releaseScope(mem);
  assert.equal(destroyed, 1);
});

test('a box receiver reads each box’s grid, and a plain grid’s text knows nothing of boxes', () => {
  const stock = 'vec3 shadeSurface(\n  if (!lightmapped && frame.time.w == 0.0)\n indirectDiffuse = lm;\n indirectDiffuse = textureLod(ambientCube, N, 0.0).rgb;';
  const boxes = irradianceGridGlsl(stock, false, gridCell() + PROBE_BOXES_GLSL);
  assert.ok(boxes.includes('gridCellDiffuse(payload, local,') && boxes.includes('vec4 gridCellDiffuse(int start,'));
  assert.ok(!irradianceGridGlsl(stock).includes('gridCellDiffuse'));
});
