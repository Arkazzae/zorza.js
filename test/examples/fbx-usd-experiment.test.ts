// The FBX and USD converters and the USDZ writer of examples/fbx-usd-experiment, on small files written here. Every
// expected position is worked out by hand from the formats' transform rules.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deflateSync } from 'node:zlib';
import { importFbx } from '../../examples/fbx-usd-experiment/fbx.ts';
import { toGlb, type Converted } from '../../examples/fbx-usd-experiment/scene.ts';
import { importUsd } from '../../examples/fbx-usd-experiment/usd.ts';
import { glbToUsdz } from '../../examples/fbx-usd-experiment/usdz-export.ts';
import { readZip, writeZip } from '../../examples/fbx-usd-experiment/usdz.ts';
import { exportGltf } from '../../src/exchange/index.ts';
import { buildPack } from '../../src/pack/index.ts';
import { fixture } from '../exchange/gltf-fixture.ts';
import { readGlb, validate } from '../exchange/gltf-validate.ts';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

const near = (actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-4, what = 'value'): void => {
  assert.equal(actual.length, expected.length, what);
  for (let i = 0; i < expected.length; i++) assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance, `${what}[${i}]: ${actual[i]} is not ${expected[i]}`);
};

/** World bounds of everything the engine's packer reads from the converted .glb. */
function packed(converted: Converted) {
  const { glb, losses } = toGlb(converted);
  validate(readGlb(glb));
  const pack = buildPack([{ file: 'a.glb', bytes: glb, authored: true }]);
  return { pack, losses, min: pack.toc.models[0].boundsMin, max: pack.toc.models[0].boundsMax };
}

/** The corners of the first mesh, decoded from the engine's layout, in index order, with their uv0. */
function corners(converted: Converted): { position: number[]; uv: number[] }[] {
  const m = converted.input.meshes![0];
  const v = new DataView(m.vertices.buffer, m.vertices.byteOffset, m.vertices.byteLength);
  const size = m.indexFormat === 'uint32' ? 4 : 2;
  const indices = new DataView(m.indices.buffer, m.indices.byteOffset, m.indices.byteLength);
  return Array.from({ length: m.indices.byteLength / size }, (_, i) => {
    const k = size === 4 ? indices.getUint32(i * 4, true) : indices.getUint16(i * 2, true);
    return {
      position: [0, 1, 2].map((c) => m.aabbMin[c] + v.getUint16(k * 24 + c * 2, true) / 65535 * (m.aabbMax[c] - m.aabbMin[c])),
      uv: [0, 1].map((c) => m.uvMin[c] + v.getUint16(k * 24 + 16 + c * 2, true) / 65535 * (m.uvMax[c] - m.uvMin[c])),
    };
  });
}

// ---------------------------------------------------------------------------
// FBX

type Prop = { type: string; value: number | string | number[] };
interface Rec { name: string; props: Prop[]; children: Rec[] }
const rec = (name: string, props: Prop[] = [], children: Rec[] = []): Rec => ({ name, props, children });
const S = (value: string): Prop => ({ type: 'S', value });
const I = (value: number): Prop => ({ type: 'I', value });
const L = (value: number): Prop => ({ type: 'L', value });
const D = (value: number): Prop => ({ type: 'D', value });
const P = (name: string, ...values: number[]): Rec => rec('P', [S(name), S(''), S(''), S(''), ...values.map(D)]);

/** A binary FBX written from the format description, arrays of doubles zlib compressed. */
function binaryFbx(version: number, records: Rec[]): Uint8Array {
  const wide = version >= 7500, header = wide ? 25 : 13;
  const word = (v: number): number[] => {
    const b = Buffer.alloc(wide ? 8 : 4);
    if (wide) b.writeBigUInt64LE(BigInt(v)); else b.writeUInt32LE(v);
    return [...b];
  };
  const u32 = (v: number): number[] => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return [...b]; };
  const prop = ({ type, value }: Prop): number[] => {
    if (type === 'S') return [83, ...u32((value as string).length), ...encode(value as string)];
    if (type === 'd' || type === 'i') {
      const list = value as number[], each = type === 'd' ? 8 : 4;
      const raw = Buffer.alloc(list.length * each);
      list.forEach((v, i) => (type === 'd' ? raw.writeDoubleLE(v, i * 8) : raw.writeInt32LE(v, i * 4)));
      const stored = type === 'd' ? deflateSync(raw) : raw;
      return [type.charCodeAt(0), ...u32(list.length), ...u32(type === 'd' ? 1 : 0), ...u32(stored.length), ...stored];
    }
    const b = Buffer.alloc(type === 'I' ? 4 : 8);
    if (type === 'I') b.writeInt32LE(value as number); else if (type === 'L') b.writeBigInt64LE(BigInt(value as number)); else b.writeDoubleLE(value as number);
    return [type.charCodeAt(0), ...b];
  };
  const write = (r: Rec, at: number): number[] => {
    const props = r.props.flatMap(prop);
    let body: number[] = [];
    let next = at + header + r.name.length + props.length;
    for (const c of r.children) {
      const bytes = write(c, next);
      body = body.concat(bytes);
      next += bytes.length;
    }
    if (r.children.length > 0) { body = body.concat(new Array(header).fill(0)); next += header; }
    return [...word(next), ...word(r.props.length), ...word(props.length), r.name.length, ...encode(r.name), ...props, ...body];
  };
  let out = [...encode('Kaydara FBX Binary  \0'), 0x1a, 0, ...u32(version)];
  for (const r of records) out = out.concat(write(r, out.length));
  return new Uint8Array(out.concat(new Array(header).fill(0)));
}

/**
 * A right triangle (0,0,0) (2,0,0) (0,1,0) in a Z-up, centimetre file. Model "child" under "parent":
 * parent translates (0,0,100) and scales by 2; child rotates 90° about Z around a pivot at (10,0,0) and has a
 * geometric translation of (0,0,5).
 */
const scene = (): Rec[] => [
  rec('GlobalSettings', [], [rec('Properties70', [], [
    P('UnitScaleFactor', 1), P('UpAxis', 2), P('UpAxisSign', 1), P('FrontAxis', 1), P('FrontAxisSign', -1), P('CoordAxis', 0), P('CoordAxisSign', 1),
  ])]),
  rec('Objects', [], [
    rec('Geometry', [L(1), S('tri\0\x01Geometry'), S('Mesh')], [
      rec('Vertices', [{ type: 'd', value: [0, 0, 0, 2, 0, 0, 0, 1, 0] }]),
      rec('PolygonVertexIndex', [{ type: 'i', value: [0, 1, -3] }]),
      rec('LayerElementUV', [I(0)], [
        rec('MappingInformationType', [S('ByPolygonVertex')]), rec('ReferenceInformationType', [S('IndexToDirect')]),
        rec('UV', [{ type: 'd', value: [0, 0, 1, 0, 0, 0.25] }]), rec('UVIndex', [{ type: 'i', value: [0, 1, 2] }]),
      ]),
    ]),
    rec('Model', [L(2), S('parent\0\x01Model'), S('Null')], [rec('Properties70', [], [P('Lcl Translation', 0, 0, 100), P('Lcl Scaling', 2, 2, 2)])]),
    rec('Model', [L(3), S('child\0\x01Model'), S('Mesh')], [rec('Properties70', [], [
      P('Lcl Rotation', 0, 0, 90), P('RotationPivot', 10, 0, 0), P('GeometricTranslation', 0, 0, 5),
    ])]),
    rec('Material', [L(4), S('paint\0\x01Material'), S('')], [rec('ShadingModel', [S('phong')]), rec('Properties70', [], [
      P('DiffuseColor', 0.5, 0.25, 1), P('DiffuseFactor', 0.5), P('Shininess', 6), P('Opacity', 0.75),
    ])]),
  ]),
  rec('Connections', [], [
    rec('C', [S('OO'), L(2), L(0)]), rec('C', [S('OO'), L(3), L(2)]), rec('C', [S('OO'), L(1), L(3)]), rec('C', [S('OO'), L(4), L(3)]),
  ]),
];

// By hand, in file space: a point p of the triangle is moved by the geometric transform to p + (0,0,5); the child
// turns it 90° about Z around (10,0,0): (x, y) → (10 − y, x − 10); the parent doubles it and adds (0,0,100).
// (0,0,0) → (20,−20,110); (2,0,0) → (20,−16,110); (0,1,0) → (18,−20,110). Centimetres, Z up → (x, z, −y) / 100.
const WORLD = [[0.2, 1.1, 0.2], [0.2, 1.1, 0.16], [0.18, 1.1, 0.2]];

for (const version of [7400, 7500]) {
  test(`binary FBX ${version}: pivots, geometric transform, units, axes, UVs and a Phong material`, async () => {
    const converted = await importFbx(binaryFbx(version, scene()));
    const { pack, min, max } = packed(converted);
    near(min, [0.18, 1.1, 0.16]);
    near(max, [0.2, 1.1, 0.2]);
    const names = converted.input.nodes.map((n) => [n.name, n.parent ?? null]);
    assert.deepEqual(names, [['fbx-root', null], ['parent', 0], ['child', 1]]);
    // The geometric transform is in the vertices; UVs are flipped to a top-left origin; winding is kept.
    const c = corners(converted);
    near(c.flatMap((v) => v.position), [0, 0, 5, 2, 0, 5, 0, 1, 5]);
    near(c.flatMap((v) => v.uv), [0, 1, 1, 1, 0, 0.75]);
    const paint = pack.toc.materials.find((m) => m.name === 'paint')!;
    near(paint.baseColorFactor, [0.25, 0.125, 0.5, 0.75]);
    near([paint.roughnessFactor, paint.metallicFactor], [0.5, 0]);
  });
}

test('the world positions of the FBX scene follow the hand calculation', async () => {
  const { input } = await importFbx(binaryFbx(7400, scene()));
  const local = [[0, 0, 5], [2, 0, 5], [0, 1, 5]];
  const world = local.map((p) => {
    for (let n = input.nodes[2]; n; n = input.nodes[n.parent as number]) {
      const [x, y, z, w] = (n.rotation ?? [0, 0, 0, 1]) as number[];
      const s = (n.scale ?? [1, 1, 1]) as number[];
      const v = p.map((q, k) => q * s[k]);
      const t = [2 * (y * v[2] - z * v[1]), 2 * (z * v[0] - x * v[2]), 2 * (x * v[1] - y * v[0])];
      p = [v[0] + w * t[0] + y * t[2] - z * t[1], v[1] + w * t[1] + z * t[0] - x * t[2], v[2] + w * t[2] + x * t[1] - y * t[0]]
        .map((q, k) => q + ((n.position as number[] | undefined)?.[k] ?? 0));
    }
    return p;
  });
  near(world.flat(), WORLD.flat(), 1e-6);
});

const ascii = `; FBX 7.4.0 project file
FBXHeaderExtension:  {
  FBXVersion: 7400
}
Objects:  {
  Geometry: 1, "Geometry::quad", "Mesh" {
    Vertices: *12 { a: 0,0,0,1,0,0,1,1,0,
      0,1,0 }
    PolygonVertexIndex: *4 { a: 0,1,2,-4 }
  }
  Model: 2, "Model::q", "Mesh" {
    Shading: T
    Properties70:  {
      P: "Lcl Translation", "Lcl Translation", "", "A",3,0,0
    }
  }
  Deformer: 3, "Deformer::s", "Skin" { }
  AnimationStack: 4, "AnimStack::take", "" { }
}
Connections:  {
  C: "OO",2,0
  C: "OO",1,2
  C: "OO",3,1
}
`;

test('ASCII FBX: a quad in centimetres, with its skin and animation reported', async () => {
  const converted = await importFbx(encode(ascii));
  const { min, max, losses } = packed(converted);
  near(min, [0.03, 0, 0], 1e-6);
  near(max, [0.04, 0.01, 0], 1e-6);
  assert.equal(corners(converted).length, 6);
  for (const element of ['deformers', 'animation', "model 'q'.skin"]) assert.ok(losses.some((l) => l.element === element), element);
});

test('malformed FBX is refused with a message, without large allocations', async () => {
  const good = binaryFbx(7400, scene());
  const refused = (bytes: Uint8Array, message: RegExp) => assert.rejects(importFbx(bytes), message);
  await refused(encode('not a model'), /not an FBX file/);
  await refused(good.subarray(0, good.length >> 1), /truncated|outside its parent/);
  await refused(binaryFbx(6100, scene()), /version 6100/);
  await refused(encode(ascii.slice(0, ascii.length - 90)), /truncated|closing|expected/);
  await refused(encode(ascii.replace('*12', '*99999999999')), /says 99999999999 values/);
  await refused(encode(`; FBX 7.4.0\n${'a: {'.repeat(100)}`), /deeper than 64/);
  // An array that claims 2^32 − 1 doubles, and one that inflates past what it claims.
  const huge = binaryFbx(7400, [rec('Objects', [], [rec('Vertices', [{ type: 'd', value: [1, 2, 3] }])])]);
  const at = Buffer.from(huge).indexOf('Vertices') + 'Vertices'.length + 1;
  const view = new DataView(huge.buffer);
  view.setUint32(at, 0xffffffff, true);
  await refused(huge, /more than limits\.bytes/);
  view.setUint32(at, 1, true);
  await refused(huge, /more than its 8 bytes/);
  const cycle = scene();
  cycle[2].children[0] = rec('C', [S('OO'), L(2), L(3)]);
  await refused(binaryFbx(7400, cycle), /parent cycle/);
  await refused(binaryFbx(7400, [rec('Objects')]), /no objects/);
  await assert.rejects(importFbx(good, { limits: { vertices: 2 } }), /limits\.vertices/);
  // A text file may not hold more values than an eighth of the byte limit.
  const dense = encode(`; FBX 7.4.0\na: ${'0,'.repeat(2000)}0\n`);
  await assert.rejects(importFbx(dense, { limits: { bytes: dense.length } }), /more than \d+ values/);
});

// ---------------------------------------------------------------------------
// USD

/** The same right triangle, Z up in centimetres, under translate · rotateZ 90° · scale 2, wound clockwise. */
const usda = `#usda 1.0
(
    metersPerUnit = 0.01
    upAxis = "Z"
)

def Xform "Top"
{
    double3 xformOp:translate = (10, 0, 0)
    quatf xformOp:orient = (0.70710677, 0, 0, 0.70710677)
    float3 xformOp:scale = (2, 2, 2)
    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:orient", "xformOp:scale"]

    def Mesh "Tri" (
        prepend apiSchemas = ["MaterialBindingAPI"]
    )
    {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 2, 1]
        uniform token orientation = "leftHanded"
        point3f[] points = [(0, 0, 0), (2, 0, 0), (0, 1, 0)]
        texCoord2f[] primvars:st = [(0, 0), (0, 0.25), (1, 0)] (
            interpolation = "faceVarying"
        )
        uniform token subdivisionScheme = "none"
        rel material:binding = </Top/Paint>
    }

    def Material "Paint"
    {
        token outputs:surface.connect = </Top/Paint/S.outputs:surface>
        def Shader "S"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.5, 0.25, 0.125)
            float inputs:metallic = 0.25
            float inputs:roughness = 0.75
            token[] requiredKeywords
            token outputs:surface
        }
    }
}
`;

test('usda: op order, orientation, axes, units, UVs and a preview surface', async () => {
  const converted = await importUsd(encode(usda));
  const { pack, min, max } = packed(converted);
  // Scale, then turn, then move: (x, y) → (10 − 2y, 2x); Z up (x, y, z) → (x, z, −y), centimetres.
  near(min, [0.08, 0, -0.04], 1e-6);
  near(max, [0.1, 0, 0], 1e-6);
  const c = corners(converted);
  // Clockwise 0,2,1 turned round: points 0, 1, 2, each keeping its own corner's UV, flipped.
  near(c.flatMap((v) => v.position), [0, 0, 0, 2, 0, 0, 0, 1, 0]);
  near(c.flatMap((v) => v.uv), [0, 1, 1, 1, 0, 0.75]);
  const paint = pack.toc.materials.find((m) => m.name === 'Paint')!;
  near(paint.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  near([paint.metallicFactor, paint.roughnessFactor], [0.25, 0.75]);
});

test('usda: an inverted op, a sheared product as two nodes, and what is not composed is reported', async () => {
  const layer = `#usda 1.0
def Xform "a" (
    prepend references = @other.usd@</a>
)
{
    double3 xformOp:translate:pivot = (1, 0, 0)
    float3 xformOp:scale = (2, 1, 1)
    float xformOp:rotateZ = 45
    uniform token[] xformOpOrder = ["xformOp:scale", "xformOp:rotateZ", "!invert!xformOp:translate:pivot"]
    def Mesh "m" {
        int[] faceVertexCounts = [3]
        int[] faceVertexIndices = [0, 1, 2]
        point3f[] points = [(1, 0, 0), (2, 0, 0), (1, 1, 0)]
    }
}
`;
  const converted = await importUsd(encode(layer));
  const { min, max, losses } = packed(converted);
  // scale · rotate 45° · (p − (1,0,0)), in centimetres (the default): (0,0) → 0, (1,0) → (√2, √½), (0,1) → (−√2, √½).
  near(min, [-Math.SQRT2 / 100, 0, 0], 1e-6);
  near(max, [Math.SQRT2 / 100, Math.SQRT1_2 / 100, 0], 1e-6);
  assert.ok(converted.input.nodes.length >= 4, 'one node for each op');
  assert.ok(losses.some((l) => l.element === '/a.references' && l.detail.includes('composition')));
});

test('malformed USD is refused with a message', async () => {
  const refused = (bytes: Uint8Array, message: RegExp) => assert.rejects(importUsd(bytes), message);
  await refused(encode('hello'), /not a usda file/);
  const dense = encode(`#usda 1.0\ndef "a" { int[] x = [${'0,'.repeat(2000)}0] }`);
  await assert.rejects(importUsd(dense, { limits: { bytes: dense.length } }), /more than \d+ values/);
  await refused(encode('PXR-USDC\0\0\0\0\0\0\0\0'), /usdc crate/);
  await refused(writeZip([{ name: 'a.usdc', bytes: encode('PXR-USDC\0\0\0\0') }]), /usdc crate/);
  await refused(encode(usda.slice(0, 400)), /truncated|unclosed/);
  await refused(writeZip([{ name: 'a.usda', bytes: encode(usda) }]).subarray(0, 200), /not a zip archive/);
  await refused(encode(`#usda 1.0\n${'def "a" {'.repeat(100)}`), /deeper than 64/);
  await refused(encode(`#usda 1.0\ndef "a" { int x = ${'['.repeat(100)} }`), /deeper than 64/);
  await refused(encode(usda.replace('[0, 2, 1]', '[0, 2, 9]')), /point 9/);
  await refused(encode(usda.replace('[3]', '[4000000000]')), /runs past/);
  // A texture whose file input connects to itself must end, not recurse.
  const loop = usda.replace('color3f inputs:diffuseColor = (0.5, 0.25, 0.125)', 'color3f inputs:diffuseColor.connect = </Top/T.outputs:rgb>')
    .replace('def Material "Paint"', `def Shader "T" { uniform token info:id = "UsdUVTexture"
        asset inputs:file.connect = </Top/T.outputs:rgb> }\n    def Material "Paint"`);
  await importUsd(encode(loop));
});

test('a property the converter does not read is named in the losses', async () => {
  const layer = usda.replace('uniform token subdivisionScheme = "none"', `uniform token subdivisionScheme = "none"
        float2[] primvars:extra = [(0, 0)]`).replace('float inputs:metallic = 0.25', `float inputs:metallic = 0.25
            float inputs:displacement = 1`);
  const elements = (await importUsd(encode(layer))).losses.map((l) => l.element);
  assert.ok(elements.includes('/Top/Tri.primvars:extra'), elements.join());
  assert.ok(elements.includes('/Top/Paint/S.inputs:displacement'), elements.join());
  const records = scene();
  records[1].children[0].children.push(rec('LayerElementHole', [I(0)]));
  records[1].children.push(rec('SelectionNode', [L(9), S('x\0\x01SelectionNode'), S('')]));
  const fbx = (await importFbx(binaryFbx(7400, records))).losses.map((l) => l.element);
  assert.ok(fbx.includes("geometry 'tri'.LayerElementHole") && fbx.includes('SelectionNode'), fbx.join());
});

test('two Rrs models in a row take each parent\'s own scaling out, not its adjusted one', async () => {
  const model = (id: number, scale: number, inherit: number): Rec => rec('Model', [L(id), S(`m${id}\0\x01Model`), S('Null')], [
    rec('Properties70', [], [P('Lcl Translation', 5, 0, 0), P('Lcl Scaling', scale, scale, scale), P('InheritType', inherit)]),
  ]);
  const { input } = await importFbx(binaryFbx(7400, [
    rec('Objects', [], [model(1, 2, 1), model(2, 3, 2), model(3, 1, 2), model(4, 1, 2)]),
    rec('Connections', [], [[2, 1], [3, 2], [4, 3]].map(([a, b]) => rec('C', [S('OO'), L(a), L(b)]))),
  ]));
  // World scales 2, 3, 1, 1: each child leaves out its parent's `Lcl Scaling`. The file is in centimetres.
  const local = input.nodes.filter((n) => n.name?.startsWith('m')).map((n) => (n.scale as number[])[0]);
  near(local, [2, 3 / 2, 1 / 3, 1], 1e-9);
});

// ---------------------------------------------------------------------------
// USDZ export

test('a static GLB written as USDZ is aligned, stored and reads back with the same bounds and materials', async () => {
  const source = exportGltf(fixture()).files[0].bytes;
  const { usdz, losses } = glbToUsdz(source);
  const entries = readZip(usdz);
  assert.equal(entries[0].name, 'scene.usda');
  for (const e of entries) assert.equal((e.bytes.byteOffset - usdz.byteOffset) % 64, 0, e.name);
  assert.ok(entries.some((e) => e.name.endsWith('.png')));
  assert.ok(losses.some((l) => l.element === 'cameras'));
  assert.ok(losses.some((l) => l.element === 'lights'));
  const back = packed(await importUsd(usdz));
  const original = buildPack([{ file: 'a.glb', bytes: source, authored: true }]);
  near(back.min, original.toc.models[0].boundsMin, 3e-4);
  near(back.max, original.toc.models[0].boundsMax, 3e-4);
  const oak = back.pack.toc.materials.find((m) => m.name === 'oak')!;
  near(oak.baseColorFactor, [0.5, 0.25, 0.125, 1]);
  near([oak.metallicFactor, oak.roughnessFactor], [0.25, 0.75]);
});

test('the USDZ writer refuses what is not a sound GLB', () => {
  const source = exportGltf(fixture()).files[0].bytes;
  assert.throws(() => glbToUsdz(encode('glTF')), /not a glTF 2.0 binary/);
  assert.throws(() => glbToUsdz(source.subarray(0, 100)), /truncated/);
  const json = (value: unknown): Uint8Array => {
    const text = encode(JSON.stringify(value).padEnd(400, ' '));
    const out = new Uint8Array(20 + text.length);
    const view = new DataView(out.buffer);
    [0x46546c67, 2, out.length, text.length, 0x4e4f534a].forEach((v, i) => view.setUint32(i * 4, v, true));
    out.set(text, 20);
    return out;
  };
  const scenes = [{ nodes: [0] }];
  assert.throws(() => glbToUsdz(json({ scenes, nodes: [{ children: [0] }] })), /cycle/);
  assert.throws(() => glbToUsdz(json({ scenes, nodes: 5 })), /missing|malformed/);
  const zeroStride = {
    scenes, nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    accessors: [{ bufferView: 0, componentType: 5126, count: 1e12, type: 'VEC3' }], bufferViews: [{ byteLength: 0, byteStride: 0 }],
  };
  assert.throws(() => glbToUsdz(json(zeroStride)), /runs past/);
});
