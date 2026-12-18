import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureRecord } from '../../tools/bench/confluence-record.ts';

const frame = (i: number) => ({ label: `motion ${i}`, portal: { historyFrames: i }, canvas: { historyFrames: i }, cpu: { total: 1 }, targetBytes: 9, uploads: 0 });

test('a capture record keeps the page figures and says that GPU pass times are not exposed', () => {
  const r = captureRecord({ ok: true, url: 'http://x/?sequence=full', readyMs: 900, chrome: { version: 'Chrome/158', flags: ['--a'] },
    adapter: { vendor: 'amd' }, gpuErrors: { count: 0 }, stats: { passed: 4, failed: 0, frames: [frame(0), frame(1)], sequence: [{ png: 'data:' }] } }, '2026-12-17T01:00:00.000Z');
  assert.deepEqual(r.perFrame, { fields: ['cpu', 'targetBytes', 'uploads', 'portal', 'canvas'], gpuPassTimes: 'not exposed by the page' });
  assert.equal(r.frames.length, 2);
  assert.equal(r.writtenAt, '2026-12-17T01:00:00.000Z');
  assert.deepEqual(r.checks, { passed: 4, failed: 0 });
});

test('GPU pass times are listed when every frame carries them', () => {
  const r = captureRecord({ ok: true, stats: { frames: [{ ...frame(0), gpuMs: { main: 1 } }] } }, '');
  assert.deepEqual(r.perFrame.gpuPassTimes, ['gpuMs']);
  assert.deepEqual(captureRecord({ ok: false }, '').perFrame, { fields: [], gpuPassTimes: 'not exposed by the page' });
});
