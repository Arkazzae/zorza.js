import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAdapter } from '../../bench/adapters/zorza.ts';
import { TIERS, type QualityKnobs } from '../../src/render/quality.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';

test('Zorza adapter reports each engine’s active settings and restores the high tier', async () => {
  const gpu = installFakeWebGpu();
  const high = TIERS.high, defaults = { ...high };
  async function check(query: string, expected: QualityKnobs): Promise<void> {
    const adapter = createAdapter();
    try {
      const params = new URLSearchParams(query);
      const start = adapter.init(gpu.canvas, { width: 64, height: 48, params });
      assert.equal(TIERS.high, high);
      await start;
      const info = adapter.info();
      assert.equal(info.msaa, expected.msaa);
      assert.deepEqual((info.settings as { knobs: QualityKnobs }).knobs, expected);
      const tier = info.notes.find(note => note.startsWith('tier high'));
      assert.ok(tier);
      assert.ok(tier.includes(`MSAA ${info.msaa}×`), tier);
      assert.ok(tier.includes(`opaqueColor ${expected.opaqueColor}`), tier);
      const shared = params.get('optics') === 'shared';
      assert.equal(info.toneMapping === 'shared Neutral output', shared);
      if (shared) assert.ok(info.notes.some(note => note.includes(`Depth input is ${expected.depthOfField ? 'on' : 'off'}`)));
    } finally {
      adapter.destroy?.();
    }
  }
  try {
    await Promise.all([
      check('scene=glass&opaqueColor=previous', { ...defaults, opaqueColor: 'previous' }),
      check('scene=post&optics=shared&dof=0', { ...defaults, msaa: 1, depthOfField: false }),
      check('scene=post&optics=shared&dof=1', { ...defaults, msaa: 1, depthOfField: true }),
      check('scene=post', defaults),
    ]);
    assert.equal(TIERS.high, high);
    assert.deepEqual(TIERS.high, defaults);
  } finally {
    gpu.restore();
  }
});

test('Zorza adapter reports the WebGL sample count when the format cannot support the tier request', async () => {
  const { gl } = createFakeGl();
  gl.getInternalformatParameter = () => new Int32Array([1]);
  const adapter = createAdapter();
  try {
    await adapter.init(new FakeCanvas(gl, 64, 48).canvas, { width: 64, height: 48, params: new URLSearchParams('backend=webgl2') });
    const info = adapter.info();
    assert.equal((info.settings as { knobs: QualityKnobs }).knobs.msaa, 4);
    assert.equal(info.msaa, 1);
    assert.ok(info.notes.some(note => note.includes('MSAA 1×')));
  } finally {
    adapter.destroy?.();
  }
});
