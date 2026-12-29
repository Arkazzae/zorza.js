import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { createGpuIrradianceGrid } from '../../src/render/irradiance-grid-webgpu.ts';
import { packIrradianceField, packIrradianceGrid, type IrradianceGridSetDesc } from '../../src/render/irradiance-grid.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

const valley = {
  id: 'valley', fade: 2, size: [2, 2, 2], bounds: { min: [-8, -4, -4], max: [2, 4, 4] }, irradiance: new Float32Array(8 * 18).fill(0.25),
} as const;
const islands = {
  ...valley, id: 'islands', fade: 1, weight: 0.5, bounds: { min: [-2, -4, -4], max: [8, 4, 4] },
  irradiance: new Float32Array(8 * 18).fill(0.125), visibility: new Float32Array(8 * 12).fill(1), maxRayDistance: 16,
} as const;
const set: IrradianceGridSetDesc = { grids: [valley, islands] };

test('grid directory preserves the original regional payloads, local ranges and stable IDs', () => {
  const packed = packIrradianceField(set), a = packIrradianceGrid(valley), b = packIrradianceGrid(islands);
  const start = 8 + a.data.length;
  assert.deepEqual([...packed.data.slice(0, 8)], [2, 1, 2, 2, start / 4, 0.5, 1, 2]);
  assert.deepEqual(packed.data.slice(8, start), a.data);
  assert.deepEqual(packed.data.slice(start), b.data);
  assert.equal(packed.probes, 16);
  const range = { gridId: 'islands', firstProbe: 2, probeCount: 3, irradiance: new Float32Array(8 * 18).fill(2), visibility: islands.visibility };
  packed.write(range);
  assert.deepEqual([packed.first, packed.end], [start + 16 + 2 * 32, start + 16 + 5 * 32]);
  assert.equal(packed.data[packed.first], 2);
  assert.equal(packed.data[packed.end], 0.125);
  assert.deepEqual(packed.data.slice(8, start), a.data);
  packed.write({ gridId: 'valley', firstProbe: 7, irradiance: new Float32Array(18).fill(1) });
  assert.equal(packed.end, start);
  assert.equal(packed.data[start - 32], 1);
  packed.write({ gridId: 'islands', weight: 0 });
  packed.write({ gridId: 'islands', weight: 0 });
  assert.equal(packed.active, 1);
  assert.deepEqual([packed.first, packed.end], [4, 8]);
  packed.write({ gridId: 'islands', weight: 0.5 });
  assert.equal(packed.active, 2);
  assert.equal(packed.data[start + 16 + 2 * 32], 2);
  const reversed = packIrradianceField({ grids: [islands, valley] });
  reversed.write(range);
  assert.equal(reversed.data[8 + 16 + 2 * 32], 2);
});

test('invalid grids and updates fail atomically without replacing other ranges', () => {
  assert.throws(() => packIrradianceField({ grids: [] }), /1–4 grids/);
  assert.throws(() => packIrradianceField({ grids: new Array(5).fill(valley) }), /1–4 grids/);
  assert.throws(() => packIrradianceField({ grids: [valley, valley] }), /unique/);
  assert.throws(() => packIrradianceField({ grids: [{ ...valley, id: '' }] }), /nonempty/);
  for (const fade of [0, -1, NaN, 1e-80, Infinity]) assert.throws(() => packIrradianceField({ grids: [{ ...valley, fade }] }), /fade/);
  const single = packIrradianceField(valley);
  assert.throws(() => single.write({ gridId: 'valley', weight: 0 }), /grid set/);
  assert.throws(() => single.write({ gridId: 'valley', irradiance: valley.irradiance }), /grid set/);
  const f = packIrradianceField(set), before = f.data.slice();
  assert.throws(() => f.write({ irradiance: valley.irradiance }), /unknown gridId/);
  assert.throws(() => f.write({ gridId: 'missing', weight: 0 }), /unknown gridId/);
  assert.throws(() => f.write({ gridId: 'islands', irradiance: islands.irradiance }), /visibility/);
  assert.throws(() => f.write({ gridId: 'valley', irradiance: valley.irradiance, firstProbe: 1 }), /in-bounds/);
  for (const weight of [NaN, -1, 2, Infinity, '0' as never]) assert.throws(() => f.write({ gridId: 'valley', weight }), /weight/);
  assert.throws(() => f.write({ gridId: 'valley', weight: 0, irradiance: valley.irradiance }), /separately/);
  assert.throws(() => f.write({ gridId: 'valley', weight: 0, firstProbe: 0 }), /separately/);
  // Beside a weight they would be dropped without a word.
  assert.throws(() => f.write({ gridId: 'valley', weight: 0, bounds: { min: [0, 0, 0], max: [1, 1, 1] } }), /separately/);
  assert.throws(() => f.write({ gridId: 'valley', weight: 0, offsets: new Float32Array(3) } as never), /separately/);
  assert.deepEqual(f.data, before);
  assert.deepEqual([f.first, f.end, f.active], [0, f.data.length, 2]);
});

test('a set that cannot fit reports supported, allocated and active counts separately', () => {
  const constrained = { limits: { maxBufferSize: 4096, maxStorageBufferBindingSize: 1280 } } as GPUDevice;
  const grid = createGpuIrradianceGrid(constrained, createMemory(), set);
  const c = grid.caps;
  assert.deepEqual([c.requestedGrids, c.supportedGrids, c.allocatedGrids, c.activeGrids, c.byteLimit], [2, 1, 0, 0, 1280]);
  assert.equal(c.supported, false);
  assert.equal(c.residentBytes, 0);
  assert.match(c.reason!, /buffer limit/);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(backend + ': single and multi-grid programs coexist and one local update uploads only its own records', async () => {
    const gpu = backend === 'webgpu' ? installFakeWebGpu() : null, gl = gpu ? null : createFakeGl();
    const engine = await createEngine(gpu?.canvas ?? new FakeCanvas(gl!.gl).canvas, { backend, tier: 'medium' });
    try {
      const shaders: string[] = [];
      if (gpu) {
        const device = gpu.device()!, create = device.createShaderModule.bind(device);
        device.createShaderModule = d => { shaders.push(d.code); return create(d); };
      }
      const mesh = buildMesh({ name: 'plane', positions: [-1, -1, 0, 1, -1, 0, 0, 1, 0], indices: [0, 1, 2] });
      const content = { meshes: [mesh], materials: [{ name: 'white' }], statics: [{ mesh: 0 }] };
      const a = await engine.createScene(content, { irradianceGrid: valley });
      const b = await engine.createScene(content, { irradianceGrid: set });
      if (gl) shaders.push(...gl.named('shaderSource').map(call => call[2] as string));
      const lit = shaders.filter(t => t.includes('gridDiffuse(P, N, s.ng)'));
      assert.ok(lit.some(t => !t.includes('gridCellDiffuse(')), 'single grid keeps the stock sampler');
      assert.ok(lit.some(t => t.includes('gridCellDiffuse(') && t.includes('coverage += fade')), 'weighted path uses the shared allocation');
      const caps = b.irradianceGridCaps!, initial = caps.uploadBytes;
      assert.deepEqual([caps.activeGrids, caps.allocatedGrids, caps.supportedGrids, initial], [2, 2, 2, 2208]);
      b.updateIrradianceGrid({ gridId: 'islands', weight: 0 });
      assert.equal(caps.activeGrids, 1);
      assert.equal(caps.uploadBytes - initial, 16);
      b.updateIrradianceGrid({ gridId: 'islands', firstProbe: 6, probeCount: 2, irradiance: islands.irradiance, visibility: islands.visibility });
      assert.equal(caps.uploadBytes - initial, 16 + 2 * 128);
      assert.equal(a.irradianceGridCaps!.uploadBytes, 1088);
      const camera = engine.createCamera({ position: [0, 0, 3], target: [0, 0, 0] });
      engine.frame(b, camera, 0);
      engine.frame(a, camera, 16);
      assert.equal(engine.stats.lateCompiles, 0);
      b.destroy(); a.destroy();
      assert.deepEqual(gpu?.misuse ?? gl!.misuse, []);
    } finally { engine.destroy(); gpu?.restore(); }
  });
}

test('live indirect can overlay lightmaps without adding the baked sky twice', () => {
  const local = { ...valley, addToLightmaps: true };
  const solo = packIrradianceGrid(local), both = packIrradianceField({ grids: [local, { ...islands, addToLightmaps: true }] });
  assert.equal(solo.data[3], -1);
  assert.equal(both.data[3], -2);
  assert.equal(both.data.byteLength, packIrradianceField(set).data.byteLength);
  assert.throws(() => packIrradianceField({ grids: [local, islands] }), /agree/);
  assert.throws(() => packIrradianceGrid({ ...local, includesSky: true }), /sky/);
});
