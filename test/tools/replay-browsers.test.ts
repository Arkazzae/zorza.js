import { test } from 'node:test';
import assert from 'node:assert/strict';
import { firstDifference, formatRecord } from '../../tools/replay-browsers.ts';

test('the record keeps one scene per line and reads back as written', () => {
  const record = { every: 10, scenes: { a: '00000001 00000002', 'b-2d': 'ffffffff' } };
  const text = formatRecord(record);
  const parsed = JSON.parse(text) as typeof record;
  assert.equal(parsed.every, 10);
  assert.deepEqual(parsed.scenes, record.scenes);
  assert.equal(text.split('\n').filter(line => line.includes('"a"') || line.includes('"b-2d"')).length, 2);
});

test('firstDifference names the first digest that differs, a missing one included', () => {
  assert.equal(firstDifference(['a', 'b'], ['a', 'b']), -1);
  assert.equal(firstDifference(['a', 'b'], ['a', 'c']), 1);
  assert.equal(firstDifference(['a', 'b'], ['a']), 1);
  assert.equal(firstDifference([], ['x']), 0);
});
