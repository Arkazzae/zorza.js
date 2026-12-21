// An independent structural check of a glTF 2.0 asset, written from the specification (§3.6 buffers and accessors,
// §3.7 meshes, §5 properties). It shares no code with the exporter or the packer.

import assert from 'node:assert/strict';

export interface Asset { json: any; buffer: Uint8Array }

export function readGlb(bytes: Uint8Array): Asset {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x46546c67, 'magic');
  assert.equal(view.getUint32(4, true), 2, 'version');
  assert.equal(view.getUint32(8, true), bytes.length, 'total length');
  const jsonLength = view.getUint32(12, true);
  assert.equal(view.getUint32(16, true), 0x4e4f534a, 'JSON chunk type');
  assert.equal(jsonLength % 4, 0, 'JSON chunk alignment');
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  let buffer: Uint8Array = new Uint8Array(0);
  const at = 20 + jsonLength;
  if (at < bytes.length) {
    const length = view.getUint32(at, true);
    assert.equal(view.getUint32(at + 4, true), 0x004e4942, 'BIN chunk type');
    assert.equal(length % 4, 0, 'BIN chunk alignment');
    assert.equal(at + 8 + length, bytes.length, 'BIN chunk ends the file');
    buffer = bytes.subarray(at + 8);
  }
  return { json, buffer };
}

const COMPONENTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const SIZES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };

export function readAccessor({ json, buffer }: Asset, index: number): number[] {
  const a = json.accessors[index];
  const view = json.bufferViews[a.bufferView];
  const size = SIZES[a.componentType], n = COMPONENTS[a.type];
  const data = new DataView(buffer.buffer, buffer.byteOffset + view.byteOffset, view.byteLength);
  const out: number[] = [];
  for (let i = 0; i < a.count * n; i++) {
    const at = (a.byteOffset ?? 0) + i * size;
    out.push(a.componentType === 5126 ? data.getFloat32(at, true) : size === 4 ? data.getUint32(at, true)
      : size === 2 ? data.getUint16(at, true) : data.getUint8(at));
  }
  return out;
}

export function validate(asset: Asset): void {
  const { json, buffer } = asset;
  assert.equal(json.asset.version, '2.0');
  const index = (i: unknown, list: unknown[] | undefined, what: string): void => {
    assert.ok(Number.isInteger(i) && (i as number) >= 0 && (i as number) < (list?.length ?? 0), `${what}: index ${String(i)} out of range`);
  };
  for (const [key, value] of Object.entries(json)) if (Array.isArray(value)) assert.ok(value.length > 0, `${key} is empty`);
  if (json.buffers) assert.ok(json.buffers[0].byteLength <= buffer.length, 'buffer length');
  for (const v of json.bufferViews ?? []) {
    index(v.buffer, json.buffers, 'bufferView.buffer');
    assert.ok(v.byteLength > 0 && v.byteOffset >= 0 && v.byteOffset + v.byteLength <= json.buffers[0].byteLength, 'bufferView range');
  }
  for (const [i, a] of (json.accessors ?? []).entries()) {
    index(a.bufferView, json.bufferViews, 'accessor.bufferView');
    const view = json.bufferViews[a.bufferView], size = SIZES[a.componentType], n = COMPONENTS[a.type];
    assert.ok(size && n && a.count > 0, `accessor ${i} type`);
    assert.equal(((a.byteOffset ?? 0) + view.byteOffset) % size, 0, `accessor ${i} alignment`);
    assert.ok((a.byteOffset ?? 0) + a.count * n * size <= view.byteLength, `accessor ${i} overruns its view`);
    const values = readAccessor(asset, i);
    assert.ok(values.every(Number.isFinite), `accessor ${i} finite`);
    for (const [key, pick] of [['min', Math.min], ['max', Math.max]] as const) {
      if (a[key] === undefined) continue;
      for (let c = 0; c < n; c++) assert.equal(a[key][c], pick(...values.filter((_, k) => k % n === c)), `accessor ${i} ${key}[${c}]`);
    }
  }
  for (const mesh of json.meshes ?? []) {
    for (const p of mesh.primitives) {
      const position = json.accessors[p.attributes.POSITION];
      assert.ok(position.min && position.max, 'POSITION has min and max');
      for (const [name, at] of Object.entries(p.attributes)) {
        index(at, json.accessors, name);
        const a = json.accessors[at as number];
        assert.equal(a.count, position.count, `${name} count`);
        const view = json.bufferViews[a.bufferView];
        assert.equal(view.target, 34962, `${name} view target`);
        assert.equal((SIZES[a.componentType] * COMPONENTS[a.type]) % 4, 0, `${name} element stride`);
        const values = readAccessor(asset, at as number);
        if (name === 'NORMAL' || name === 'TANGENT') {
          for (let i = 0; i < values.length; i += COMPONENTS[a.type]) {
            assert.ok(Math.abs(Math.hypot(values[i], values[i + 1], values[i + 2]) - 1) < 1e-4, `${name} is unit`);
            if (name === 'TANGENT') assert.ok(Math.abs(values[i + 3]) === 1, 'tangent sign');
          }
        }
      }
      index(p.indices, json.accessors, 'indices');
      const a = json.accessors[p.indices];
      assert.equal(a.type, 'SCALAR');
      assert.ok([5121, 5123, 5125].includes(a.componentType), 'index component type');
      assert.equal(json.bufferViews[a.bufferView].target, 34963);
      assert.equal(a.count % 3, 0);
      const restart = 2 ** (8 * SIZES[a.componentType]) - 1;
      assert.ok(readAccessor(asset, p.indices).every((v) => v < position.count && v !== restart), 'indices in range');
      index(p.material, json.materials, 'material');
    }
  }
  const childOf = new Set<number>();
  for (const [i, node] of (json.nodes ?? []).entries()) {
    for (const c of node.children ?? []) {
      index(c, json.nodes, 'child');
      assert.ok(!childOf.has(c) && c !== i, 'one parent each');
      childOf.add(c);
    }
    if (node.mesh !== undefined) index(node.mesh, json.meshes, 'node.mesh');
    if (node.camera !== undefined) index(node.camera, json.cameras, 'node.camera');
    if (node.rotation) assert.ok(Math.abs(Math.hypot(...(node.rotation as number[])) - 1) < 1e-6, 'unit quaternion');
    const light = node.extensions?.KHR_lights_punctual;
    if (light) index(light.light, json.extensions.KHR_lights_punctual.lights, 'light');
  }
  for (const root of json.scenes[json.scene].nodes ?? []) assert.ok(!childOf.has(root), 'a root has no parent');
  for (const t of json.textures ?? []) {
    index(t.source ?? t.extensions.EXT_texture_webp.source, json.images, 'texture.source');
    index(t.sampler, json.samplers, 'texture.sampler');
  }
  const walk = (value: any, key: string): void => {
    if (value === null) assert.fail(`${key} is null`);
    if (typeof value !== 'object') return;
    if (/Texture$/.test(key)) index(value.index, json.textures, key);
    for (const [k, v] of Object.entries(value)) walk(v, k);
  };
  walk(json.materials ?? [], 'materials');
  const declared = (value: any): void => {
    if (typeof value !== 'object' || value === null) return;
    for (const [k, v] of Object.entries(value)) {
      if (k === 'extensions') for (const name of Object.keys(v as object)) assert.ok(json.extensionsUsed?.includes(name), `${name} is in extensionsUsed`);
      declared(v);
    }
  };
  declared(json);
  for (const name of json.extensionsRequired ?? []) assert.ok(json.extensionsUsed.includes(name), 'required is used');
  for (const l of json.extensions?.KHR_lights_punctual?.lights ?? []) {
    assert.ok(l.color.every((c: number) => c >= 0 && c <= 1) && l.intensity >= 0, 'light values');
    if (l.spot) assert.ok(l.spot.innerConeAngle >= 0 && l.spot.innerConeAngle < l.spot.outerConeAngle && l.spot.outerConeAngle <= Math.PI / 2);
  }
  for (const m of json.materials ?? []) {
    assert.ok((m.emissiveFactor ?? []).every((c: number) => c >= 0 && c <= 1), 'emissive factor');
    if (m.alphaCutoff !== undefined) assert.equal(m.alphaMode, 'MASK');
  }
}
