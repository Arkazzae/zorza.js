import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODELS } from '../../bench/quality/models.ts';
import { comparePictures } from '../../bench/quality/qualify-080.ts';

const release = '14809a5fd86088447235cdb59d1fa03f807007c0';
const head = 'a'.repeat(40);
function summary(commit: string) {
  const row = () => ({
    complete: true, pictures: 51, expected: 51,
    models: Object.fromEntries(MODELS.map(({ name }, i) => [name, { pack: true, verdict: 'agree', hash: i.toString(16).padStart(64, '0') }])),
  });
  return { commit, dirty: null, chrome: 'Chrome 1', cpu: 'cpu',
    result: { stages: [{ name: 'quality', selected: true, status: 'complete' }] },
    quality: { webgpu: row(), webgl2: row() } };
}

test('the 0.8.0 picture check compares RGB by name on both backends and lists reference changes separately', () => {
  const control = summary(release), candidate = summary(head);
  const gl = candidate.quality.webgl2;
  gl.models = Object.fromEntries(Object.entries(gl.models).reverse());
  const name = MODELS[0].name;
  gl.models[name].verdict = 'different';
  const same = comparePictures(control, candidate, head);
  assert.equal(same.identicalPictures, true);
  assert.equal(same.backends[1].verdictChanges[0].name, name);
  gl.models[name].hash = 'b'.repeat(64);
  const result = comparePictures(control, candidate, head);
  assert.equal(result.identicalPictures, false);
  assert.deepEqual(result.backends.map(row => row.matched), [51, 50]);
  assert.equal(result.backends[1].changed[0].name, name);
});

test('rejects stale controls, stale candidates, mismatched hosts and incomplete reference evidence', () => {
  const control = summary(release), candidate = summary(head);
  assert.throws(() => comparePictures(candidate, candidate, head), /revision/);
  assert.throws(() => comparePictures(control, candidate, 'b'.repeat(40)), /revision/);
  assert.throws(() => comparePictures(control, { ...candidate, chrome: 'Chrome 2' }, head), /Chrome/);
  candidate.result.stages[0].selected = false;
  assert.throws(() => comparePictures(control, candidate, head), /quality/);
  candidate.result.stages[0].selected = true;
  const models = control.quality.webgpu.models;
  models.extra = models[MODELS[0].name];
  delete models[MODELS[0].name];
  assert.throws(() => comparePictures(control, candidate, head), /picture/);
});
