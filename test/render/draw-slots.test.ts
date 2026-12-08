// encodeDraws (draw-list.ts) binds a row's vertex and index buffers by its slots (GeometryTable.vertexSlot,
// indexSlot): page 0 from DrawResources.vertexBuffers and indexBuffers, as a scene without SceneOptions.editable has
// only, and an editable scene's later arena pages from vertexPages, secondaryPages and indexPages (RFC 22). A buffer is
// bound again only when the slot changes.
import { PipelineTable } from '../../src/render/pipeline-table.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createDrawList, DRAW_FIELDS, D_BIND_GROUP, D_FIRST_INSTANCE, D_GEOMETRY, D_INSTANCE_COUNT, D_PIPELINE, type DrawResources } from '../../src/render/draw-list.ts';
import { encodeDraws } from '../../src/render/draw-list-webgpu.ts';
import { FEATURE_SECONDARY_UV } from '../../src/render/materials.ts';
import type { GeometryTable } from '../../src/render/meshes.ts';

/** A table holding one pipeline at variant 0. */
function oneTable(): PipelineTable {
  const t = new PipelineTable();
  t.set(0, {} as GPURenderPipeline);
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

function encode(g: GeometryTable, resources: Partial<DrawResources>): string[] {
  const calls: string[] = [];
  const label = (b: unknown): string => (b as { label?: string } | undefined)?.label ?? String(b);
  const enc = {
    setBindGroup: () => {}, setPipeline: () => {},
    setVertexBuffer: (slot: number, b: GPUBuffer) => calls.push(`vertex ${slot} ${label(b)}`),
    setIndexBuffer: (b: GPUBuffer, format: string) => calls.push(`index ${label(b)} ${format}`),
    drawIndexed: (_count: number, _instances: number, _first: number, _base: number, _instance: number) => calls.push('draw'),
  } as unknown as GPURenderBundleEncoder;
  const list = createDrawList(g.count);
  for (let r = 0; r < g.count; r++) {
    const o = r * DRAW_FIELDS;
    list.data[o + D_PIPELINE] = 0; list.data[o + D_BIND_GROUP] = 0; list.data[o + D_GEOMETRY] = r;
    list.data[o + D_FIRST_INSTANCE] = 0; list.data[o + D_INSTANCE_COUNT] = 1;
  }
  list.count = g.count;
  encodeDraws(enc, list, 0, g.count, {
    pipelines: oneTable(), materialBindGroups: [{} as GPUBindGroup], frameBindGroup: {} as GPUBindGroup, drawBindGroup: {} as GPUBindGroup,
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
