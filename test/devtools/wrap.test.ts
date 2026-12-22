// The method wrapping the devtools share: wrappers leave in any order and the property ends as it was. With it, the
// shader inspector and the frame debugger on one engine, started and stopped in either order.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFrameDebugger, inspectShaders } from '../../src/devtools/index.ts';
import { wrapMethod } from '../../src/devtools/wrap.ts';
import { viewports } from '../../src/core/viewport.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { material, mesh } from '../render/teardown-scene.ts';

class Thing {
  readonly log: string[] = [];
  say(word: string): void { this.log.push(word); }
}

const tag = (object: Thing, mark: string) => (target: object) => wrapMethod(target, 'say', next => function (this: unknown, word: unknown) {
  object.log.push(mark);
  return next.call(this, word);
});

test('wrappers leave in any order, and the last puts the property back', () => {
  for (const order of [[0, 1, 2], [2, 1, 0], [1, 0, 2], [1, 2, 0], [0, 2, 1]]) {
    const thing = new Thing();
    const undo = ['a', 'b', 'c'].map(mark => tag(thing, mark)(thing));
    thing.say('x');
    assert.deepEqual(thing.log.splice(0), ['c', 'b', 'a', 'x']);
    const left = new Set(['a', 'b', 'c']);
    for (const i of order) {
      undo[i]();
      undo[i]();
      left.delete('abc'[i]);
      thing.say('x');
      assert.deepEqual(thing.log.splice(0), [...[...left].reverse(), 'x'], `${order}`);
    }
    assert.ok(!Object.hasOwn(thing, 'say'));
  }
});

test('a wrapper on the prototype put there later still runs, and a foreign wrapper is left in place', () => {
  const thing = new Thing(), original = Thing.prototype.say;
  const own = tag(thing, 'own')(thing);
  const shared = tag(thing, 'shared')(Thing.prototype);
  thing.say('x');
  assert.deepEqual(thing.log.splice(0), ['own', 'shared', 'x']);
  shared();
  assert.equal(Thing.prototype.say, original);
  const chain = thing.say;
  const foreign = (word: string): void => { thing.log.push('foreign'); chain.call(thing, word); };
  thing.say = foreign;
  own();
  assert.equal(thing.say, foreign);
  thing.say('x');
  assert.deepEqual(thing.log.splice(0), ['foreign', 'x']);
});

for (const backend of ['webgpu', 'webgl2'] as const) {
  test(`${backend}: the shader inspector and a frame capture leave the originals in place, started and stopped in either order`, async () => {
    const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
    const gl = fake ? null : createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl;
    const canvas = fake ? fake.canvas : new FakeCanvas(gl!, 64, 48).canvas;
    // The prototypes the inspector wraps, which node does not have.
    class PassEncoder { setPipeline(): void {} }
    class Context { useProgram(): void {} }
    const globals = globalThis as unknown as Record<string, unknown>;
    const names = ['GPURenderPassEncoder', 'GPURenderBundleEncoder', 'WebGL2RenderingContext'];
    const previous = names.map(name => globals[name]);
    Object.assign(globals, { GPURenderPassEncoder: PassEncoder, GPURenderBundleEncoder: PassEncoder, WebGL2RenderingContext: Context });
    try {
      const engine = await createEngine(canvas, { backend, fixedDt: 1 / 60, onError: m => assert.fail(m) });
      const scene = await engine.createScene({ meshes: [mesh('a', 'static', 0)], textures: [], materials: [material('flat', {})], statics: [] });
      const camera = engine.createCamera();
      lookAt(camera, 0, 0, 20, 0, 0, 0);
      scene.add('a');
      const record = viewports.get(engine)!.device as unknown as { device?: object; context?: object; gl?: object };
      const targets = [engine, record.device, record.context, record.gl, PassEncoder.prototype, Context.prototype].filter(t => t !== undefined) as object[];
      const own = () => targets.map(t => Object.fromEntries(Object.getOwnPropertyNames(t).map(n => [n, Object.getOwnPropertyDescriptor(t, n)!.value])));
      const before = own();
      let now = 0;
      for (const inspectorFirst of [true, false]) {
        for (const stopInspectorFirst of [true, false]) {
          const startInspector = () => { const i = inspectShaders(); i.attach(engine); return i; };
          let inspector = inspectorFirst ? startInspector() : null;
          const frames = createFrameDebugger(engine);
          inspector ??= startInspector();
          const { recording, attachments } = frames.capture(() => engine.frame(scene, camera, (now += 16)));
          await attachments;
          assert.ok(recording.passes.length > 0);
          const stop = [() => inspector.stop(), () => frames.detach()];
          if (!stopInspectorFirst) stop.reverse();
          stop[0]();
          engine.frame(scene, camera, (now += 16));
          stop[1]();
          own().forEach((after, i) => {
            const message = `inspector first ${inspectorFirst}, stopped first ${stopInspectorFirst}, target ${i}`;
            for (const name of Object.keys(before[i])) assert.equal(after[name], before[i][name], `${message}: ${name}`);
            // The fake context makes its constants as they are asked for; no wrapper of ours may be among what is new.
            for (const [name, value] of Object.entries(after)) {
              if (!(name in before[i])) assert.ok(typeof value !== 'function' || value.name !== 'installed', `${message}: ${name} was left wrapped`);
            }
          });
        }
      }
      engine.destroy();
      assert.deepEqual(fake?.misuse ?? [], []);
    } finally {
      fake?.restore();
      names.forEach((name, i) => { globals[name] = previous[i]; });
    }
  });
}
