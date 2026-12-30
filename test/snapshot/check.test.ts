// The snapshot's schema: what parseSnapshot refuses, and that each refusal names the path. Each case changes one
// thing of a snapshot that is otherwise right, so a check that goes missing shows as a case that passes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EngineError } from '../../src/core/assert.ts';
import { parseSnapshot, snapshotToJson, SNAPSHOT_VERSION, type SceneSnapshot } from '../../src/snapshot/index.ts';

const node = (id: string, more: Record<string, unknown> = {}) => ({
  id, position: [0, 0, 0], rotation: [0, 0, 0, 1], scale: 1, visible: true, ...more,
});
const good = () => ({
  format: 'zorzajs-scene', version: 1,
  assets: [{ name: 'level', hash: 'sha256:' + 'ab'.repeat(32) }],
  nodes: [node('a'), node('b', { parent: 'a', mesh: 'tri', tags: ['door'], data: { k: [1, 'x', null, true] } }), node('c', { parent: 'a', light: 0 })],
  lights: [{ slot: 0, kind: 'point', color: [1, 1, 1], intensity: 1, range: 2, layer: 0, channels: 1, castShadows: false, visible: true }],
  cameras: [{ name: 'main', projection: 'perspective', fovY: 1, near: 0.1, height: 10, far: 100, position: [0, 0, 1], target: [0, 0, 0], up: [0, 1, 0] }],
  placements: [{ id: 'p', model: 'door', nodes: [{ source: 0, visible: true, parts: [] }] }],
  blocks: [{ mesh: 0, capacity: 1, count: 1, transforms: [0, 0, 0, 1, 0, 0, 0, 1] }],
  materials: [{ material: 'stone', color: [1, 1, 1], alpha: 1 }],
  screen: [],
  settings: { exposure: 1, envIntensity: 1, clearColor: [0, 0, 0], layers: [1], lightCulling: 'auto', ambient: { sky: [1, 1, 1], ground: [1, 1, 1], intensity: 0, direction: [0, 1, 0] } },
});

type Any = Record<string, any>;
const CASES: [string, (s: Any) => void, RegExp][] = [
  ['another format', s => { s.format = 'scene'; }, /snapshot\.format: /],
  ['a newer version', s => { s.version = SNAPSHOT_VERSION + 1; }, /snapshot\.version: 2 is newer than 1/],
  ['a version that is not a number', s => { s.version = '1'; }, /snapshot\.version: expected a whole number/],
  ['an older version without a migration', s => { s.version = 0; }, /snapshot\.version: 0 is older and there is no migration/],
  ['a field no one writes', s => { s.extra = 1; }, /snapshot\.extra: no such field/],
  ['a missing field', s => { delete s.nodes[1].position; }, /snapshot\.nodes\[1\]\.position: missing/],
  ['text for a number', s => { s.nodes[1].position[1] = 'x'; }, /snapshot\.nodes\[1\]\.position\[1\]: expected a finite float32 number, got "x"/],
  ['a number past float32', s => { s.nodes[0].scale = 1e39; }, /snapshot\.nodes\[0\]\.scale: /],
  ['negative radius', s => { s.lights[0].radius = -1; }, /snapshot\.lights\[0\]\.radius: /],
  ['directional radius', s => { s.lights[0].kind = 'directional'; s.lights[0].radius = 1; }, /snapshot\.lights\[0\]\.radius: /],
  ['NaN', s => { s.lights[0].intensity = Number.NaN; }, /snapshot\.lights\[0\]\.intensity: /],
  ['two components of three', s => { s.nodes[0].position = [0, 0]; }, /snapshot\.nodes\[0\]\.position: expected 3 entries, got 2/],
  ['an object for a list', s => { s.nodes = {}; }, /snapshot\.nodes: expected an array/],
  ['a list for an object', s => { s.settings = []; }, /snapshot\.settings: expected an object/],
  ['a function', s => { s.nodes[1].data.k = () => 1; }, /snapshot\.nodes\[1\]\.data\.k: expected JSON data, got a function/],
  ['a class instance', s => { s.cameras[0] = new Map(); }, /snapshot\.cameras\[0\]: a class instance is not data/],
  ['a getter', s => { Object.defineProperty(s.nodes[0], 'visible', { get: () => true, enumerable: true }); }, /snapshot\.nodes\[0\]\.visible: a getter/],
  ['a prototype key in data', s => { s.nodes[1].data = JSON.parse('{"__proto__": {"admin": true}}'); }, /snapshot\.nodes\[1\]\.data\.__proto__: the name is not allowed/],
  ['a prototype key as a field', s => { s.settings = JSON.parse('{"constructor": 1}'); }, /snapshot\.settings\.constructor: no such field/],
  ['a repeated id', s => { s.nodes[1].id = 'a'; }, /snapshot\.nodes\[1\]\.id: "a" is used twice/],
  ['a parent that is not there', s => { s.nodes[1].parent = 'z'; }, /snapshot\.nodes\[1\]\.parent: no node "z"/],
  ['a child before its parent', s => { s.nodes.reverse(); }, /parent: "a" must be listed before its child/],
  ['a cycle', s => { s.nodes[0].parent = 'b'; }, /snapshot\.nodes: "a" is its own ancestor/],
  ['its own parent', s => { s.nodes[0].parent = 'a'; }, /"a" is its own ancestor/],
  ['two objects in one node', s => { s.nodes[1].light = 0; }, /snapshot\.nodes\[1\]: has mesh and light/],
  ['a child of a light', s => { s.nodes.push(node('d', { parent: 'c' })); }, /snapshot\.nodes\[3\]\.parent: "c" takes no such child/],
  ['a group under an instance', s => { s.nodes.push(node('d', { parent: 'b' })); }, /snapshot\.nodes\[3\]\.parent: "b" takes no such child/],
  ['a light outside a group', s => { delete s.nodes[2].parent; }, /snapshot\.nodes\[2\]\.parent: a light is listed only inside a group/],
  ['a light that is not there', s => { s.nodes[2].light = 1; }, /snapshot\.nodes\[2\]\.light: no light 1/],
  ['a camera that is not there', s => { s.nodes[2] = node('c', { parent: 'a', camera: 'side' }); }, /snapshot\.nodes\[2\]\.camera: no camera "side"/],
  ['a packed node of no placement', s => { s.nodes[2] = node('c', { parent: 'a', placement: 'q', source: 0 }); }, /no placement "q"/],
  ['a source the placement has not', s => { s.nodes[2] = node('c', { parent: 'a', placement: 'p', source: 7 }); }, /snapshot\.nodes\[2\]\.source: /],
  ['a movement of seven numbers', s => { s.placements[0].nodes[0].at = [0, 0, 0, 1, 0, 0, 0]; }, /snapshot\.placements\[0\]\.nodes\[0\]\.at: expected 8 entries, got 7/],
  ['a movement that is not finite', s => { s.placements[0].nodes[0].at = [0, Infinity, 0, 1, 0, 0, 0, 1]; }, /snapshot\.placements\[0\]\.nodes\[0\]\.at\[1\]: expected a finite/],
  ['a movement of scale 0', s => { s.placements[0].nodes[0].at = [0, 0, 0, 0, 0, 0, 0, 1]; }, /snapshot\.placements\[0\]\.nodes\[0\]\.at\[3\]: expected a scale above 0, got 0/],
  ['two lights in one slot', s => { s.lights.push({ ...s.lights[0] }); }, /snapshot\.lights\[1\]\.slot: 0 is used twice/],
  ['a hash of another kind', s => { s.assets[0].hash = 'md5:00'; }, /snapshot\.assets\[0\]\.hash: /],
  ['a block with too few transforms', s => { s.blocks[0].transforms.pop(); }, /snapshot\.blocks\[0\]\.transforms: expected 8 numbers/],
  ['a block that draws more than it holds', s => { s.blocks[0].count = 2; }, /snapshot\.blocks\[0\]\.count/],
  ['an empty name', s => { s.nodes[1].tags = ['']; }, /snapshot\.nodes\[1\]\.tags\[0\]: expected a name/],
  ['an unknown Euler order', s => { s.nodes[0].euler = [0, 0, 0, 'XYY']; }, /snapshot\.nodes\[0\]\.euler\[3\]: /],
];

test('the snapshot the cases start from is right', () => {
  const s = parseSnapshot(good());
  assert.equal(s.nodes.length, 3);
  assert.deepEqual(parseSnapshot(JSON.stringify(good())), s);
});

for (const [name, change, message] of CASES) {
  test(`refused: ${name}`, () => {
    const s = good() as unknown as Any;
    change(s);
    assert.throws(() => parseSnapshot(s), (e: unknown) => e instanceof EngineError && message.test(e.message));
  });
}

test('text that is not JSON, and values that are not objects, are refused', () => {
  for (const input of ['{', '', 'null', '[]', '3', null, undefined, 3, []]) {
    assert.throws(() => parseSnapshot(input), (e: unknown) => e instanceof EngineError && /snapshot/.test(e.message));
  }
  // A thousand levels inside application data end at the depth limit, not in a stack overflow.
  const deep = good() as unknown as Any;
  let v: unknown = 1;
  for (let i = 0; i < 100_000; i++) v = [v];
  deep.nodes[1].data = v;
  assert.throws(() => parseSnapshot(deep), /deeper than 32 levels/);
});

test('keys come out sorted whatever order they went in, so equal snapshots give equal text', () => {
  const shuffled = (v: unknown): unknown => Array.isArray(v) ? v.map(shuffled)
    : v !== null && typeof v === 'object' ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, shuffled(x)])) : v;
  const a = snapshotToJson(good() as unknown as SceneSnapshot);
  assert.equal(snapshotToJson(shuffled(good()) as SceneSnapshot), a);
  assert.ok(a.indexOf('"assets"') < a.indexOf('"blocks"') && a.indexOf('"blocks"') < a.indexOf('"version"'));
});

test('a migration brings an older version up, and must move it forward', () => {
  const old = { ...good(), version: 0, assets: undefined, files: good().assets };
  const s = parseSnapshot(old, { 0: ({ files, ...rest }) => ({ ...rest, assets: files, version: 1 }) });
  assert.equal(s.version, 1);
  assert.equal(s.assets[0].name, 'level');
  assert.throws(() => parseSnapshot(old, { 0: x => x }), /migrations\[0\]: must return a later version/);
  assert.throws(() => parseSnapshot(old, { 0: x => ({ ...x, version: 1 }) }), /snapshot\.files: no such field/, 'what a migration returns is checked too');
});
