// When an edit publishes, on the engine (src/scene/edits.ts): inside a frame's publish point while frames come, of
// whichever scene is drawn, and by itself, without the 50 ms wait, while none does.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine } from '../../src/engine.ts';
import { PUBLISH_WITHOUT_FRAME_MS } from '../../src/scene/edits.ts';
import { installFakeWebGpu } from './fakes.ts';

const quad = buildMesh({ name: 'quad', positions: [0, 0, 0, 1, 0, 0, 1, 0, 1], indices: [0, 1, 2] });
const content = { meshes: [quad], materials: [{ name: 'plain' }], statics: [{ mesh: 0 }] };

for (const drawn of ['the edited scene', 'another scene']) {
  test(`frames of ${drawn} every 16 ms: each edit publishes inside a frame's publish point`, async (t) => {
    let now = 1000;
    t.mock.method(performance, 'now', () => now);
    const fake = installFakeWebGpu();
    const engine = await createEngine(fake.canvas, { tier: 'high' });
    t.after(() => { engine.destroy(); fake.restore(); });
    const edited = await engine.createScene(content, { editable: true });
    const shown = drawn === 'the edited scene' ? edited : await engine.createScene(content, { editable: true });
    const camera = engine.createCamera();
    const frame = () => { engine.frame(shown, camera, now += 16); };
    frame();
    for (let i = 0; i < 4; i++) {
      const edit = edited.edit();
      edit.addStatics([{ mesh: 0, position: [i, 0, 0] }]);
      let done = false;
      void edit.commit().then(() => { done = true; });
      for (let k = 0; k < 100 && !done; k++) {
        await turn();
        assert.notEqual(edit.state, 'published', `edit ${i} published between two frames`);
        frame();
        if (edit.state === 'published') break;
      }
      assert.equal(edit.state, 'published', `edit ${i}`);
    }
  });
}

test('behind a loading screen 13 edits publish one after another without a timer of 50 ms', async (t) => {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  t.after(() => { engine.destroy(); fake.restore(); });
  const scene = await engine.createScene(content, { editable: true });
  const set = globalThis.setTimeout, waits: number[] = [];
  t.mock.method(globalThis, 'setTimeout', (run: () => void, ms?: number) => {
    if (ms === PUBLISH_WITHOUT_FRAME_MS) waits.push(ms);
    return set(run, ms);
  });
  for (let i = 0; i < 13; i++) {
    const edit = scene.edit();
    edit.addStatics([{ mesh: 0, position: [i, 0, 0] }]);
    assert.equal((await edit.commit()).revision, i + 1);
  }
  assert.deepEqual(waits, []);
});
