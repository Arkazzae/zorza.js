// bench/quality/suite.ts --zorza-backend: the backend Zorza is forced to in the quality suite, and the page it opens.
import assert from 'node:assert/strict';
import test from 'node:test';
import { QUALITY_ENGINES, ZORZA_BACKENDS, qualityPageUrl, zorzaBackend } from '../../bench/quality/suite.ts';

test('zorzaBackend: WebGPU unless the run names webgl2; anything else is refused', () => {
  assert.equal(zorzaBackend(), 'webgpu');
  assert.equal(zorzaBackend('webgpu'), 'webgpu');
  assert.equal(zorzaBackend('webgl2'), 'webgl2');
  assert.deepEqual(ZORZA_BACKENDS, ['webgpu', 'webgl2']);
  for (const bad of ['auto', 'webgl', 'WebGL2', '', 'webgpu,webgl2']) {
    assert.throws(() => zorzaBackend(bad), /--zorza-backend expects webgpu or webgl2/, bad);
  }
});

test('qualityPageUrl: Zorza\'s page names its backend, the references\' pages do not', () => {
  const zorza = new URL(qualityPageUrl(8123, QUALITY_ENGINES[0], 1280, 960, 'webgl2'));
  assert.equal(zorza.searchParams.get('engine'), 'zorza');
  assert.equal(zorza.searchParams.get('backend'), 'webgl2');
  assert.equal(zorza.searchParams.get('w'), '1280');
  assert.equal(zorza.searchParams.get('h'), '960');
  assert.equal(new URL(qualityPageUrl(8123, 'zorza', 640, 480, 'webgpu')).searchParams.get('backend'), 'webgpu');
  for (const reference of QUALITY_ENGINES.slice(1)) {
    assert.equal(new URL(qualityPageUrl(8123, reference, 1280, 960, 'webgl2')).searchParams.has('backend'), false, reference);
  }
});
