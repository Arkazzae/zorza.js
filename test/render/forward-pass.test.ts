import { test } from 'node:test';
import assert from 'node:assert/strict';
import { executeForwardPass, initForwardPass, prepareBundleBatches, type ChunkVisibility } from '../../src/render/forward-pass.ts';
import type { StaticWorld } from '../../src/render/static-world.ts';
import type { DynamicSet } from '../../src/render/dynamic-draws.ts';
import type { DrawResources } from '../../src/render/draw-list.ts';
import type { RenderTargets } from '../../src/render/targets.ts';

/** A pass encoder that records the bundles each executeBundles call ran. */
function recorder(): { pass: GPURenderPassEncoder; calls: string[][] } {
  const calls: string[][] = [];
  const pass = {
    setViewport() {}, setScissorRect() {}, end() {},
    executeBundles(list: { id: string }[]) { calls.push(list.map(b => b.id)); },
  } as unknown as GPURenderPassEncoder;
  return { pass, calls };
}

test('forward pass: visible chunk bundles run in order, one executeBundles call per set bit of their count', () => {
  const chunks = 40;
  const bundle = (c: number, kind: string) => ({ id: `${kind}${c}` }) as unknown as GPURenderBundle;
  const world = {
    chunkCount: chunks,
    // Every third chunk has no opaque bundle; chunks 5 and 9 have blended draws.
    opaqueBundles: Array.from({ length: chunks }, (_, c) => (c % 3 === 2 ? null : [bundle(c, 'o')])),
    blendBundles: Array.from({ length: chunks }, (_, c) => (c === 5 || c === 9 ? [bundle(c, 'b')] : null)),
  } as unknown as StaticWorld;
  const fp = initForwardPass(undefined);
  prepareBundleBatches(fp, chunks, world.opaqueBundles[0]![0]);
  const dyn = { list: { count: 0, data: new Uint32Array(0) }, glassStart: 0, opaqueEnd: 0 } as unknown as DynamicSet;
  const targets = { renderWidth: 8, renderHeight: 8 } as unknown as RenderTargets;
  for (const visibleList of [[], [7], Array.from({ length: chunks }, (_, c) => c), [33, 1, 0, 2, 5, 9, 12, 13, 14, 20, 21, 22, 23, 24]]) {
    const vis: ChunkVisibility = { visible: Int32Array.from(visibleList), visibleCount: visibleList.length, blend: Int32Array.from([9, 5]), blendCount: 2 };
    const { pass, calls } = recorder();
    const encoder = { beginRenderPass: () => pass } as unknown as GPUCommandEncoder;
    executeForwardPass(fp, encoder, world, vis, dyn, {} as DrawResources, targets);
    const opaque = visibleList.filter(c => world.opaqueBundles[c] !== null).map(c => `o${c}`);
    const popcount = (n: number): number => n.toString(2).split('').filter(b => b === '1').length;
    const opaqueCalls = popcount(opaque.length);
    assert.equal(calls.length, opaqueCalls + 1);
    assert.deepEqual(calls.slice(0, opaqueCalls).flat(), opaque);
    assert.deepEqual(calls[opaqueCalls], ['b9', 'b5']);
    for (const c of calls) assert.ok((c.length & (c.length - 1)) === 0, 'each call runs a power-of-two batch');
  }
});
