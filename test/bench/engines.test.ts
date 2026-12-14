// The forced `zorza-webgl2` row (plan-0.6.0 milestone 11; tools/bench/engines.ts): it runs the Zorza bundle with
// backend=webgl2, its Linux launches take GL-backed ANGLE, the performance gate leaves it out of the WebGPU
// comparison, and the viewer's demo scenes run on Zorza's rows alone.

import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { batchRows } from '../../tools/bench/cross-engine.ts';
import { buildScene } from '../../bench/shared/scenes.ts';
import { specQuery } from '../../tools/bench.ts';
import { chromeFlagsFor, isGlEngine, isZorzaBackendRow, isZorzaOnlyScene, softwareGlRenderer, WEBGL_RENDERER_PROBE, zorzaBackendParams } from '../../tools/bench/engines.ts';

test('zorza-webgl2 is the Zorza bundle with backend=webgl2; zorza and the others are unchanged', () => {
  assert.equal(specQuery('zorza-webgl2', 'static10k'), 'engine=zorza&backend=webgl2&scene=static10k');
  assert.equal(specQuery('zorza-webgl2:tier=low', 'viewer-materials'), 'engine=zorza&backend=webgl2&scene=viewer-materials&tier=low');
  assert.equal(specQuery('zorza', 'static10k:merge=0'), 'engine=zorza&scene=static10k&merge=0');
  assert.equal(specQuery('three-webgl', 'static10k'), 'engine=three-webgl&scene=static10k');
  assert.ok(isZorzaBackendRow('zorza-webgl2') && isZorzaBackendRow('zorza-webgl2:tier=low'));
  assert.ok(!isZorzaBackendRow('zorza') && !isZorzaBackendRow('constructor'));
  assert.equal(zorzaBackendParams('zorza'), '');
  assert.equal(zorzaBackendParams('zorza-webgl2:x=1'), 'backend=webgl2');
});

test('on Linux a WebGL row launches with GL-backed ANGLE; WebGPU rows and other platforms keep the flags', () => {
  const flags = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist'];
  for (const engine of ['zorza-webgl2', 'three-webgl', 'babylon-webgl', 'playcanvas-webgl']) {
    assert.ok(isGlEngine(engine), engine);
    assert.deepEqual(chromeFlagsFor(engine, flags, 'linux'), ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=gl', '--ignore-gpu-blocklist']);
    assert.deepEqual(chromeFlagsFor(engine, flags, 'darwin'), flags);
  }
  for (const engine of ['zorza', 'three-webgpu', 'babylon-webgpu', undefined]) assert.deepEqual(chromeFlagsFor(engine, flags, 'linux'), flags);
});

test('a WebGL row on a software rasteriser is named; a hardware one or a WebGPU row is not', () => {
  for (const r of ['llvmpipe (LLVM 19.1.1, 256 bits)', 'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)', 'softpipe']) {
    assert.equal(softwareGlRenderer({ glRenderer: r }), r);
  }
  for (const info of [{ glRenderer: 'ANGLE (AMD, AMD Radeon AI PRO R9700 (radeonsi, gfx1201, LLVM 19.1.1, DRM 3.57), OpenGL 4.6)' },
    { glRenderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M5, Unspecified Version)' }, { backend: 'webgpu' }, null]) {
    assert.equal(softwareGlRenderer(info), null);
  }
});

test('viewer-materials is a Zorza-only scene: an empty record that names the viewer scene', async () => {
  assert.ok(isZorzaOnlyScene('viewer-materials') && isZorzaOnlyScene('viewer-materials:tier=low'));
  assert.ok(!isZorzaOnlyScene('materials') && !isZorzaOnlyScene('static10k'));
  const s = await buildScene('viewer-materials', new URLSearchParams());
  assert.equal(s.viewer, 'materials');
  assert.equal(s.meshes.length + s.statics.count + s.lights.length, 0);
});

test('h3 keeps Vulkan ANGLE for every WebGL row and query alias', () => {
  const flags = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist'];
  for (const row of batchRows('webgl2', 0, ['dev:backend=webgl2', 'three-webgl:tier=high'])) {
    assert.deepEqual(chromeFlagsFor(row, flags, 'linux', true), flags, row);
  }
  assert.deepEqual(chromeFlagsFor('dev:backend=webgl2', flags, 'linux'), flags);
});

test('the renderer probe checks the benchmark canvas and needs the unmasked label', () => {
  const renderer = 'ANGLE (AMD, Vulkan R9700 RADV)';
  const probe = (debug: boolean) => runInNewContext(WEBGL_RENDERER_PROBE, {
    document: { getElementById: (id: string) => id === 'c' ? {
      getContext: (type: string) => type === 'webgl2' ? {
        getExtension: (name: string) => name === 'WEBGL_debug_renderer_info' && debug ? { UNMASKED_RENDERER_WEBGL: 1 } : null,
        getParameter: (key: number) => key === 1 ? renderer : 'WebKit WebGL',
      } : null,
    } : null },
  });
  assert.equal(probe(true), renderer);
  assert.equal(probe(false), null);
});
