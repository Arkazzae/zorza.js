// The geometry behind the Draco reference vectors (draco-vectors.ts): meshes from
// src/asset/primitives.ts and irregular ones built here. The script that made the
// vectors imports this file, so the tests compare the decoded streams with the
// very input the encoder was given.
import { capsule, cylinder, icosahedron, sphere, torus, torusKnot, box } from '../../src/asset/primitives.ts';

export type DracoKind = 'POSITION' | 'NORMAL' | 'TEX_COORD' | 'COLOR' | 'GENERIC';
export type DracoValueType = 'f32' | 'u8' | 'u16' | 'i16' | 'u32' | 'i8' | 'i32';

export interface DracoAttributeSpec {
  /** The glTF attribute it stands for. */
  name: string;
  /** The encoder's attribute type. */
  kind: DracoKind;
  type: DracoValueType;
  components: number;
  values: ArrayLike<number>;
  normalized?: boolean;
  /** Quantization bits the encoder was given; absent or 0: none (floats are then stored as they are). */
  bits?: number;
}

export interface DracoMeshSpec {
  name: string;
  indices: ArrayLike<number>;
  attributes: DracoAttributeSpec[];
  /** The encoder was given file and attribute metadata. */
  metadata?: boolean;
}

function standard(name: string, g: { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint32Array }): DracoMeshSpec {
  return {
    name,
    indices: g.indices,
    attributes: [
      { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: g.positions, bits: 14 },
      { name: 'NORMAL', kind: 'NORMAL', type: 'f32', components: 3, values: g.normals, bits: 10 },
      { name: 'TEXCOORD_0', kind: 'TEX_COORD', type: 'f32', components: 2, values: g.uvs, bits: 12 },
    ],
  };
}

/** A copy of `spec` with other quantization bits for the named attributes (0: none). */
export function withBits(spec: DracoMeshSpec, bits: Record<string, number>, name: string): DracoMeshSpec {
  return { ...spec, name, attributes: spec.attributes.map((a) => (a.name in bits ? { ...a, bits: bits[a.name] } : a)) };
}

export function dracoMeshes(): Record<string, DracoMeshSpec> {
  const out: Record<string, DracoMeshSpec> = {};
  out.sphere = standard('sphere', sphere(1, 16, 12));
  out.torus = standard('torus', torus(1, 0.4, 12, 24));
  out.box = standard('box', box(1, 1, 1, 2, 2, 2));
  out.knot = standard('knot', torusKnot(1, 0.4, 64, 8));
  out.cylinder = standard('cylinder', cylinder(0.5, 0.5, 2, 12, 4));
  out.capsule = standard('capsule', capsule(0.5, 1, 4, 10, 2));
  out.icosa = standard('icosa', icosahedron(1, 2));
  {
    const [position, normal, uv] = out.cylinder.attributes;
    // POSITION added last: from speed 3 up the decoders keep that order, so the first one follows seams of its own.
    out.reordered = { name: 'reordered', indices: out.cylinder.indices, attributes: [normal, uv, position] };
    // Integer positions (int16, written by the integer encoder), which the texture coordinate and normal predictions read.
    const integers = Array.from(position.values, (v) => Math.round(v * 10000));
    out.integer = {
      name: 'integer', indices: out.cylinder.indices,
      attributes: [{ name: 'POSITION', kind: 'POSITION', type: 'i16', components: 3, values: integers }, normal, uv],
    };
  }

  // An eight-sided prism whose three per-corner attributes split along different edges: flat sides (normal creases on
  // the eight vertical edges), a UV seam down the middle of one side, and a colour change around a horizontal ring.
  {
    const columns = 16, rings = 4;
    const at = (c: number): [number, number] => {
      const k = Math.floor(c / 2) % 8, a = (k / 8) * Math.PI * 2, b = (((k + 1) % 8) / 8) * Math.PI * 2;
      return c % 2 === 0 ? [Math.cos(a), Math.sin(a)] : [(Math.cos(a) + Math.cos(b)) / 2, (Math.sin(a) + Math.sin(b)) / 2];
    };
    const pos: number[] = [], nrm: number[] = [], uv: number[] = [], col: number[] = [], idx: number[] = [];
    const ids = new Map<string, number>();
    const vert = (c: number, r: number, face: number, u: number, band: number): number => {
      const key = `${c % columns},${r},${face},${u},${band}`;
      let k = ids.get(key);
      if (k === undefined) {
        k = pos.length / 3;
        ids.set(key, k);
        const [x, z] = at(c % columns);
        const mid = ((face + 0.5) / 8) * Math.PI * 2;
        pos.push(x, r * 0.5, z);
        nrm.push(Math.cos(mid), 0, Math.sin(mid));
        uv.push(u, r / (rings - 1));
        col.push(...(band === 0 ? [230, 40, 40, 255] : [40, 60, 220, 255]));
      }
      return k;
    };
    for (let c = 0; c < columns; c++) {
      const face = Math.floor(c / 2);
      // u runs around from the middle of side 0, where it wraps from 1 back to 0.
      const uLeft = c === 0 ? 15 / 16 : (c - 1) / 16, uRight = c === 0 ? 1 : c / 16;
      for (let r = 0; r + 1 < rings; r++) {
        const band = r < 2 ? 0 : 1;
        const a = vert(c, r, face, uLeft, band), b = vert(c + 1, r, face, uRight, band);
        const d = vert(c, r + 1, face, uLeft, band), e = vert(c + 1, r + 1, face, uRight, band);
        idx.push(a, d, e, a, e, b);
      }
    }
    out.creased = {
      name: 'creased', indices: idx, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 14 },
        { name: 'TEXCOORD_0', kind: 'TEX_COORD', type: 'f32', components: 2, values: uv, bits: 12 },
        { name: 'NORMAL', kind: 'NORMAL', type: 'f32', components: 3, values: nrm, bits: 10 },
        { name: 'COLOR_0', kind: 'COLOR', type: 'u8', components: 4, values: col, normalized: true },
      ],
    };
    const [position, ...rest] = out.creased.attributes;
    out.creasedLast = { name: 'creasedLast', indices: idx, attributes: [...rest, position] };
  }

  // The box with int8 and uint32 attributes, the two integer data types no other mesh has.
  {
    const n = out.box.attributes[0].values.length / 3;
    out.typed = {
      name: 'typed', indices: out.box.indices, attributes: [
        out.box.attributes[0],
        { name: '_SIGNED', kind: 'GENERIC', type: 'i8', components: 2, values: Array.from({ length: n * 2 }, (_, i) => ((i * 37) % 255) - 127) },
        { name: '_WIDE', kind: 'GENERIC', type: 'u32', components: 1, values: Array.from({ length: n }, (_, i) => 1_000_000_007 + i * 65_537) },
      ],
    };
  }

  // Triangles spanning the int16 box: two corners at the ends of a long diagonal, the third at another corner. Every
  // value is under 2^15, yet cx_norm2 · pn_norm2 in the texture coordinate prediction passes 2^64.
  {
    const m = 32767;
    const corners = [[-m, -m, -m], [m, -m, -m], [m, m, -m], [-m, m, -m], [-m, -m, m], [m, -m, m], [m, m, m], [-m, m, m]];
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    let k = 0;
    for (const [a, b] of [[0, 6], [1, 7], [2, 4], [3, 5]]) {
      for (let t = 0; t < 8; t++) {
        if (t === a || t === b) continue;
        for (const c of [corners[a], corners[b], corners[t]]) {
          pos.push(...c);
          uv.push(((k * 37) % 97) / 97, ((k * 53) % 89) / 89);
          k++;
        }
        idx.push(k - 1, k - 3, k - 2);
      }
    }
    out.giant = {
      name: 'giant', indices: idx, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'i16', components: 3, values: pos },
        { name: 'TEXCOORD_0', kind: 'TEX_COORD', type: 'f32', components: 2, values: uv, bits: 12 },
      ],
    };
  }

  // A welded torus (no repeated seam vertices): a closed surface of genus 1, 1,280 triangles.
  {
    const R = 1, r = 0.4, nu = 40, nv = 16;
    const pos: number[] = [], nrm: number[] = [], idx: number[] = [];
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const u = (i / nu) * Math.PI * 2, v = (j / nv) * Math.PI * 2;
        pos.push((R + r * Math.cos(v)) * Math.cos(u), r * Math.sin(v), (R + r * Math.cos(v)) * Math.sin(u));
        nrm.push(Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u));
      }
    }
    for (let i = 0; i < nu; i++) {
      for (let j = 0; j < nv; j++) {
        const a = i * nv + j, b = ((i + 1) % nu) * nv + j, c = ((i + 1) % nu) * nv + ((j + 1) % nv), d = i * nv + ((j + 1) % nv);
        idx.push(a, b, c, a, c, d);
      }
    }
    out.ring = {
      name: 'ring', indices: idx, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 14 },
        { name: 'NORMAL', kind: 'NORMAL', type: 'f32', components: 3, values: nrm, bits: 10 },
      ],
    };
  }

  // A grid with a square hole in the middle and a UV seam down one column: open boundaries inside and out.
  {
    const n = 10;
    const pos: number[] = [], uv: number[] = [], idx: number[] = [];
    const id = new Map<string, number>();
    const vert = (i: number, j: number, seam: boolean): number => {
      const key = `${i},${j},${seam}`;
      let k = id.get(key);
      if (k === undefined) {
        k = pos.length / 3;
        id.set(key, k);
        pos.push(i / n - 0.5, Math.sin(i * 0.7) * Math.cos(j * 0.5) * 0.1, j / n - 0.5);
        uv.push(seam ? 1 : i / n, j / n);
      }
      return k;
    };
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        if (i >= 4 && i < 6 && j >= 4 && j < 6) continue;
        const seam = i === 6; // the column right of the seam takes its own copy of the shared vertices
        const a = vert(i, j, false), b = vert(i + 1, j, false), c = vert(i + 1, j + 1, false), d = vert(i, j + 1, false);
        const a2 = seam ? vert(i, j, true) : a, d2 = seam ? vert(i, j + 1, true) : d;
        idx.push(a2, b, c, a2, c, d2);
      }
    }
    out.holed = {
      name: 'holed', indices: idx, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 12 },
        { name: 'TEXCOORD_0', kind: 'TEX_COORD', type: 'f32', components: 2, values: uv, bits: 10 },
      ],
    };
  }

  // Non-manifold: three triangles on one edge, a bow-tie vertex, and a strip.
  out.nonmanifold = {
    name: 'nonmanifold',
    indices: [0, 1, 2, 1, 0, 3, 0, 1, 4, 1, 5, 6, 5, 7, 6, 7, 8, 9, 8, 10, 9],
    attributes: [{
      name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, bits: 11,
      values: [0, 0, 0, 1, 0, 0, 0.5, 1, 0, 0.5, -1, 0, 0.5, 0, 1, 2, 1, 0, 2, -1, 0, 3, 0, 0, 3, 1, 0.5, 4, 0, 0.2, 4, 1, 0.7],
    }],
  };

  // Degenerate triangles inside a grid (a repeated index, or three collinear points), at 8-bit positions.
  {
    const n = 6;
    const pos: number[] = [], idx: number[] = [];
    for (let i = 0; i <= n; i++) for (let j = 0; j <= n; j++) pos.push(i, (i * j) % 3, j);
    for (let i = 0; i < n; i++) {
      for (let j = 0; j < n; j++) {
        const a = i * (n + 1) + j, b = a + n + 1, c = b + 1, d = a + 1;
        if ((i + j) % 5 === 0) idx.push(a, a, c, a, c, d);
        else if ((i + j) % 7 === 0) idx.push(a, b, b, a, c, d);
        else idx.push(a, b, c, a, c, d);
      }
    }
    const k = (n + 1) * (n + 1);
    pos.push(10, 0, 0, 11, 0, 0, 12, 0, 0);
    idx.push(k, k + 1, k + 2);
    out.degenerate = {
      name: 'degenerate', indices: idx,
      attributes: [{ name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 8 }],
    };
  }

  // Skinned: a cylinder with 8-bit joints, quantized weights, 16-bit joints and an 8-bit normalized colour.
  {
    const g = cylinder(0.3, 0.3, 2, 8, 6);
    const n = g.positions.length / 3;
    const j8: number[] = [], j16: number[] = [], w: number[] = [], col: number[] = [];
    for (let i = 0; i < n; i++) {
      const y = g.positions[i * 3 + 1] + 1;
      const k = Math.min(Math.floor(y * 1.5), 2), f = y * 1.5 - k;
      j8.push(k, k + 1, 0, 0);
      j16.push(k * 300, k * 300 + 7, 0, 1000);
      w.push(1 - f, f, 0, 0);
      col.push(Math.round(g.normals[i * 3] * 127 + 128), Math.round(y * 127), 200, 255);
    }
    out.skinned = {
      name: 'skinned', indices: g.indices, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: g.positions, bits: 14 },
        { name: 'NORMAL', kind: 'NORMAL', type: 'f32', components: 3, values: g.normals, bits: 10 },
        { name: 'JOINTS_0', kind: 'GENERIC', type: 'u8', components: 4, values: j8 },
        { name: 'WEIGHTS_0', kind: 'GENERIC', type: 'f32', components: 4, values: w, bits: 8 },
        { name: '_JOINTS16', kind: 'GENERIC', type: 'u16', components: 4, values: j16 },
        { name: 'COLOR_0', kind: 'COLOR', type: 'u8', components: 4, values: col, normalized: true },
      ],
    };
  }

  // A long strip of 65,600 points: indices past 16 bits.
  {
    const n = 32800;
    const pos: number[] = [], idx: number[] = [];
    for (let i = 0; i < n; i++) pos.push(i * 0.002, Math.sin(i * 0.01) * 0.02, 0, i * 0.002, 0.05, 0.01);
    for (let i = 0; i + 1 < n; i++) {
      const a = 2 * i;
      idx.push(a, a + 2, a + 1, a + 1, a + 2, a + 3);
    }
    out.strip = {
      name: 'strip', indices: idx,
      attributes: [{ name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 16 }],
    };
  }

  // 90 separate triangles: 270 points (16-bit sequential indices) and nothing shared.
  {
    const pos: number[] = [], idx: number[] = [];
    for (let t = 0; t < 90; t++) {
      const x = (t % 10) * 0.3, z = Math.floor(t / 10) * 0.3, y = Math.sin(t) * 0.1;
      pos.push(x, y, z, x + 0.2, y, z + 0.05, x + 0.05, y + 0.1, z + 0.2);
      idx.push(3 * t, 3 * t + 1, 3 * t + 2);
    }
    out.scatter = {
      name: 'scatter', indices: idx,
      attributes: [{ name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: pos, bits: 10 }],
    };
  }

  // Integers far from their neighbours: corrections of many bits.
  {
    const g = sphere(1, 8, 6);
    const n = g.positions.length / 3;
    let seed = 11;
    const rand = () => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) / 2 ** 32);
    const noise: number[] = [];
    for (let i = 0; i < n; i++) noise.push(Math.floor(rand() * 2 ** 24), Math.floor(rand() * 2 ** 12));
    out.noise = {
      name: 'noise', indices: g.indices, attributes: [
        { name: 'POSITION', kind: 'POSITION', type: 'f32', components: 3, values: g.positions, bits: 14 },
        { name: '_NOISE', kind: 'GENERIC', type: 'i32', components: 2, values: noise },
      ],
    };
  }
  return out;
}
