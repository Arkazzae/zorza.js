// What a recording of the frame debugger or a diagnostic view does when the game ends the frame some other way: a level
// change inside the loop's update, a bad request, a closed view, a detach, and the wrappers that must be gone after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attach, createDiagnostics, createFrameDebugger, createTrace, inspectShaders } from '../../src/devtools/index.ts';
import type { Scene, SceneContent } from '../../src/engine.ts';
import { image, material, mesh } from '../render/teardown-scene.ts';
import { BACKENDS, outcome, rig, type Rig } from './rig.ts';

const content: SceneContent = { meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [{ mesh: 0 }] };

/** What a game's update does that ends the loop's frame without its `after` callback, or starts another loop in it. */
const CHANGES: Record<string, (r: Rig, scene: Scene, next: Scene) => void> = {
  'destroys the scene': (_r, scene) => scene.destroy(),
  'starts the next scene': (r, _scene, next) => r.engine.start(next, r.camera),
  'destroys the scene and starts the next': (r, scene, next) => { scene.destroy(); r.engine.start(next, r.camera); },
  'stops the loop': (r) => r.engine.stop(),
};

for (const backend of BACKENDS) {
  for (const [what, change] of Object.entries(CHANGES)) {
    test(`${backend}: a recording settles when the update ${what}, and the next request is served`, () => rig(backend, async (r) => {
      const debug = createFrameDebugger(r.engine), scene = await r.engine.createScene(content), next = await r.engine.createScene(content);
      let changed = false;
      const update = (): void => {
        if (changed) return;
        changed = true;
        change(r, scene, next);
      };
      const asked = debug.next(), first = outcome(asked);
      r.engine.start(scene, r.camera, update);
      await r.step();
      const state = await first();
      // A destroyed scene draws nothing; every other change lets the frame be drawn.
      if (what.startsWith('destroys')) assert.match(state, /no frame was drawn, because the scene was destroyed/);
      else assert.equal(state, 'resolved');
      const again = debug.next(), second = outcome(again);
      r.engine.start(next, r.camera);
      await r.step();
      assert.equal(await second(), 'resolved');
      // The recording is over: the passes of later frames go nowhere and the debugger can leave.
      const frame = (): number => debug.capture(() => r.engine.frame(next, r.camera, r.now())).recording.passes.length;
      const passes = frame();
      await r.step();
      assert.equal(frame(), passes);
      r.engine.stop();
      debug.detach();
      createFrameDebugger(r.engine).detach();
    }));
  }

  test(`${backend}: the tool's own errors reject the request and never reach the game's frame`, () => rig(backend, async (r) => {
    const debug = createFrameDebugger(r.engine), scene = await r.engine.createScene(content);
    const bad = outcome(debug.next({ view: -1 })), capped = outcome(debug.next({ attachments: { maxBytes: 0 } }));
    const frame = r.engine.stats.frame;
    assert.match(await bad(), /view must be/);
    assert.match(await capped(), /maxBytes/);
    r.engine.frame(scene, r.camera, r.now());
    assert.ok(r.engine.stats.frame > frame);
    const gone = outcome(debug.next());
    r.engine.frame(scene, r.camera, r.now(), () => scene.destroy());
    assert.match(await gone(), /no frame was drawn, because the scene was destroyed/);
    debug.detach();
  }));

  test(`${backend}: an error of the frame itself rejects the request and still reaches the caller`, () => rig(backend, async (r) => {
    const debug = createFrameDebugger(r.engine), scene = await r.engine.createScene(content);
    const asked = outcome(debug.next());
    assert.throws(() => r.engine.frame(scene, r.camera, r.now(), () => { throw new Error('mine'); }), /^Error: mine$/);
    assert.equal(await asked(), 'mine');
    debug.detach();
  }));

  test(`${backend}: detach inside the loop's update abandons the recording and does not throw into the frame`, () => rig(backend, async (r) => {
    const methods = () => [r.engine.frame, r.engine.frameViews, r.engine.start, r.engine.destroy];
    const before = methods();
    const debug = createFrameDebugger(r.engine), scene = await r.engine.createScene(content);
    const asked = outcome(debug.next()), queued = outcome(debug.next());
    const frame = r.engine.stats.frame;
    r.engine.start(scene, r.camera, () => debug.detach());
    await r.step();
    assert.ok(r.engine.stats.frame > frame);
    assert.match(await asked(), /detached/);
    assert.match(await queued(), /detached/);
    r.engine.stop();
    assert.deepEqual(methods(), before);
  }));

  test(`${backend}: a closed view records nothing and rejects what it was asked`, () => rig(backend, async (r) => {
    const diagnostics = createDiagnostics(r.engine), scene = await r.engine.createScene(content);
    const view = await diagnostics.open('overdraw');
    r.engine.frame(scene, r.camera, r.now());
    const linked = r.gl ? (r.gl as unknown as { linkProgram: unknown }).linkProgram : null;
    let links = 0;
    if (r.gl) (r.gl as unknown as Record<string, unknown>).linkProgram = (...a: unknown[]) => { links++; (linked as (...x: unknown[]) => void)(...a); };
    const asked = outcome(view.next());
    view.close();
    assert.match(await asked(), /the view was closed/);
    const created = r.fake ? r.fake.created.texture : 0;
    r.engine.frame(scene, r.camera, r.now());
    assert.equal(links, 0);
    assert.equal(r.fake ? r.fake.created.texture : 0, created, 'no diagnostic target was made');
    diagnostics.detach();
  }));

  test(`${backend}: tools detached in any order, and during a read, leave the engine's methods as they were`, () => rig(backend, async (r) => {
    const methods = () => [r.engine.frame, r.engine.frameViews, r.engine.start, r.engine.cut, r.engine.destroy];
    const before = methods();
    const scene = await r.engine.createScene(content);
    for (let repeat = 0; repeat < 3; repeat++) {
      const trace = attach(r.engine, createTrace());
      const debug = createFrameDebugger(r.engine, { attachments: true });
      trace.detach();
      debug.detach();
    }
    assert.deepEqual(methods(), before);
    const debug = createFrameDebugger(r.engine, { attachments: true });
    const taken = debug.capture(() => r.engine.frame(scene, r.camera, r.now()), { attachments: {} });
    debug.detach();
    await taken.attachments.catch(() => {});
    assert.deepEqual(methods(), before);
  }));
}

// The fake WebGL 2 context draws no velocity target, so the motion view is WebGPU's to show.
test('webgpu: the history reason is \'cut\' only for the frame after the cut', () => rig('webgpu', async (r) => {
  const diagnostics = createDiagnostics(r.engine);
  r.engine.post.taa = true;
  // A scene built with the resolve on.
  const scene = await r.engine.createScene(content);
  const view = await diagnostics.open('motion');
  const reason = async (draw: () => void): Promise<string> => (await view.capture(draw))[0].history!.reason;
  const draw = (): void => r.engine.frame(scene, r.camera, r.now());
  draw();
  r.engine.cut();
  assert.equal(await reason(draw), 'cut');
  draw();
  assert.equal(await reason(draw), 'none');
  r.engine.cut();
  for (let i = 0; i < 20; i++) draw();
  r.engine.post.taa = false;
  draw();
  r.engine.post.taa = true;
  assert.equal(await reason(draw), 'reset');
  diagnostics.detach();
}));

test('webgl2: a level change in the update does not make the next load\'s programs late compiles', () => rig('webgl2', async (r) => {
  const inspector = inspectShaders();
  try {
    inspector.attach(r.engine);
    const scene = await r.engine.createScene(content);
    r.engine.start(scene, r.camera, () => scene.destroy());
    await r.step();
    const textured: SceneContent = {
      ...content, textures: [{ name: 'paint', usage: 'color', colorSpace: 'srgb', image: image() }], materials: [material('red', { colorTexture: 0 })],
    };
    const before = inspector.report().events.length;
    await r.engine.createScene(textured);
    const report = inspector.report();
    assert.ok(report.events.length > before, 'the second level linked programs of its own');
    assert.deepEqual(report.late.map(v => v.event.key), []);
  } finally {
    inspector.stop();
  }
}));
