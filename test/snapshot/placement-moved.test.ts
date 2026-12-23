// zorzajs/snapshot with packed nodes a group has moved. The fixture's door has its lamp (5) and a spot (9) under the
// Hinge (3); the Panel (0) is the hinge's child and the Hidden node (2) holds a second Panel (1).
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { addAuthoredModel, type AuthoredModel } from '../../src/asset/authored-visibility.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { buildPack } from '../../src/pack/build.ts';
import type { Engine, Scene, SceneContent, SceneNode } from '../../src/engine.ts';
import { addSubtree, restoreScene, saveScene, snapshotToJson } from '../../src/snapshot/index.ts';
import { nodeCodecs } from '../../tools/pack/node-codecs.ts';
import { authoredFixture } from '../pack/authored-fixture.ts';
import { frame, rig } from './world.ts';

const OPTIONS = { maxLights: 8, groups: true };

async function doorContent() {
  const fixture = authoredFixture();
  (fixture.json.nodes as { children?: number[] }[])[3].children!.push(5, 9);
  const scenes = fixture.json.scenes as { nodes: number[] }[];
  scenes[0].nodes = [6, 7];
  scenes[1].nodes = [3, 4, 8];
  const pack = await openPack(buildPack([{ file: 'door.glb', bytes: fixture.glb(), authored: true }], { codecs: nodeCodecs }).bytes);
  return pack.content(['door']);
}
type Content = Awaited<ReturnType<typeof doorContent>>;

interface Side { engine: Engine; scene: Scene; model: AuthoredModel }

async function open(t: TestContext, content: Content) {
  const a = await rig('webgpu');
  t.after(a.close);
  const scene = await a.engine.createScene(content as SceneContent, OPTIONS);
  return { engine: a.engine, scene, model: addAuthoredModel(scene, content, 'door', { defaultRange: 1 }) };
}

async function reopen(t: TestContext, content: Content, text: string) {
  const b = await rig('webgpu');
  t.after(b.close);
  const r = await restoreScene(b.engine, text, { resolve: () => ({ content: content as SceneContent, pack: content }) });
  return { engine: b.engine, scene: r.scene, model: r.placements.door, restored: r };
}

/** The panels' transforms and the lamp's and the spot's places, as numbers. */
function state(engine: Engine, scene: Scene, model: AuthoredModel): number[] {
  frame(engine, scene);
  const out: number[] = [];
  for (const source of [0, 1]) for (const o of model.instances(source)) {
    const at = (o as unknown as { slot: number }).slot * 8;
    out.push(...scene.transforms.subarray(at, at + 8));
  }
  const lamp = model.light(5)!, spot = model.light(9)!;
  out.push(lamp.position.x, lamp.position.y, lamp.position.z, spot.position.x, spot.position.y, spot.position.z);
  out.push(spot.direction.x, spot.direction.y, spot.direction.z);
  return out;
}

function same(got: number[], want: number[], what: string): void {
  assert.equal(got.length, want.length, what);
  for (let k = 0; k < want.length; k++) assert.ok(Math.abs(got[k] - want[k]) < 1e-5, `${what}, word ${k}: ${got[k]} and ${want[k]}`);
}

/** Links a packed node into a group, then shifts, turns and scales the group: linking alone moves nothing. */
function move(scene: Scene, model: AuthoredModel, source: number, id?: string, parent?: SceneNode): SceneNode {
  const group = scene.createGroup(parent ? { parent } : {});
  const node = group.add(model.node(source), id === undefined ? {} : { id });
  group.position.set(1, 2, -5);
  group.rotation.set(0, Math.PI / 2, 0);
  group.scale = 2;
  return node;
}

test('a packed node a group moved and released does not jump when it is linked again after a restore', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  const rest = state(a.engine, a.scene, a.model);
  const node = move(a.scene, a.model, 3);
  const moved = state(a.engine, a.scene, a.model);
  assert.ok(Math.abs(moved[0] - rest[0]) > 0.5, 'the group moves the door');
  node.detach();
  const text = snapshotToJson(saveScene(a.scene, { placements: { door: a.model } }));

  const b = await reopen(t, content, text);
  same(state(b.engine, b.scene, b.model), moved, 'restored');
  assert.equal(snapshotToJson(saveScene(b.scene, { placements: { door: b.model } })), text, 'saved again');
  const again = (s: Side): number[][] => {
    const group = s.scene.createGroup();
    group.add(s.model.node(3));
    const linked = state(s.engine, s.scene, s.model);
    group.position.set(3, 0, 1);
    group.rotation.set(0, 0.5, 0);
    return [linked, state(s.engine, s.scene, s.model)];
  };
  const [linked, turned] = again(b);
  same(linked, moved, 'linked again');
  same(turned, again(a)[1], 'moved again');
});

test('a moved packed light under a group is restored with the movement applied once', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  move(a.scene, a.model, 3, 'handle');
  const moved = state(a.engine, a.scene, a.model);
  const text = snapshotToJson(saveScene(a.scene, { placements: { door: a.model } }));

  const b = await reopen(t, content, text);
  same(state(b.engine, b.scene, b.model), moved, 'restored');
  assert.equal(snapshotToJson(saveScene(b.scene, { placements: { door: b.model } })), text, 'saved again');
  // The saved node lets go and the piece stays where it is.
  b.restored.nodes.get('handle')!.detach();
  same(state(b.engine, b.scene, b.model), moved, 'released');
});

test('a group change the frame has not drawn yet is in the saved movement', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  move(a.scene, a.model, 3);
  const s = saveScene(a.scene, { placements: { door: a.model } });
  const moved = state(a.engine, a.scene, a.model);
  assert.deepEqual(saveScene(a.scene, { placements: { door: a.model } }), s);
  const b = await reopen(t, content, snapshotToJson(s));
  same(state(b.engine, b.scene, b.model), moved, 'restored');
});

test('addSubtree puts the copy of a moved packed node where the original is', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  const root = a.scene.createGroup({ id: 'root' });
  move(a.scene, a.model, 3, 'handle', root);
  const moved = state(a.engine, a.scene, a.model);
  const s = saveScene(a.scene, { root, placements: { door: a.model } });
  const copy = addSubtree(a.engine, a.scene, s, { pack: content });
  same(state(a.engine, a.scene, copy.placements.door), moved, 'the copy');
});

test('a node of the placement that hangs outside the subtree is copied where the model puts it', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  const rest = state(a.engine, a.scene, a.model);
  const root = a.scene.createGroup({ id: 'root' });
  root.add(a.model.node(4), { id: 'lens' });
  move(a.scene, a.model, 3);
  const copy = addSubtree(a.engine, a.scene, saveScene(a.scene, { root, placements: { door: a.model } }), { pack: content });
  same(state(a.engine, a.scene, copy.placements.door), rest, 'the copy');
  a.scene.createGroup().add(copy.placements.door.node(3));
  same(state(a.engine, a.scene, copy.placements.door), rest, 'linked again');
});

test('a child a group moved on its own keeps its place in its parent after a restore', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  move(a.scene, a.model, 0).detach();
  const moved = state(a.engine, a.scene, a.model);
  const text = snapshotToJson(saveScene(a.scene, { placements: { door: a.model } }));
  const b = await reopen(t, content, text);
  same(state(b.engine, b.scene, b.model), moved, 'restored');
  const swing = (s: Side): number[] => {
    const group = s.scene.createGroup();
    group.add(s.model.node(3));
    group.position.set(0, 1, 0);
    group.rotation.set(0, 0.4, 0);
    return state(s.engine, s.scene, s.model);
  };
  same(swing(b), swing(a), 'its parent linked and moved');
});

test('a packed node hidden through its group node and detached stays hidden after a restore', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  const node = move(a.scene, a.model, 3);
  node.visible = false;
  node.detach();
  assert.equal(a.model.isVisible(0), false);
  const b = await reopen(t, content, snapshotToJson(saveScene(a.scene, { placements: { door: a.model } })));
  assert.equal(b.model.isVisible(0), false);
  assert.equal(b.model.instances(0)[0].visible, false);
  assert.equal(b.model.light(5)!.visible, false);
  b.model.setVisible(3, true);
  assert.equal(b.model.instances(0)[0].visible, true);
  assert.equal(b.model.light(5)!.visible, true);
});

test('a movement for a node the model does not have is refused', async (t) => {
  const content = await doorContent();
  const a = await open(t, content);
  const s = JSON.parse(snapshotToJson(saveScene(a.scene, { placements: { door: a.model } })));
  Object.assign(s.placements[0].nodes[0], { source: 99, at: [1, 0, 0, 1, 0, 0, 0, 1] });
  await assert.rejects(reopen(t, content, JSON.stringify(s)), /snapshot\.placements\[0\][^:]*: .*(99|source)/);
});
