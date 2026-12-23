// FBX files written here from the public format description, for the tests of `zorzajs fbx`. Nothing is copied from a
// file of another program.

import { deflateSync } from 'node:zlib';

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

export type Prop = { type: string; value: number | string | number[] };
export interface Rec { name: string; props: Prop[]; children: Rec[] }
export const rec = (name: string, props: Prop[] = [], children: Rec[] = []): Rec => ({ name, props, children });
export const S = (value: string): Prop => ({ type: 'S', value });
export const I = (value: number): Prop => ({ type: 'I', value });
export const L = (value: number): Prop => ({ type: 'L', value });
export const D = (value: number): Prop => ({ type: 'D', value });
export const P = (name: string, ...values: number[]): Rec => rec('P', [S(name), S(''), S(''), S(''), ...values.map(D)]);

/** A binary FBX written from the format description, arrays of doubles zlib compressed. */
export function binaryFbx(version: number, records: Rec[]): Uint8Array {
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
export const scene = (): Rec[] => [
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

export const ascii = `; FBX 7.4.0 project file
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

