// node tools/bench/pixi-blocks-gpu.ts --pixi .shots/pixi823 --angles unique --out .shots/gpu-controls
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { collectBlockShots, type Launch } from './pixi-blocks.ts';
import { controlOrder, controlVerdict } from './pixi-controls.ts';

const backends = ['webgpu', 'webgl2'];
const version = '8.23.0';

// Each device has its own clock. Open it first in a fresh browser for each reading.
// P is the single PixiJS reading in each group. Keep it adjacent to A and reverse the pair.
export function gpuPlan(pixi: string, angles: string) {
  assert(pixi === version && (angles === 'unique' || angles === 'repeat'), 'expected PixiJS 8.23.0 and unique or repeat');
  const plan = [];
  for (let group = 1; group <= 9; group++) {
    const roles = controlOrder(group);
    roles.splice(roles.indexOf('A') + group % 2, 0, 'P');
    for (const backend of group % 2 ? backends : [...backends].reverse()) {
      for (const role of roles) {
        plan.push({ group, role, request: { backend, angles, pixi, order: role === 'P' ? 3 : 2 } });
      }
    }
  }
  return plan;
}

export function gpuVerdicts(rows: Launch[], angles: string) {
  const plan = gpuPlan(version, angles);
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
    assert.deepEqual(Object.keys(row.ms), [role === 'P' ? 'ParticleContainer' : 'addMany2D']);
    assert.deepEqual(row.chrome, rows[0].chrome);
    const first = rows.find(r => r.backend === backend)!;
    assert.equal(row.renderer, first.renderer);
    assert.deepEqual(row.adapter, first.adapter);
    assert(row.api);
    assert.deepEqual(row.api, first.api, 'work counters changed on ' + backend);
  }
  return backends.map(backend => {
    const series = rows.filter(r => r.backend === backend);
    const pixi = series.filter(r => r.role === 'P').map(r => r.ms.ParticleContainer);
    // Only A contributes to the library comparison. B/A calibrates it and D/C validates it.
    const samples = series.filter(r => r.role !== 'P').map(r => ({
      group: r.launch, role: r.role!, receipt: r.sha256, zorza: r.ms.addMany2D, pixi: pixi[r.launch - 1],
    }));
    const verdict = controlVerdict(samples);
    const zorza = samples.filter(r => r.role === 'A').map(r => r.zorza);
    const median = (series: number[]) => series.sort((a, b) => a - b)[4];
    return { backend, angles, metric: backend === 'webgpu' ? 'passBusyMs' : 'elapsedMs', launches: 9,
      medianMs: { addMany2D: median(zorza), ParticleContainer: median(pixi) }, verdict };
  });
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    pixi: { type: 'string' }, out: { type: 'string' }, angles: { type: 'string' },
  } });
  const { pixi, out, angles } = values;
  assert(pixi && out && angles, 'provide --pixi <dir> --out <empty dir> --angles unique|repeat');
  const { identity, rows } = await collectBlockShots({ pixi, out, angles, launches: 9, gpu: true, controls: true },
    pin => gpuPlan(pin, angles), import.meta.filename);
  const summary = gpuVerdicts(rows, angles);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ identity, summary, rows }, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify(summary, null, 2));
}
