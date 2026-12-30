// encodeDraws (draw-list.ts) binds a row's vertex and index buffers by its slots (GeometryTable.vertexSlot,
// indexSlot): page 0 from DrawResources.vertexBuffers and indexBuffers, as a scene without SceneOptions.editable has
// only, and an editable scene's later arena pages from vertexPages, secondaryPages and indexPages (RFC 22). A buffer is
// bound again only when the slot changes.
import { PipelineTable } from '../../src/render/pipeline-table.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDrawList, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, type DrawResources } from '../../src/render/draw-list.ts';
import { encodeDraws } from '../../src/render/draw-list-webgpu.ts';
import { CUSTOM_VARIANT_FIRST } from '../../src/render/forward-variants.ts';
import { FEATURE_SECONDARY_UV } from '../../src/render/materials.ts';
import { mesh } from './teardown-scene.ts';
import { buildMeshArena, type GeometryTable } from '../../src/render/meshes.ts';

/** A table holding one pipeline. */
function oneTable(pipeline: number): PipelineTable {
  const t = new PipelineTable();
  t.set(pipeline, {} as GPURenderPipeline);
  return t;
}

const buffer = (label: string): GPUBuffer => ({ label }) as unknown as GPUBuffer;

/** Rows by (vertex slot, index slot), each row one triangle; `secondary` marks rows with a secondary UV set. */
function rows(slots: readonly [number, number][], secondary: readonly number[] = []): GeometryTable {
  const n = slots.length;
  const g: GeometryTable = {
    count: n, mesh: new Uint32Array(n), layout: new Uint8Array(n), indexFormat: new Uint8Array(n), firstIndex: new Uint32Array(n),
    indexCount: new Uint32Array(n).fill(3), baseVertex: new Int32Array(n), material: new Uint32Array(n), features: new Uint32Array(n),
    morph: new Uint8Array(n), vertexSlot: Uint16Array.from(slots, (s) => s[0]), indexSlot: Uint16Array.from(slots, (s) => s[1]),
  };
  slots.forEach(([v, i], r) => { g.layout[r] = v & 1; g.indexFormat[r] = i & 1; });
  for (const r of secondary) g.features[r] |= FEATURE_SECONDARY_UV;
  return g;
}

function encode(g: GeometryTable, resources: Partial<DrawResources>, pipeline = 0): string[] {
  const calls: string[] = [];
  const label = (b: unknown): string => (b as { label?: string } | undefined)?.label ?? String(b);
  const enc = {
    setBindGroup: () => {}, setPipeline: () => {},
    setVertexBuffer: (slot: number, b: GPUBuffer, offset = 0) => calls.push(`vertex ${slot} ${label(b)}` + (offset ? ` +${offset}` : '')),
    setIndexBuffer: (b: GPUBuffer, format: string) => calls.push(`index ${label(b)} ${format}`),
    drawIndexed: (_count: number, _instances: number, _first: number, base: number, _instance: number) => calls.push(base ? `draw ${base}` : 'draw'),
  } as unknown as GPURenderBundleEncoder;
  const list = createDrawList(g.count);
  for (let r = 0; r < g.count; r++) {
    const o = r * DRAW_FIELDS;
    list.data[o + D_PIPELINE] = pipeline; list.data[o + D_BIND_GROUP] = 0; list.data[o + D_GEOMETRY] = r;
    list.data[o + D_FIRST_INSTANCE] = 0; list.data[o + D_INSTANCE_COUNT] = 1;
  }
  list.count = g.count;
  encodeDraws(enc, list, 0, g.count, {
    pipelines: oneTable(pipeline), materialBindGroups: [{} as GPUBindGroup], frameBindGroup: {} as GPUBindGroup, drawBindGroup: {} as GPUBindGroup,
    morphDrawBindGroup: null, geometry: g, vertexBuffers: [buffer('static'), buffer('skinned'), buffer('static.uv1'), buffer('skinned.uv1')],
    indexBuffers: [buffer('u16'), buffer('u32')], ...resources,
  });
  return calls;
}

test('rows on page 0 bind the layout and index format buffers, once per change, as before pages', () => {
  assert.deepEqual(encode(rows([[0, 0], [0, 0], [1, 1], [0, 1]]), {}), [
    'vertex 0 static', 'index u16 uint16', 'draw', 'draw', 'vertex 0 skinned', 'index u32 uint32', 'draw', 'vertex 0 static', 'draw',
  ]);
});

test('rows on a later page bind that page\'s buffers, and its secondary UV stream', () => {
  const pages = {
    vertexPages: [null, null, buffer('static.p1'), buffer('skinned.p1')], secondaryPages: [null, null, buffer('static.uv1.p1'), null],
    indexPages: [null, null, buffer('u16.p1'), buffer('u32.p1')], secondaryUv: true,
  };
  assert.deepEqual(encode(rows([[0, 0], [2, 2], [2, 3], [0, 0]], [1, 3]), pages), [
    'vertex 0 static', 'index u16 uint16', 'draw',
    'vertex 0 static.p1', 'vertex 1 static.uv1.p1', 'index u16.p1 uint16', 'draw',
    'index u32.p1 uint32', 'draw',
    'vertex 0 static', 'vertex 1 static.uv1', 'index u16 uint16', 'draw',
  ]);
});

test('indexed draws split large base vertices across bindings and keep the secondary UV stream in step', () => {
  const g = rows([[0, 0], [0, 0], [0, 0], [0, 0], [1, 1], [0, 0]], [0, 1, 2, 4, 5]);
  g.baseVertex.set([65535, 65536, 65538, 131080, 131080, 12]);
  assert.deepEqual(encode(g, { secondaryUv: true }), [
    'vertex 0 static', 'vertex 1 static.uv1', 'index u16 uint16', 'draw 65535',
    'vertex 0 static +1572864', 'vertex 1 static.uv1 +524288', 'draw', 'draw 2',
    'vertex 0 static +3145728', 'draw 8',
    'vertex 0 skinned +4194304', 'vertex 1 skinned.uv1 +1048576', 'index u32 uint32', 'draw 8',
    'vertex 0 static', 'vertex 1 static.uv1', 'index u16 uint16', 'draw 12',
  ]);
});

test('a later page and its hook stream use the same vertex window with their own byte strides', () => {
  const g = rows([[2, 2], [2, 2], [2, 2]]);
  g.baseVertex.set([65536, 65537, 0]);
  assert.deepEqual(encode(g, {
    vertexPages: [null, null, buffer('static.p1')], indexPages: [null, null, buffer('u16.p1')],
    hookStreams: { customHook: Uint8Array.of(1), strides: [0, 12], byHook: [undefined, [null, null, buffer('hook.p1')]] },
  }, CUSTOM_VARIANT_FIRST), [
    'vertex 0 static.p1 +1572864', 'vertex 1 hook.p1 +786432', 'index u16.p1 uint16', 'draw', 'draw 1',
    'vertex 0 static.p1', 'vertex 1 hook.p1', 'draw',
  ]);
});

test('an empty index range cannot bind a vertex offset beyond the buffer', () => {
  const quad = mesh('quad', 'static', 0);
  const empty = { firstIndex: 6, indexCount: 0, material: 0, baseVertex: 65536 };
  const arena = buildMeshArena([{ ...quad, submeshes: [...quad.submeshes, empty] }], 1);
  assert.deepEqual(encode(arena.tables.geometry, {}), ['vertex 0 static', 'index u16 uint16', 'draw', 'draw']);
});
