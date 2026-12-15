// The hostile-input review's lookup-table cases (review-pack/lookup-tables.test.ts). The reader looked glTF enums up in
// object literals (glb.ts COMPONENT_SIZE and TYPE_COMPONENTS, skin.ts PATHS and INTERPOLATIONS, pointer.ts
// INTERPOLATIONS, materials.ts WRAP and alphaModes), so a string from the file that names a property every object
// inherits ('constructor', 'toString', 'valueOf') found a function there instead of undefined, and passed the check
// meant to refuse it. Each case must end in a GlbError naming the file.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPack, GlbError } from '../../src/pack/index.ts';
import { openPack } from '../../src/asset/pack-reader.ts';
import { GltfBuilder } from './fixtures.ts';

function triangle(edit: (g: GltfBuilder) => void = () => {}): Uint8Array {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  g.scene([g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor } }] }) })]);
  edit(g);
  return g.glb();
}

const refused = (bytes: Uint8Array, why: string): void => {
  assert.throws(() => buildPack([{ file: 'bad.glb', bytes }]), (e: unknown) => e instanceof GlbError && /^bad\.glb: /.test((e as Error).message), why);
};

test("an accessor componentType 'constructor' is refused, not read as floats at offset 0", () => {
  refused(triangle((g) => { g.json.accessors[0].componentType = 'constructor'; }), 'componentType constructor');
});

test("an accessor componentType given as the string '5121' is refused", () => {
  // COMPONENT_SIZE['5121'] is 1, readComponent's switch matches no number and reads float32 at byte steps.
  refused(triangle((g) => { g.json.accessors[0].componentType = '5121'; }), "componentType '5121'");
});

test("a bounds check cannot be passed with componentType 'constructor' and a count far beyond the bufferView", () => {
  // elementSize is NaN, so `end > bytes.length` (glb.ts:332) is false for any count: 36 bytes stand for 3 · 2^16 vertices.
  const bytes = triangle((g) => { for (const a of g.json.accessors) { a.componentType = 'constructor'; a.count = 3 * 65536; } });
  const t0 = performance.now();
  refused(bytes, 'count past the view');
  assert.ok(performance.now() - t0 < 100, `took ${(performance.now() - t0).toFixed(0)} ms on a ${bytes.length}-byte file`);
});

function animated(path: string, interpolation: string): Uint8Array {
  const g = new GltfBuilder();
  const pos = g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3'), nor = g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3');
  const j = g.accessor([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 'VEC4', { componentType: 5121 }), w = g.accessor([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0], 'VEC4');
  const joint = g.node({ name: 'bone' });
  const skin = g.skin({ joints: [joint] });
  const body = g.node({ mesh: g.mesh({ primitives: [{ attributes: { POSITION: pos, NORMAL: nor, JOINTS_0: j, WEIGHTS_0: w } }] }), skin });
  g.animation({ channels: [{ sampler: 0, target: { node: joint, path } }], samplers: [{ input: g.accessor([0, 1], 'SCALAR'), output: g.accessor([1, 1, 1, 2, 2, 2], 'VEC3'), interpolation }] });
  g.scene([joint, body]);
  return g.glb();
}

test('the control case packs: a scale channel, LINEAR', async () => {
  const r = buildPack([{ file: 'ok.glb', bytes: animated('scale', 'LINEAR') }]);
  const clip = await (await openPack(r.bytes)).clip(0);
  assert.deepEqual([clip.channelPath[0], clip.channelInterpolation[0]], [2, 1]);
});

test("a channel path 'constructor' is refused, not packed as a translation channel", () => {
  refused(animated('constructor', 'LINEAR'), 'path constructor');
});

test("a sampler interpolation 'constructor' is refused, not packed as STEP", () => {
  refused(animated('scale', 'constructor'), 'interpolation constructor');
});

test("a sampler wrapS 'constructor' is a warning (as any undefined wrap mode is) or a GlbError, never a bare PackError", () => {
  const bytes = triangle((g) => {
    const s = g.sampler({});
    g.json.samplers[s].wrapS = 'constructor';
    const t = g.texture(g.image(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4, 0, 0, 0, 4, 8, 6, 0, 0, 0]), 'image/png'), s);
    g.json.meshes[0].primitives[0].material = g.material({ pbrMetallicRoughness: { baseColorTexture: { index: t } } });
  });
  try { buildPack([{ file: 'bad.glb', bytes }]); } catch (e) { assert.ok(e instanceof GlbError, `${(e as Error).name}: ${(e as Error).message}`); }
});

test("a material alphaMode 'toString' is refused with a GlbError, not a bare PackError from the writer", () => {
  refused(triangle((g) => { g.json.meshes[0].primitives[0].material = g.material({ alphaMode: 'toString' }); }), 'alphaMode toString');
});
