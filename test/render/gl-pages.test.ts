// Meshes that edits add on WebGL 2 go into pages of buffers (gl/edit-gl.ts, arena-pages.ts). The draws of every pass
// are followed through the call-recording context: each reads the attributes, the hook's stream and the element buffer
// of the page its mesh lies in.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { createFirstPersonLayer } from '../../src/first-person/index.ts';
import { createOutline } from '../../src/scene/editing.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import { strideOf } from '../../src/render/vertex-layout.ts';
import { HOOK_ATTRIBUTE_LOCATION } from '../../src/render/hook-core.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas, type FakeGl, type FakeObject } from '../gpu/fake-gl.ts';

const BEND: HookDesc = {
  name: 'bend', wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
  maxDisplacement: 1, castShadows: true, attributes: { bend: 'f32' },
};

/** A strip of `quads` quads: its index count, 6 × quads, tells its draws apart. */
function strip(name: string, quads: number, material: number, skinned = false, mutable = false, wobble = 0): MeshDesc {
  const n = 2 * (quads + 1);
  const positions = Array.from({ length: n }, (_, k) => [((k >> 1) + (k >> 1 === 1 ? wobble : 0)) / quads, k & 1, 0]).flat();
  const indices = Array.from({ length: quads }, (_, q) => [2 * q, 2 * q + 2, 2 * q + 1, 2 * q + 1, 2 * q + 2, 2 * q + 3]).flat();
  return buildMesh({
    name, positions, indices, mutable, wideIndices: n > 65535, uvs: Array.from({ length: n }, () => [0, 0]).flat(), material,
    attributes: [{ name: 'bend', size: 1, values: new Array(n).fill(wobble) }],
    ...(skinned ? { joints: new Array(4 * n).fill(0), weights: Array.from({ length: n }, () => [1, 0, 0, 0]).flat() } : {}),
  });
}

interface Pointer { buffer: FakeObject; offset: number }
interface Vao { element: FakeObject | null; readonly attributes: Map<number, Pointer>; readonly enabled: Set<number> }

/** Follows the vertex arrays' state through the calls, and checks each indexed draw against its mesh's page. */
function follow(fake: FakeGl, scene: GlRenderScene, meshOfCount: Map<number, number>) {
  const gl = fake.gl, vaos = new Map<unknown, Vao>(), drawn = new Set<string>();
  let vao: Vao | null = null, array: FakeObject | null = null, seen = 0;
  return {
    /** Meshes (content index) and whether each draw had the hook's stream, since the start. */
    drawn,
    check(): number {
      let draws = 0;
      for (const call of fake.calls.slice(seen)) {
        const [name, ...a] = call as [string, ...any[]];
        if (name === 'bindVertexArray') {
          if (a[0] === null) vao = null;
          else { vao = vaos.get(a[0]) ?? { element: null, attributes: new Map(), enabled: new Set() }; vaos.set(a[0], vao); }
        } else if (name === 'bindBuffer') {
          if (a[0] === gl.ARRAY_BUFFER) array = a[1];
          else if (a[0] === gl.ELEMENT_ARRAY_BUFFER && vao !== null) vao.element = a[1];
        } else if (name === 'enableVertexAttribArray') vao?.enabled.add(a[0]);
        else if (name === 'vertexAttribPointer') vao?.attributes.set(a[0], { buffer: array!, offset: a[5] });
        else if (name === 'vertexAttribIPointer') vao?.attributes.set(a[0], { buffer: array!, offset: a[4] });
        else if (name === 'drawElementsInstanced' || name === 'drawElements') {
          const [, count, type, offset] = a as number[], content = meshOfCount.get(count);
          if (content === undefined) continue;
          draws++;
          const g = scene.arena.geometry, mesh = scene.meshArena![content], row = scene.arena.firstGeometry[mesh];
          const vs = g.vertexSlot[row], is = g.indexSlot[row], base = g.baseVertex[row], where = `the draw of mesh ${content} (page slots ${vs}, ${is})`;
          const vertices = scene.vertexPages[vs]!, indices = scene.arena.indexBuffers[is]!;
          assert.equal(vao!.element, indices.handle, `${where}: the element buffer`);
          assert.equal(offset, g.firstIndex[row] * (type === gl.UNSIGNED_INT ? 4 : 2), `${where}: the first index`);
          const position = vao!.attributes.get(0)!, stride = strideOf((vs & 1) === 0 ? 'static' : 'skinned');
          assert.equal(position.buffer, vertices.handle, `${where}: the vertex buffer`);
          assert.equal(position.offset, base * stride, `${where}: the first vertex`);
          for (const location of vao!.enabled) {
            const p = vao!.attributes.get(location)!;
            assert.equal(p.buffer.deleted, false, `${where}: attribute ${location} reads a deleted buffer`);
            if (location < HOOK_ATTRIBUTE_LOCATION || location >= HOOK_ATTRIBUTE_LOCATION + 1) continue;
            const stream = scene.hookStreams[0].buffers[vs]!;
            assert.equal(p.buffer, stream.handle, `${where}: the hook's stream`);
            assert.equal(p.offset, base * scene.hookStreams[0].def.attributeStride, `${where}: the stream's first vertex`);
          }
          drawn.add(`${content}${vao!.enabled.has(HOOK_ATTRIBUTE_LOCATION) ? ' hooked' : ''}`);
        }
      }
      seen = fake.calls.length;
      return draws;
    },
  };
}

async function start(content: SceneContent) {
  const fake = createFakeGl({ extensions: ['EXT_color_buffer_float'] });
  const engine = await createEngine(new FakeCanvas(fake.gl, 64, 48).canvas, { backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, onError: (e) => { throw e; } });
  const scene = await engine.createScene(content, { editable: true, hooks: [BEND] });
  const camera = engine.createCamera();
  lookAt(camera, 0.5, 0.5, 6, 0.5, 0.5, 0);
  let now = 0;
  const frame = (): void => { engine.frame(scene, camera, now += 16); };
  const commit = async (stage: (e: ReturnType<Scene['edit']>) => void, check: () => unknown = () => {}) => {
    const edit = scene.edit();
    stage(edit);
    const done = edit.commit();
    for (let k = 0; k < 200 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
      await new Promise((r) => setImmediate(r));
      frame();
      check();
    }
    return done;
  };
  return { fake, engine, scene, frame, commit, internal: scene.internal as unknown as GlRenderScene };
}

const content = (): SceneContent => ({
  meshes: [strip('floor', 1, 0), strip('reed', 2, 1)],
  materials: [{ name: 'plain' }, { name: 'bent', hook: 'bend' }],
  statics: [{ mesh: 0 }, { mesh: 1, position: [0, 0, 1] }],
  lights: [{ kind: 'directional', direction: [0.2, -0.3, -1], color: [1, 1, 1], castShadows: true }],
}) as SceneContent;

const pageSizes = (s: GlRenderScene): number[] => [...s.vertexPages.slice(2), ...s.arena.indexBuffers.slice(2)].filter((b) => !!b).map((b) => b!.size);

test('webgl2: every pass draws a mesh from its own page, through added, replaced, updated and released meshes', async () => {
  const { fake, engine, scene, frame, commit, internal } = await start(content());
  await createFirstPersonLayer(scene, { visibility: 2, fovY: 0.8 });
  const outline = await createOutline(scene), set = outline.createSet({ color: [1, 0, 1], width: 2, occluded: 0.5 });
  engine.post.taa = true;
  frame();
  /** Bytes of the scene's vertex, index and hook stream buffers. */
  const geometry = (): number => [...internal.mem.owned].reduce((n, [o, e]) => n + (/^(vertices|indices|hook )/.test((o as { label?: string }).label ?? '') ? e.bytes : 0), 0);
  const baseline = geometry(), stats = engine.stats.bufferBytes;
  const counts = new Map<number, number>([[6, 0], [12, 1]]);
  const tracker = follow(fake, internal, counts);
  tracker.check();
  const copies = fake.named('copyBufferSubData').length;

  // Static and skinned, 16- and 32-bit indices, plain and hooked; `wide` is larger than a page's floor.
  const meshes = [strip('a', 3, 0), strip('b', 4, 1, false, true), strip('walker', 5, 0, true), strip('runner', 6, 1, true), strip('wide', 33000, 1), strip('c', 7, 1), strip('gun', 8, 1)];
  let first = -1;
  await commit((e) => { first = e.addMeshes(meshes, { group: 1 }); meshes.forEach((m, k) => counts.set(m.submeshes[0].indexCount, first + k)); }, () => tracker.check());
  assert.ok(engine.stats.bufferBytes >= stats + 512 * 1024, 'the pages are counted in engine.stats');
  const spawned = meshes.map((_, k) => scene.add(first + k, { position: [0, 0, -0.2 * k], ...(k === 6 ? { visibility: 2 } : {}) }));
  await outline.prepare();
  for (const h of spawned.slice(0, 6)) set.add(h);
  const move = (n: number): void => {
    for (let f = 0; f < n; f++) {
      spawned.forEach((h, k) => { if (h.alive) h.position.set(0.01 * f, 0, -0.2 * k); });
      frame();
      tracker.check();
    }
  };
  move(4);
  assert.deepEqual([...tracker.drawn].sort(), ['0', '1 hooked', ...meshes.map((m, k) => `${first + k}${[1, 3, 4, 5, 6].includes(k) ? ' hooked' : ''}`)].sort());
  assert.equal(engine.stats.lateCompiles, 0);
  const rows = meshes.map((_, k) => internal.arena.firstGeometry[internal.meshArena![first + k]]);
  assert.ok(new Set(rows.map((r) => internal.arena.geometry.vertexSlot[r])).size >= 3, 'the meshes lie in several pages');
  assert.equal(internal.arena.geometry.indexFormat[rows[4]], 1, '32-bit indices');
  assert.ok(pageSizes(internal).every((n) => n >= 256 * 1024), 'no page below the floor');
  const largest = Math.max(...meshes.map((m) => Math.max(m.vertices.byteLength, m.indices.byteLength)));
  assert.ok(pageSizes(internal).every((n) => n <= Math.max(largest + 4, 4 * 1024 * 1024)), `no page past the rule: ${pageSizes(internal)}`);

  // Replaced by meshes of other sizes, one of them in a new page, and vertices written in place.
  const bigger = strip('a', 9000, 0), updated = strip('b', 4, 1, false, true, 0.5);
  await commit((e) => { e.replaceMesh(first, bigger); }, () => tracker.check());
  counts.delete(18);
  counts.set(bigger.submeshes[0].indexCount, first);
  move(3);
  const before = fake.calls.length;
  await commit((e) => { e.updateMesh(first + 1, updated); }, () => tracker.check());
  const slot = internal.arena.geometry.vertexSlot[internal.arena.firstGeometry[internal.meshArena![first + 1]]];
  let bound: unknown = null;
  const written = new Set<unknown>();
  for (const c of fake.calls.slice(before)) {
    if (c[0] === 'bindBuffer' && c[1] === fake.gl.ARRAY_BUFFER) bound = c[2];
    if (c[0] === 'bufferSubData' && c[1] === fake.gl.ARRAY_BUFFER) written.add(bound);
  }
  assert.ok(written.has(internal.vertexPages[slot]!.handle), 'the vertices went into the mesh\'s page');
  assert.ok(written.has(internal.hookStreams[0].buffers[slot]!.handle), 'the attribute went into the stream beside it');
  move(3);

  // Released: no page is left, and the memory is back where it was.
  set.clear();
  for (const h of spawned) h.remove();
  await commit((e) => e.releaseGroup(1), () => tracker.check());
  move(3);
  assert.deepEqual(pageSizes(internal), [], 'no page left');
  assert.ok(internal.hookStreams[0].buffers.every((b, k) => k < 2 || !b), 'no stream of a page left');
  assert.equal(geometry(), baseline, 'the geometry memory of the scene before the edits');
  assert.equal(fake.named('copyBufferSubData').length, copies, 'nothing copied');
  assert.deepEqual(fake.misuse, []);
  engine.destroy();
});

test('webgl2: a second page costs a frame only the binding of its element buffer', async (t) => {
  /** The calls of one steady frame that draws two meshes, `filler` bytes of another placed between them. */
  async function calls(filler: number): Promise<{ total: number; element: number; pointers: number; pages: number }> {
    const { fake, engine, scene, frame, commit, internal } = await start(content());
    const meshes = [strip('a', 3, 0), strip('filler', filler, 0), strip('b', 4900, 0)];
    let first = -1;
    await commit((e) => { first = e.addMeshes(meshes); });
    scene.add(first);
    scene.add(first + 2, { position: [0, 1, 0] });
    for (let k = 0; k < 3; k++) frame();
    const from = fake.calls.length;
    frame();
    const last = fake.calls.slice(from), pages = internal.vertexPages.slice(2).filter((b) => !!b).length;
    engine.destroy();
    return {
      total: last.length, pages, element: last.filter((c) => c[0] === 'bindBuffer' && c[1] === fake.gl.ELEMENT_ARRAY_BUFFER).length,
      pointers: last.filter((c) => c[0] === 'vertexAttribPointer' || c[0] === 'vertexAttribIPointer').length,
    };
  }
  // With 100 quads before it `b` fits the first page's 256 KB; with 3,500 it does not.
  const one = await calls(100), two = await calls(3500);
  t.diagnostic(`one page: ${JSON.stringify(one)}; two pages: ${JSON.stringify(two)}`);
  assert.deepEqual([one.pages, two.pages], [1, 2]);
  assert.equal(two.pointers, one.pointers, 'the same pointers set');
  assert.ok(two.total - one.total <= 2 * two.element, `${two.total - one.total} calls more`);
});

test('webgl2: the pages of one edit go up a slice of budgetMs at a time', async () => {
  const { engine, frame, commit, internal } = await start(content());
  frame();
  // Ten meshes of 1.2 MB of vertices each, too large to share a page: some 1.5 ms of the GPU's process each to make and fill.
  const meshes = Array.from({ length: 10 }, (_, k) => strip(`m${k}`, 30000 + k, 0));
  const report = await commit((e) => { e.addMeshes(meshes); });
  assert.ok(report.slices >= 5, `${report.slices} slices for 30 MB of pages at 4 ms a slice`);
  assert.ok(internal.vertexPages.slice(2).filter((b) => !!b).length >= 5, 'several pages');
  engine.destroy();
});
