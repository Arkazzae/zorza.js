import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REQUIREMENTS_URL, checkSupport, isWebGPUAvailable, requestAdapterFrom, supportError, supportMessage } from '../../src/gpu/support.ts';
import { createEngine } from '../../src/engine.ts';

type Gpu = Parameters<typeof requestAdapterFrom>[0];
type Canvas = Parameters<typeof createEngine>[0];

/** A navigator.gpu whose requestAdapter answers with `adapter`, or rejects with `error`. */
const fakeGpu = (adapter: object | null, error?: Error): Gpu => ({
  requestAdapter: async (options?: { powerPreference?: string }) => {
    assert.equal(options?.powerPreference, 'high-performance');
    if (error) throw error;
    return adapter;
  },
} as unknown as Gpu);

test('support: each reason, in order', async () => {
  const hardware = { info: { vendor: 'nvidia', isFallbackAdapter: false } };
  const software = { info: { vendor: 'google', isFallbackAdapter: true } };
  const cases: [Gpu, boolean | undefined, string][] = [
    [undefined, false, 'insecure-context'],             // browsers hide navigator.gpu outside secure contexts
    [undefined, true, 'no-webgpu'],
    [undefined, undefined, 'no-webgpu'],                // no isSecureContext at all (Node)
    [fakeGpu(null), true, 'no-adapter'],
    [fakeGpu(null, new Error('blocked')), true, 'no-adapter'],
    [fakeGpu(software), true, 'fallback-adapter'],
    [fakeGpu(hardware), true, 'ok'],
    [fakeGpu(hardware), false, 'ok'],                   // navigator.gpu present: it works whatever the flag says
    [fakeGpu({}), true, 'ok'],                          // no adapter.info (older browsers)
  ];
  for (const [gpu, secure, status] of cases) {
    const r = await requestAdapterFrom(gpu, secure, 'high-performance');
    assert.equal(r.status, status, `${status}`);
    assert.equal(r.adapter !== null, status === 'ok' || status === 'fallback-adapter');
  }
  const rejected = await requestAdapterFrom(fakeGpu(null, new Error('blocked')), true, 'high-performance');
  assert.equal(rejected.detail, 'blocked');
});

test('support: messages say what is missing and what to do', () => {
  assert.equal(supportMessage('ok'), '');
  assert.match(supportMessage('insecure-context'), /https:\/\/.*localhost/);
  assert.match(supportMessage('no-webgpu'), /navigator\.gpu/);
  assert.match(supportMessage('no-adapter'), /hardware acceleration/);
  assert.match(supportMessage('fallback-adapter'), /software/);
  const e = supportError({ status: 'no-adapter', adapter: null, detail: 'blocked' });
  assert.equal(e.name, 'EngineError');
  assert.ok(e.message.startsWith('createEngine: The browser offers WebGPU but no GPU adapter'));
  assert.ok(e.message.includes('(blocked)') && e.message.endsWith(REQUIREMENTS_URL));
});

test('support: under Node there is no WebGPU; checkSupport says so and createEngine throws an EngineError naming it', async () => {
  const s = await checkSupport();
  assert.deepEqual(s, { supported: false, status: 'no-webgpu', message: supportMessage('no-webgpu') });
  assert.equal(await isWebGPUAvailable(), false);
  // Forced WebGPU: its reason alone.
  const none = { getContext: () => null } as unknown as Canvas;
  await assert.rejects(createEngine(none, { backend: 'webgpu' }), (e: Error) => {
    assert.equal(e.name, 'EngineError');
    assert.match(e.message, /^createEngine: This browser does not offer WebGPU \(navigator\.gpu is missing\)/);
    assert.ok(e.message.includes('docs/start/requirements.md'));
    return true;
  });
  // 'auto', the default (EngineOptions.backend), falls through to WebGL 2, which this canvas does not give either:
  // both reasons, with the option given and without it.
  for (const options of [undefined, { backend: 'auto' as const }]) await assert.rejects(createEngine(none, options), (e: Error) => {
    assert.equal(e.name, 'EngineError');
    assert.match(e.message, /^createEngine: neither backend could start\. WebGPU \(adapter\): This browser does not offer WebGPU/);
    assert.match(e.message, /WebGL 2: The browser gave no WebGL 2 context/);
    assert.ok(e.message.includes('docs/start/requirements.md'));
    return true;
  });
  // An insecure context is reported as such.
  Object.defineProperty(globalThis, 'isSecureContext', { value: false, configurable: true });
  try {
    assert.equal((await checkSupport()).status, 'insecure-context');
    await assert.rejects(createEngine(none), /not a secure context/);
  } finally {
    delete (globalThis as { isSecureContext?: boolean }).isSecureContext;
  }
});
