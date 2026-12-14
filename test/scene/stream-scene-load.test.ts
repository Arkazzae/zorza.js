// The package's main entry and the edit ledger (src/scene/edit-ledger.ts): scene edits are opt-in (RFC 22;
// tools/check-architecture.ts LAZY), so importing the entry, createSceneStreamTarget among the rest, evaluates no part
// of the ledger. The engine loads it when a scene is created editable, and the stream target then works on that scene
// synchronously, with no load of its own. A module load hook registered before the entry is imported records every
// module the process evaluates; nothing else is imported before it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

const loaded: string[] = [];
registerHooks({
  load(url, context, nextLoad) {
    loaded.push(url);
    return nextLoad(url, context);
  },
});
const ledgerLoaded = (): boolean => loaded.some((url) => url.endsWith('/src/scene/edit-ledger.ts'));

test('the main entry evaluates no part of scene edits; an editable scene brings the ledger, and the stream target loads nothing', async () => {
  const zorza = await import('../../src/index.ts');
  assert.ok(loaded.some((url) => url.endsWith('/src/scene/stream-edits.ts')), 'the hook sees the stream target\'s modules');
  assert.equal(ledgerLoaded(), false, `importing the main entry evaluated the edit ledger:\n${loaded.filter((url) => url.includes('/src/scene/')).join('\n')}`);

  const { installFakeWebGpu } = await import('../render/fakes.ts');
  const fake = installFakeWebGpu();
  const engine = await zorza.createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
  try {
    const content = { materials: [{ name: 'ground' }], meshes: [], statics: [] };
    const plain = await engine.createScene(content);
    assert.throws(() => zorza.createSceneStreamTarget(plain), /created without SceneOptions\.editable/);
    assert.equal(ledgerLoaded(), false, 'a scene that is not editable loads no ledger');

    const scene = await engine.createScene(content, { editable: true });
    assert.equal(ledgerLoaded(), true, 'an editable scene loads the ledger');
    const before = loaded.length;
    const target = zorza.createSceneStreamTarget(scene);
    assert.equal(typeof (target as unknown as { then?: unknown }).then, 'undefined', 'the target is returned, not a promise of one');
    assert.equal(target.placement(0), null);
    assert.equal(loaded.length, before, 'the stream target loads no module of its own');
    assert.deepEqual(fake.misuse, []);
  } finally {
    engine.destroy();
    fake.restore();
  }
});
