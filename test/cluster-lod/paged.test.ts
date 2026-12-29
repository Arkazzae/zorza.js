import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClusterGroupStream, packClusterGroups } from '../../src/cluster-lod/index.ts';
import { meshIndices } from '../../src/cluster-lod/mesh.ts';
import { cutContains } from '../../src/core/cluster-lod.ts';
import { diffuseGiMeshes } from '../../src/gi/content.ts';
import { ClusterDraws } from '../../src/render/cluster-draws.ts';
import { seeded } from './meshes.ts';
import { budgetFor, exact, mesh, openEdges, packed, reader, rig, settle, triangles } from './paged-rig.ts';

const lod = mesh.clusterLod!, groupCount = lod.groups.length / 5, clusterCount = lod.clusters.length / 4;
const root = lod.clusters;

/**
 * Exhaustive cut of the fully resident mesh: a group is accepted where its error projects within the pixel error, or
 * where its replacements' pages, or a consumer's, have not arrived. Worked from the manifest and the delivered pages.
 */
function reference(distance: number, delivered: Set<number> | Uint8Array, data = lod): string[] {
  const g = data.groups, c = data.clusters, m = packed.manifest, H = packed.manifest.hierarchyChecksums.length;
  const pageOf = new Int32Array(clusterCount);
  m.pages.forEach((p, i) => { for (const k of p.clusters) pageOf[k] = i + H; });
  const eligible = delivered instanceof Uint8Array ? delivered : new Uint8Array(groupCount);
  for (let id = delivered instanceof Uint8Array ? -1 : groupCount - 1; id >= 0; id--) {
    let ok = true;
    for (let k = 0; k < clusterCount; k++) {
      if (c[4 * k + 1] === id && !(delivered as Set<number>).has(pageOf[k])) ok = false;
      if (c[4 * k] === id && c[4 * k + 1] >= 0 && !eligible[c[4 * k + 1]]) ok = false;
    }
    eligible[id] = +ok;
  }
  // The camera looks down −z at the origin.
  const factor = 1080 / (2 * Math.tan(rigFov / 2)), accepted = new Uint8Array(groupCount);
  for (let id = 0; id < groupCount; id++) {
    const i = 5 * id, near = distance - g[i + 2] - g[i + 3], side = Math.hypot(g[i], g[i + 1]) + g[i + 3];
    const small = near > rigNear && g[i + 4] * factor * Math.hypot(1, side / near) <= data.pixelError * near;
    accepted[id] = +(small || !eligible[id]);
  }
  const ids: number[] = [], pool = meshIndices(mesh);
  for (let i = 0; i < c.length; i += 4) {
    if (cutContains(c, i, accepted)) for (let j = c[i + 2]; j < c[i + 2] + c[i + 3]; j++) ids.push(pool[j]);
  }
  return triangles(mesh.vertices, ids);
}

let rigFov = 1, rigNear = 0.1;

test('late, missing, corrupt and reordered pages never open the surface, and each frame is the resident cut', async () => {
  const random = seeded(5), delivered = new Set<number>(), H = packed.manifest.hierarchyChecksums.length;
  packed.manifest.pages.forEach((p, i) => { if (p.clusters.some(k => root[4 * k + 1] < 0)) delivered.add(i + H); });
  const r = await rig({ maxInFlight: 8, budgetBytes: budgetFor(packed.manifest.pages.length, 8) });
  rigFov = r.camera.fovY;
  rigNear = r.camera.near;
  r.look(0, 0, 1.6);
  let faults = 0, frames = 0, partial = 0, committed = new Set(delivered);
  for (; frames < 400; frames++) {
    r.draw();
    const ids = r.drawn();
    assert.equal(openEdges(r.vertexBuffer, ids), 0, 'frame ' + frames);
    if (frames % 25 === 0 || frames < 40) assert.deepEqual(triangles(r.vertexBuffer, ids), reference(1.6, committed), 'frame ' + frames);
    r.stream.update();
    // Pages that arrived before this update are drawable from the next draw on.
    committed = new Set(delivered);
    const done = r.stream.settled;
    assert.ok(r.stream.poolBytes + r.stream.inFlightBytes <= budgetFor(packed.manifest.pages.length, 8));
    // Settle some reads out of order: a third late, a few missing, a few corrupt.
    const open = [...r.io.open].sort(() => random() - 0.5);
    for (const read of open) {
      const roll = random();
      if (roll < 0.33) continue;
      if (roll < 0.4) { faults++; read.reject(new Error('missing')); }
      else if (roll < 0.47) {
        const bad = packed.pages[read.page].slice();
        bad[bad.length >> 1] ^= 1;
        faults++;
        read.resolve(bad);
      } else if (roll < 0.5) { faults++; read.resolve(packed.pages[read.page].subarray(2)); }
      else { delivered.add(read.page); read.resolve(); }
    }
    await settle();
    if (!done) partial++;
    else if (frames > 60) break;
  }
  assert.ok(faults > 5 && partial > 5, `${faults} faults over ${partial} partial frames`);
  assert.equal(r.stream.failedReads, faults);
  assert.ok(r.stream.fallbackFrames > 0);
});

test('at zero error with every page resident the drawn triangles are the source mesh, bit for bit', async () => {
  const pack = packClusterGroups(exact, 8192);
  const r = await rig({ maxInFlight: 16 }, pack);
  r.look(0, 0, 3);
  for (let frame = 0; frame < 200; frame++) {
    r.draw();
    assert.equal(openEdges(r.vertexBuffer, r.drawn()), 0);
    r.stream.update();
    if (r.stream.settled && frame > 3) break;
    for (const read of [...r.io.open]) read.resolve();
    await settle();
  }
  r.draw();
  const source = meshIndices(exact).subarray(0, exact.submeshes[0].indexCount);
  assert.deepEqual(r.triangles(), triangles(exact.vertices, source));
  assert.equal(r.set.triangles, source.length / 3);
});

/** Draw, update and deliver everything until nothing more is asked for. */
async function converge(r: Awaited<ReturnType<typeof rig>>, frames = 150): Promise<void> {
  for (let frame = 0; frame < frames; frame++) {
    r.draw();
    if (frame % 4 === 0 || r.stream.uploadBytes) assert.equal(openEdges(r.vertexBuffer, r.drawn()), 0, 'frame ' + frame);
    r.stream.update();
    for (const read of [...r.io.open]) read.resolve();
    await settle();
  }
}

test('a budget far too small is refused before anything is read, with a number that holds every page', async () => {
  let reads = 0;
  const read = reader().read, pages = packed.manifest.pages.length;
  await assert.rejects(
    ClusterGroupStream.open(packed.manifest, (i, signal) => { reads++; return read(i, signal); }, { budgetBytes: 1 }),
    (e) => e instanceof RangeError && e.message.includes(`at least ${budgetFor(2)}; ${budgetFor(pages)} holds every page`),
  );
  assert.equal(reads, 0);
});

test('a tight budget holds, settles without churn, keeps the finest error nearest and evicts what goes unused', async () => {
  const pages = packed.manifest.pages.length, slots = Math.ceil(pages / 3), budget = budgetFor(slots);
  await assert.rejects(ClusterGroupStream.open(packed.manifest, reader().read, { budgetBytes: budgetFor(1) - 1 }), /budgetBytes must be at least/);
  const r = await rig({ budgetBytes: budget });
  assert.ok(r.stream.slotCount === slots && r.stream.poolBytes <= budget);
  r.look(0, 0, 1.15);
  await converge(r);
  assert.equal(r.stream.residentPages, slots);
  const near = r.set.triangles;
  const before = r.written.bytes;
  await converge(r, 60);
  assert.equal(r.written.bytes, before, 'a still camera over budget reads and uploads nothing more');
  assert.equal(r.io.open.length, 0);
  // The far side of the sphere: what was fine goes unused and gives its slots up.
  r.look(0, 0, -1.15);
  await converge(r);
  assert.ok(r.written.bytes > before);
  assert.ok(r.stream.evictedPages > 0);
  assert.ok(r.set.triangles > near / 2, `${r.set.triangles} against ${near}`);
  assert.ok(r.stream.residentBytes <= r.stream.poolBytes);
  // Back again, through slots that have been reused: the draws are still the exhaustive cut under the stream's table.
  r.look(0, 0, 1.15);
  await converge(r);
  r.draw();
  rigFov = r.camera.fovY;
  rigNear = r.camera.near;
  assert.deepEqual(r.triangles(), reference(1.15, r.stream.mesh.clusterLod!.residency!.eligible));
});

test('each update makes at most the upload cap resident and counts it, fallback frames and failed reads', async () => {
  const m = packed.manifest;
  const slot = Math.max(...m.pages.map(p => p.vertexCount)) * 24 + Math.max(...m.pages.map(p => p.indexCount)) * 4;
  await assert.rejects(rig({ uploadBytesPerFrame: slot - 1 }), /uploadBytesPerFrame/);
  const r = await rig({ uploadBytesPerFrame: slot, maxInFlight: 8 });
  r.look(0, 0, 1.3);
  r.draw();
  r.written.bytes = 0;
  let uploads = 0;
  for (let frame = 0; frame < 250; frame++) {
    r.stream.update();
    assert.ok(r.stream.uploadBytes <= slot);
    const before = r.written.bytes;
    r.draw();
    assert.equal(r.written.bytes - before, r.stream.uploadBytes, 'the renderer writes what the update counted');
    uploads += +(r.stream.uploadBytes > 0);
    for (const read of [...r.io.open]) read.resolve();
    await settle();
  }
  assert.ok(uploads > 3);
  assert.ok(r.stream.peakUploadBytes > 0 && r.stream.peakUploadBytes <= slot);
  assert.ok(r.stream.peakUpdateMs > 0);
  assert.ok(r.stream.fallbackFrames > 0);
  assert.ok(r.stream.settled);
});

test('a read nothing wants any more is cancelled, its bytes stay charged until it settles, and it can return', async () => {
  const r = await rig();
  r.look(0, 0, 1.3);
  r.draw();
  r.stream.update();
  const first = [...r.io.open], reading = first.length * packed.manifest.pageBytes;
  assert.ok(first.length >= 1 && first.length <= 4);
  assert.equal(r.stream.inFlightBytes, reading);
  r.look(0, 0, 1000);
  for (let frame = 0; frame < 40; frame++) {
    r.draw();
    r.stream.update();
  }
  assert.ok(first.every(read => read.signal.aborted));
  assert.equal(r.stream.inFlightBytes, reading);
  for (const read of first) read.reject(new Error('aborted'));
  await settle();
  assert.equal(r.stream.inFlightBytes, 0);
  assert.equal(r.stream.failedReads, 0);
  r.look(0, 0, 1.3);
  await converge(r);
  assert.ok(r.stream.settled);
});

test('a failed page is retried later, and destroy aborts what is in flight', async () => {
  const r = await rig({ maxInFlight: 1 });
  r.look(0, 0, 1.3);
  r.draw();
  r.stream.update();
  const page = r.io.open[0].page;
  r.io.open[0].reject(new Error('gone'));
  await settle();
  assert.equal(r.stream.failedReads, 1);
  assert.match(String(r.stream.lastError), /gone/);
  const asked: number[] = [];
  for (let frame = 0; frame < 30; frame++) {
    r.draw();
    r.stream.update();
    for (const read of [...r.io.open]) {
      asked.push(frame);
      if (read.page === page) { read.resolve(); frame = 30; break; }
      read.reject(new Error('gone'));
    }
    await settle();
  }
  assert.ok(asked.length > 0);
  r.draw();
  r.stream.update();
  const open = [...r.io.open];
  r.stream.destroy();
  assert.ok(open.every(read => read.signal.aborted));
});

test('the pool is written again where the arena moves it', async () => {
  const r = await rig({ maxInFlight: 8 });
  r.look(0, 0, 1.3);
  await converge(r, 60);
  r.draw();
  const before = r.triangles();
  r.written.bytes = 0;
  r.draw();
  assert.equal(r.written.bytes, 0);
  r.vertexBuffer.fill(0);
  r.indexBuffer.fill(0);
  (r.geometry.firstIndex as Uint32Array)[0] = 0;
  r.draw();
  assert.ok(r.written.bytes > 0);
  // Root slots are rewritten from the pool too, so the same cut comes back.
  assert.deepEqual(r.triangles().length, before.length);
  assert.equal(openEdges(r.vertexBuffer, r.drawn()), 0);
});

test('a scene edit that would place a paged mesh is refused', async () => {
  const r = await rig();
  const plan = { addMeshes: { first: 1, descs: [r.stream.mesh] }, replaceMeshes: [], updateMeshes: [], release: { meshes: [] } };
  assert.throws(() => new ClusterDraws([]).stage(plan as never), /createScene/);
});

test('packing and opening refuse bad input', async () => {
  const { manifest, pages } = packed;
  assert.throws(() => packClusterGroups(mesh, 4096), /page size/);
  assert.throws(() => packClusterGroups({ ...mesh, clusterLod: undefined }), /hierarchy/);
  assert.throws(() => packClusterGroups({ ...mesh, material: 'clay' } as typeof mesh), /named material/);
  assert.ok(pages.every(p => p.length <= manifest.pageBytes));
  const listed = manifest.pages.flatMap(p => p.clusters);
  assert.equal(new Set(listed).size, clusterCount);
  assert.equal(listed.length, clusterCount);
  const read = async (i: number) => pages[i], budgetBytes = budgetFor(manifest.pages.length);
  const open = (change: Partial<typeof manifest>, pageReader = read) =>
    ClusterGroupStream.open({ ...manifest, ...change }, pageReader, { budgetBytes });
  await assert.rejects(open({ pixelError: NaN }), /manifest/);
  await assert.rejects(open({ groupCount: 0 }), /manifest/);
  await assert.rejects(open({ pages: [{ ...manifest.pages[0], clusters: [clusterCount] }, ...manifest.pages.slice(1)] }), /page/);
  await assert.rejects(open({ pages: manifest.pages.slice(1) }), /cluster|page/i);
  await assert.rejects(open({}, async i => pages[i].subarray(1)), /Corrupt/);
  await assert.rejects(open({}, async i => { if (i) throw new Error('missing'); return pages[i]; }), /missing/);
  const stream = await open({});
  await assert.rejects(diffuseGiMeshes({ meshes: [stream.mesh], statics: [{ mesh: 0 }], materials: [{ name: 'clay' }] },
    { clusterProxy: false }), /fully loaded/);
});
