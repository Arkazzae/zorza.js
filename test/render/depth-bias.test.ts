// MaterialDesc.depthBias: what is accepted, how a page's distinct values become ids in the second feature word
// (src/render/render-states.ts) and what picking does with it (src/scene/mesh-picking.ts). The draws are
// examples/depth-bias-check.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { materialState, stateBits, stateKinds, stateOf } from '../../src/render/render-states.ts';
import type { MaterialDesc, SceneContent } from '../../src/scene-contract/content-types.ts';
import { createEngine } from '../../src/engine.ts';
import { installFakeWebGpu } from './fakes.ts';
import { createMeshHit, createMeshPicker, pickMeshes, syncPickMeshes, type PickInstances } from '../../src/scene/mesh-picking.ts';

const material = (depthBias: unknown, name = 'm'): MaterialDesc => ({ name, depthBias }) as MaterialDesc;

test('a number is the constant, and zero is the default state', () => {
  assert.deepEqual(materialState(material(8), 'x'), { constant: 8, slope: 0, test: true, write: false, mode: 0 });
  assert.deepEqual(materialState(material({ slope: -1.5 }), 'x'), { constant: 0, slope: -1.5, test: true, write: false, mode: 0 });
  for (const none of [undefined, 0, {}, { constant: 0, slope: 0 }]) assert.equal(materialState(material(none), 'x'), null);
});

test('a value that is not a bias is refused by name', () => {
  for (const [bad, message] of [
    ['4', /depthBias must be a number/], [null, /depthBias must be a number/], [1.5, /constant must be a whole number/],
    [NaN, /constant/], [{ slope: Infinity }, /slope must be a finite number/], [{ units: 1 }, /depthBias\.units is not a field/],
  ] as const) assert.throws(() => materialState(material(bad), 'material 3 (rivet)'), message);
});

test('equal values share an id in bits 19 to 23, and the 32nd distinct one is refused', () => {
  assert.equal(stateBits(material(undefined)), 0);
  const first = stateBits(material(1));
  assert.equal(first, 1 << 19);
  assert.equal(stateBits(material({ constant: 1, slope: 0 })), first);
  assert.equal(stateBits(material({ constant: 1, slope: 1 })), 2 << 19);
  for (let i = 3; i <= 31; i++) assert.equal(stateBits(material(i)), i << 19);
  assert.throws(() => stateBits(material(1000, 'stamp')), /material \(stamp\).*render state 32 of this page, and 31 is the most/);
  // The ids already given stay.
  assert.equal(stateBits(material(1)), first);
  assert.deepEqual(stateOf(2 << 19 | 0x8000), { constant: 1, slope: 1, test: true, write: false, mode: 0 });
  assert.equal(stateOf(0x8000), null);
  // The default and 31, above the movers' own bits.
  assert.deepEqual([stateKinds().length, stateKinds()[0], stateKinds()[31]], [32, 0, 31 << 8]);
});

test('picking takes a biased surface as much nearer as it is drawn', () => {
  const quad = buildMesh({
    name: 'quad', pick: true, positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], indices: [0, 2, 1, 0, 3, 2],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  });
  const none: PickInstances = {
    count: 1, handles: new Int32Array(1), mesh: new Int32Array(1), visible: new Uint8Array(1), transforms: new Float32Array(8), stretch: new Float32Array(0),
  };
  // From z = 1: a plate at distance 1 and, 0.07 mm behind it, a stamp with the material `override`.
  const hitStatic = (depthBias: number | undefined, order: 1 | -1 = 1): number => {
    const statics = [{ mesh: 0, materials: [0] }, { mesh: 0, materials: [1], position: [0, 0, -0.00007] }];
    const content = {
      meshes: [quad], materials: [{ name: 'plate' }, { name: 'stamp', depthBias }], statics: order === 1 ? statics : statics.reverse(),
    } as unknown as SceneContent;
    const hit = createMeshHit();
    assert.ok(pickMeshes(createMeshPicker(content), Float32Array.of(0.25, 0.25, 1, 0, 0, -1), none, hit));
    return order === 1 ? hit.staticIndex : 1 - hit.staticIndex;
  };
  for (const order of [1, -1] as const) {
    assert.equal(hitStatic(undefined, order), 0);
    // 0.07 mm of 1 m is 588 steps of 2^-23.
    assert.equal(hitStatic(500, order), 0);
    assert.equal(hitStatic(700, order), 1);
    assert.equal(hitStatic(-700, order), 0);
  }
});

test('a depth test or write that differs from the alpha mode\'s default is a state of its own', () => {
  const of = (m: object): unknown => materialState(m as MaterialDesc, 'x');
  assert.equal(of({ depthTest: true, depthWrite: true }), null);
  assert.equal(of({ alphaMode: 'blend', depthWrite: false, depthTest: true }), null);
  assert.deepEqual(of({ alphaMode: 'blend', depthTest: false }), { constant: 0, slope: 0, test: false, write: false, mode: 0 });
  assert.deepEqual(of({ alphaMode: 'additive', depthWrite: true }), { constant: 0, slope: 0, test: true, write: true, mode: 0 });
  assert.throws(() => of({ depthTest: false }), /depthTest: false needs a blended alphaMode/);
  assert.throws(() => of({ alphaMode: 'mask', depthWrite: false }), /depthWrite: false needs a blended alphaMode/);
  assert.throws(() => of({ alphaMode: 'blend', depthTest: 0 }), /depthTest must be a boolean/);
  assert.throws(() => of({ depthWrite: 'no' }), /depthWrite must be a boolean/);
});

test('multiply and premultiplied are states that change the text, the others change none', () => {
  for (const [alphaMode, mode] of [['multiply', 1], ['premultiplied', 2]] as const) {
    assert.deepEqual(materialState({ alphaMode } as MaterialDesc, 'x'), { constant: 0, slope: 0, test: true, write: false, mode });
  }
});

test('a material that an edit adds is picked with its bias', () => {
  const quad = buildMesh({
    name: 'quad', pick: true, positions: [-1, 1, 0, 1, 1, 0, 1, -1, 0, -1, -1, 0], indices: [0, 2, 1, 0, 3, 2],
    normals: [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], uvs: [0, 0, 1, 0, 1, 1, 0, 1],
  });
  const none: PickInstances = {
    count: 1, handles: new Int32Array(1), mesh: new Int32Array(1), visible: new Uint8Array(1), transforms: new Float32Array(8), stretch: new Float32Array(0),
  };
  const picker = createMeshPicker({ meshes: [quad], materials: [{ name: 'plate' }], statics: [{ mesh: 0, materials: [0] }] } as unknown as SceneContent);
  syncPickMeshes(picker, {
    addMeshes: { first: 1, descs: [] }, replaceMeshes: [], updateMeshes: [], removeStatics: [], release: { meshes: [] },
    addMaterials: { first: 1, descs: [{ depthBias: 700 }] },
    addStatics: { first: 1, descs: [{ mesh: 0, materials: [1], position: [0, 0, -0.00007] }] },
  }, [0]);
  const hit = createMeshHit();
  assert.ok(pickMeshes(picker, Float32Array.of(0.25, 0.25, 1, 0, 0, -1), none, hit));
  assert.equal(hit.staticIndex, 1);
});

test('a scene whose only material has a bias of NaN is refused, as beside another state', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, {});
    const mesh = buildMesh({ name: 'a', positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] });
    await assert.rejects(engine.createScene({ meshes: [mesh], materials: [material(NaN, 'rivet')], statics: [{ mesh: 0 }] } as SceneContent), /material \(rivet\): depthBias\.constant/);
    engine.destroy();
  } finally {
    fake.restore();
  }
});
