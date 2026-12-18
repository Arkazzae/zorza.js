import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { readWindow, summarize, vectorPlan, verifyClock } from '../../tools/bench/vector-controls.ts';

const clock = { isolated:true, minimumStepMs:0.005, increments:300 };
const cpu = { warmup:16, samples:48, paints:32, raw:Array.from({length:48},(_,i) =>
  ({ first:i%2 ? 'pixi' : 'zorza', zorza:0.32, pixi:0.64 })) };

test('reject coarse, non-isolated or unobserved clocks and unresolved batches', () => {
  assert.equal(verifyClock(clock),0.005);
  for (const bad of [undefined,{...clock,isolated:false},{...clock,increments:0},
    ...[0,NaN,Infinity,0.1].map(minimumStepMs => ({...clock,minimumStepMs}))]) {
    assert.throws(() => verifyClock(bad));
  }
  const row = vectorPlan('webgl2','edit','cpu')[0];
  assert.deepEqual(readWindow({cpu},row,clock,32),{zorza:10,pixi:20,metric:'submissionUs'});
  assert.throws(() => readWindow({cpu},row,{...clock,minimumStepMs:0.04},32));
  assert.throws(() => readWindow({cpu:{...cpu,raw:cpu.raw.slice(1)}},row,clock,32));
  assert.throws(() => readWindow({cpu},row,clock,8));
  assert.throws(() => readWindow({cpu},{...row,first:'pixi'},clock,32));
});

test('one engine per GPU window, CPU and GPU samples cannot be exchanged', () => {
  const plan = vectorPlan('webgl2','reuse','gpu');
  assert.equal(plan.length,45);
  assert.deepEqual(plan.slice(0,5).map(r => r.role),['A','P','B','D','C']);
  const gpu = { warmup:16, samples:48, paints:1, name:'zorza', metric:'elapsedMs', ms:Array(48).fill(0.11) };
  assert.deepEqual(readWindow({gpu},plan[0],clock,1),{ms:0.11,metric:'elapsedMs'});
  assert.throws(() => readWindow({gpu},plan[1],clock,1));
  assert.throws(() => readWindow({gpu,cpu},plan[0],clock,1));
  assert.throws(() => readWindow({gpu},{...plan[0],backend:'webgpu'},clock,1));
});

test('A/A controls require independent ordered shots of identical work', () => {
  for (const mode of ['cpu','gpu'] as const) {
    const plan = vectorPlan('webgl2','edit',mode);
    const rows = plan.map((entry,i) => ({...entry,identity:'fixture',sha256:i.toString(16).padStart(64,'0'),
      ...mode === 'cpu' ? {metric:'submissionUs',zorza:10,pixi:20} : {metric:'elapsedMs',ms:entry.role==='P'?20:10}}));
    assert.equal(summarize(rows).verdict.decision.verdict,'win');
    assert.throws(() => summarize(rows.slice(1)));
    for (const change of [{workload:'reuse' as const},{identity:'other'},{sha256:rows[1].sha256},{metric:'passBusyMs'}]) {
      assert.throws(() => summarize([{...rows[0],...change},...rows.slice(1)]));
    }
  }
});
