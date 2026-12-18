// node tools/bench/pixi-blocks-gpu.ts --pixi .shots/pixi823 --angles unique --out .shots/gpu-controls [--sprites]
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { collectBlockShots, type Launch } from './pixi-blocks.ts';
import { gpuControlOrder, gpuComparison } from './pixi-controls.ts';

const backends = ['webgpu', 'webgl2'];
const version = '8.23.0';

// Each device has its own clock. Open it first in a fresh browser for each reading.
// P is the single PixiJS reading in each group. Keep it adjacent to A and reverse the pair.
export function gpuPlan(pixi: string, angles: string, sprites = false) {
  assert(pixi === version && (angles === 'unique' || angles === 'repeat'), 'expected PixiJS 8.23.0 and unique or repeat');
  assert.equal(typeof sprites, 'boolean', 'expected a boolean --sprites flag');
  const first = sprites ? 0 : 2;
  const plan = [];
  for (let group = 1; group <= 9; group++) {
    const roles = gpuControlOrder(group);
    for (const backend of group % 2 ? backends : [...backends].reverse()) {
      for (const role of roles) {
        plan.push({ group, role, request: { backend, angles, pixi, order: role === 'P' ? first + 1 : first } });
      }
    }
  }
  return plan;
}

export function gpuVerdicts(rows: Launch[], angles: string, sprites = false) {
  const plan = gpuPlan(version, angles, sprites);
  const local = sprites ? 'addSprite' : 'addMany2D';
  const reference = sprites ? 'Sprite' : 'ParticleContainer';
  assert.equal(rows.length, plan.length, 'incomplete GPU controls');
  const receipts = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const { group, role, request } = plan[i];
    assert.equal(row.launch, group);
    assert.equal(row.role, role);
    const { backend, angles, pixi, order } = row;
    assert.deepEqual({ backend, angles, pixi, order }, request);
    assert(/^[a-f0-9]{64}$/.test(row.sha256) && !receipts.has(row.sha256), 'invalid or repeated shot');
    receipts.add(row.sha256);
    const name = role === 'P' ? reference : local;
    assert.deepEqual(Object.keys(row.ms), [name]);
    assert(Number.isFinite(row.ms[name]) && row.ms[name] > 0, 'invalid GPU time for ' + name);
    assert.deepEqual(row.chrome, rows[0].chrome);
    const first = rows.find(r => r.backend === backend)!;
    assert.equal(row.renderer, first.renderer);
    assert.deepEqual(row.adapter, first.adapter);
    assert(row.api);
    assert.deepEqual(row.api, first.api, 'work counters changed on ' + backend);
  }
  return backends.map(backend => {
    const series = rows.filter(r => r.backend === backend);
    return { backend, angles, metric: backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs', launches: 9,
      ...gpuComparison(series, r => r.ms[r.role === 'P' ? reference : local], local, reference) };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    pixi: { type: 'string' }, out: { type: 'string' }, angles: { type: 'string' }, sprites: { type: 'boolean', default: false },
  } });
  const { pixi, out, angles, sprites } = values;
  assert(pixi && out && angles, 'provide --pixi <dir> --out <empty dir> --angles unique|repeat [--sprites]');
  const { identity, rows } = await collectBlockShots({ pixi, out, angles, launches: 9, gpu: true, controls: true },
    pin => gpuPlan(pin, angles, sprites), import.meta.filename);
  const summary = gpuVerdicts(rows, angles, sprites);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ identity, summary, rows }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
}
