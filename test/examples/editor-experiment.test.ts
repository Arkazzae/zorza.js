// The editor experiment's model on the fake WebGPU device: every edit is checked against the scene itself (what a frame
// resolves, what a pick meets), then undone, redone, saved, reloaded and undone again.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createEditor, type Editor } from '../../examples/editor-experiment/editor.ts';
import { createHistory } from '../../examples/editor-experiment/history.ts';
import { createLevelAssets } from '../../examples/editor-experiment/level.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { createGizmo } from '../../src/scene/editing.ts';
import { addSubtree, saveScene } from '../../src/snapshot/index.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { EditingCanvasFake, PERSPECTIVE, project, WHOLE, gizmoLength, add } from '../scene/editing-rig.ts';
import { FakeTarget } from '../scene/fake-canvas.ts';

type Ctx = { after(fn: () => void): void };

async function open(t: Ctx) {
  const gpu = installFakeWebGpu();
  const engine = await createEngine(gpu.canvas, { backend: 'webgpu' });
  const camera = engine.createCamera({ fovY: PERSPECTIVE.fovY });
  lookAt(camera, ...PERSPECTIVE.eye, ...PERSPECTIVE.target);
  const editor = await createEditor(engine, createLevelAssets(), camera);
  let now = 0;
  const frame = (): void => { engine.frame(editor.scene, camera, now += 16); };
  t.after(() => { editor.destroy(); engine.destroy(); gpu.restore(); });
  return { engine, camera, editor, frame };
}

/** A ray straight down through (x, z), which meets whatever pickable box stands there. */
const down = (x: number, z: number): number[] => [x, 10, z, 0, -1, 0];
/** What the editor holds, as a small value to compare. */
const state = (e: Editor) => e.items().map((id) => {
  const o = e.object(id);
  return {
    id, visible: e.node(id).visible, position: e.pose(id).position.map((v) => +v.toFixed(4)),
    material: o === null ? null : String(o.material), tint: o === null ? null : [o.tint.r, o.tint.g, o.tint.b].map((v) => +v.toFixed(4)),
    lamps: e.node(id).children.filter((c) => c.object !== null && !('_handle' in c.object)).length,
  };
});

test('history: a step undoes in reverse order, a new step drops the redo, and the limit drops the oldest', () => {
  const log: string[] = [];
  const history = createHistory<string>((command, forward) => log.push(`${forward ? '+' : '-'}${command}`), 2);
  history.record(['a', 'b']);
  assert.equal(history.undo(), true);
  assert.deepEqual(log, ['-b', '-a']);
  assert.equal(history.redo(), true);
  assert.deepEqual(log.slice(2), ['+a', '+b']);
  history.undo();
  history.record(['c']);
  assert.equal(history.redo(), false);
  history.record(['d']);
  history.record(['e']);
  assert.equal(history.undoCount, 2);
  history.undo(); history.undo();
  assert.equal(history.undo(), false);
  assert.throws(() => createHistory(() => {}, 0), /limit/);
});

test('history: dirty follows the saved state through undo and redo, and a failed step is taken back whole', () => {
  const values: string[] = [];
  let broken = false;
  const history = createHistory<string>((command, forward) => {
    if (broken && command === 'boom') throw new Error('boom');
    if (forward) values.push(command); else values.splice(values.lastIndexOf(command), 1);
  });
  assert.equal(history.dirty, false);
  history.record(['a']);
  assert.equal(history.dirty, true);
  history.markSaved();
  history.undo();
  assert.equal(history.dirty, true);
  history.redo();
  assert.equal(history.dirty, false);
  // Another step at the same depth is another document.
  history.undo();
  history.record(['z']);
  assert.equal(history.dirty, true);
  values.length = 0;
  history.record(['boom', 'x']);
  history.undo();
  broken = true;
  assert.throws(() => history.redo(), /boom/);
  assert.deepEqual(values, []);
  assert.equal(history.redoCount, 1);
});

test('add, pick, delete and undo bring the same items back under the same ids', async (t) => {
  const { editor, frame } = await open(t);
  const a = editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0], tint: [1, 0.2, 0.2, 1] });
  const b = editor.addItem({ mesh: 'pillar', position: [2, 1, 0], material: 'brass' });
  const lamp = editor.addLamp({ position: [0, 3, 1] });
  frame();
  const full = state(editor);
  assert.deepEqual(editor.items(), [a, b, lamp]);
  assert.equal(editor.pick(down(-2, 0)), a);
  assert.equal(editor.pick(down(0, 1)), lamp, 'the marker box picks its lamp');
  assert.equal(editor.pick(down(2, 0), true), b);
  assert.deepEqual(editor.selection, [lamp, b]);
  assert.equal(editor.pick(down(7, 7)), null);
  assert.deepEqual(editor.selection, []);

  editor.select(a); editor.select(lamp, true);
  editor.remove([a, lamp, a]);
  frame();
  assert.deepEqual(editor.items(), [b]);
  assert.deepEqual(editor.selection, []);
  assert.equal(editor.pick(down(-2, 0)), null, 'a removed object is not picked');
  assert.equal(editor.history.undo(), true);
  frame();
  assert.deepEqual(state(editor).sort((x, y) => x.id.localeCompare(y.id)), [...full].sort((x, y) => x.id.localeCompare(y.id)));
  assert.equal(editor.pick(down(-2, 0)), a);
  assert.equal(editor.history.redo(), true);
  assert.deepEqual(editor.items(), [b]);
  editor.history.undo();
  // Back past the three additions, then forward again.
  for (let i = 0; i < 3; i++) editor.history.undo();
  assert.deepEqual(editor.items(), []);
  while (editor.history.redo());
  assert.deepEqual(editor.items(), [b]);
});

test('duplicate is one step and copies material and tint', async (t) => {
  const { editor, frame } = await open(t);
  const a = editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0], tint: [0.2, 1, 0.2, 1], material: 'brass' });
  const lamp = editor.addLamp({ position: [0, 3, 0] });
  const [copy, lampCopy] = editor.duplicate([a, lamp], [0, 0, 3]);
  frame();
  assert.notEqual(copy, a);
  const [was, is] = [a, copy].map((id) => state(editor).find((s) => s.id === id)!);
  assert.deepEqual(is, { ...was, id: copy, position: [-2, 0.5, 3] });
  assert.deepEqual(editor.pose(lampCopy).position.map((v) => +v.toFixed(4)), [0, 3, 3]);
  assert.equal(editor.pick(down(-2, 3)), copy);
  editor.history.undo();
  assert.deepEqual(editor.items(), [a, lamp]);
  editor.history.redo();
  assert.deepEqual(editor.items(), [a, lamp, copy, lampCopy]);
});

test('property edits undo to the earlier values', async (t) => {
  const { editor } = await open(t);
  const a = editor.addItem({ mesh: 'crate' });
  const before = state(editor);
  editor.setPose(a, { position: [1, 2, 3], scale: [2, 1, 0.5] });
  editor.setTint(a, [0.5, 0.25, 0.125, 1]);
  editor.setMaterial(a, 'brass');
  editor.setVisible(a, false);
  const after = state(editor);
  assert.deepEqual(after[0], { id: a, visible: false, position: [1, 2, 3], material: 'brass', tint: [0.5, 0.25, 0.125], lamps: 0 });
  assert.deepEqual(editor.pose(a).scale.map((v) => +v.toFixed(4)), [2, 1, 0.5]);
  for (let i = 0; i < 4; i++) editor.history.undo();
  assert.deepEqual(state(editor), before);
  assert.deepEqual(editor.pose(a).scale, [1, 1, 1]);
  while (editor.history.redo());
  assert.deepEqual(state(editor), after);
  // An edit that changes nothing is no step.
  const steps = editor.history.undoCount;
  editor.setVisible(a, false);
  editor.setMaterial(a, 'brass');
  assert.equal(editor.history.undoCount, steps);
});

test('a gizmo drag is one undo step on the item it moved', async (t) => {
  const { editor, camera, frame } = await open(t);
  const a = editor.addItem({ mesh: 'crate' });
  frame();
  const canvas = new EditingCanvasFake();
  const gizmo = createGizmo(editor.scene, { camera, canvas, keyTarget: new FakeTarget() as FakeTarget & EventTarget, onEnd: (c) => editor.commitDrag(c) });
  t.after(() => gizmo.remove());
  gizmo.attach(editor.node(a));
  gizmo.update();
  // Along the x axis handle, from half its length to a metre further.
  const from: [number, number, number] = [gizmoLength(PERSPECTIVE, WHOLE, [0, 0, 0]) * 0.6, 0, 0];
  const start = project(PERSPECTIVE, WHOLE, from), end = project(PERSPECTIVE, WHOLE, add(from, [1, 0, 0]));
  canvas.send('pointerdown', ...start);
  canvas.send('pointermove', ...end);
  canvas.send('pointerup', ...end);
  assert.ok(Math.abs(editor.pose(a).position[0] - 1) < 2e-3, `dragged to ${editor.pose(a).position}`);
  assert.equal(editor.history.undoCount, 2);
  editor.history.undo();
  assert.deepEqual(editor.pose(a).position, [0, 0, 0]);
  editor.history.redo();
  assert.ok(Math.abs(editor.pose(a).position[0] - 1) < 2e-3);
});

test('save and load: the same document again, and the history of the session still works on the new scene', async (t) => {
  const { editor, frame } = await open(t);
  const a = editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0] });
  const b = editor.addItem({ mesh: 'pillar', position: [2, 1, 0] });
  editor.addLamp({ position: [0, 3, 1] });
  editor.setTint(a, [1, 0.5, 0.25, 1]);
  editor.remove([b]);
  frame();
  const omitted: string[] = [];
  const text = editor.save((o) => omitted.push(o.what));
  assert.equal(editor.history.dirty, false);
  assert.deepEqual(omitted, []);
  const saved = state(editor), old = editor.scene;

  editor.select(a);
  await editor.load(text);
  frame();
  assert.notEqual(editor.scene, old);
  assert.equal(old.destroyed, true);
  assert.deepEqual(state(editor), saved);
  assert.deepEqual(editor.selection, [a]);
  // The loaded scene takes a gizmo's lines again, which restoreScene's own options would not give it.
  createGizmo(editor.scene, { camera: editor.camera, canvas: new EditingCanvasFake(), keyTarget: null }).remove();
  assert.equal(editor.save(), text, 'saving the loaded document gives the same text');

  // Undo of the delete, made before the reload, on the new scene.
  assert.equal(editor.history.undo(), true);
  frame();
  assert.deepEqual(editor.items().sort(), [a, b, 'item-3'].sort());
  assert.equal(editor.pick(down(2, 0)), b);
  // A new item does not take an id the document holds.
  const c = editor.addItem({ mesh: 'crate' });
  assert.ok(!saved.some((s) => s.id === c) && c !== b, c);
});

test('a second session loads the document and the history and undoes the first session', async (t) => {
  const first = await open(t);
  const a = first.editor.addItem({ mesh: 'crate', position: [-2, 0.5, 0] });
  first.editor.addItem({ mesh: 'pillar', position: [2, 1, 0] });
  first.editor.remove([a]);
  const text = first.editor.save(), history = first.editor.saveHistory();

  const camera = first.engine.createCamera();
  const editor = await createEditor(first.engine, createLevelAssets(), camera);
  t.after(() => editor.destroy());
  await editor.load(text);
  editor.loadHistory(history);
  assert.equal(editor.history.dirty, false);
  assert.equal(editor.history.undoCount, 3);
  editor.history.undo();
  assert.deepEqual(editor.items().sort(), [a, 'item-2']);
  assert.equal(editor.addItem({ mesh: 'crate' }), 'item-3');
});

test('a refused document and a refused delete leave the level as it was', async (t) => {
  const { editor } = await open(t);
  const a = editor.addItem({ mesh: 'crate' });
  const text = editor.save(), scene = editor.scene;
  await assert.rejects(editor.load(text.replace('"item-1"', '"item-1\\u0000').slice(0, -2)));
  await assert.rejects(editor.load(text.replace('crate', 'barrel')), /barrel/);
  assert.equal(editor.scene, scene);
  assert.deepEqual(editor.items(), [a]);
  assert.throws(() => editor.node('level'), /no item/);
  assert.throws(() => editor.remove(['nope']), /no item/);
});

// The limit the record names: deleting could not be undone for a lamp with a shadow, so the editor makes none.
test('a lamp that casts shadows cannot be brought back from a subtree snapshot', async (t) => {
  const { engine, editor } = await open(t);
  const group = editor.scene.createGroup({ id: 'shadowed' });
  group.add(editor.scene.addLight({ kind: 'spot', position: [0, 3, 0], direction: [0, -1, 0], range: 6, innerAngle: 0.3, outerAngle: 0.6 }));
  const saved = saveScene(editor.scene, { root: group });
  group.remove();
  const withShadow = { ...saved, lights: saved.lights.map((l) => ({ ...l, castShadows: true })) };
  assert.throws(() => addSubtree(engine, editor.scene, withShadow), /casts shadows/);
});

test('the experiment imports only modules that are package entries', () => {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const exported = new Set(Object.values((JSON.parse(readFileSync(`${root}package.json`, 'utf8')) as { exports: Record<string, string | { types: string }> }).exports)
    .map((v) => (typeof v === 'string' ? v : v.types).replace(/^\.\//, '')));
  for (const file of ['editor.ts', 'history.ts', 'level.ts', 'main.ts']) {
    const source = readFileSync(`${root}examples/editor-experiment/${file}`, 'utf8');
    for (const [, path] of source.matchAll(/from '((?:\.\.\/)+[^']+)'/g)) {
      const clean = path.replace(/^(\.\.\/)+/, '');
      if (clean.startsWith('src/')) assert.ok(exported.has(clean), `${file} imports ${clean}, which is no entry`);
    }
  }
});
