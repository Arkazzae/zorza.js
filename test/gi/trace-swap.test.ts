// The swap, rehearsed: every DiffuseRayQuery call is answered by a ProbeRayQuery on the tracing core, and the other
// GI tests run on those answers. They hold the solver to its own rules, among them that cached and fresh solves agree
// bit for bit, which needs the core's replay to reproduce its trace exactly. frame-allocations.test.ts is left out:
// the stand-in allocates.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { after, test } from 'node:test';
import { DiffuseRayQuery, type DiffuseMesh } from '../../src/gi/geometry.ts';
import { ProbeRayQuery, ProbeScene } from '../../src/gi/trace/probe.ts';

const scenes = new WeakMap<readonly DiffuseMesh[], { scene: ProbeScene; meshes: DiffuseMesh[] }>();
const standIns = new WeakMap<DiffuseRayQuery, { query: ProbeRayQuery; scene: ProbeScene; prepared: boolean }>();
let calls = 0;

function sceneFor(meshes: readonly DiffuseMesh[]): ProbeScene {
  let entry = scenes.get(meshes);
  if (entry === undefined || entry.meshes.length !== meshes.length || entry.meshes.some((mesh, i) => mesh !== meshes[i])) {
    entry = { scene: new ProbeScene(meshes), meshes: [...meshes] };
    scenes.set(meshes, entry);
  }
  entry.scene.sync();
  return entry.scene;
}

function standInFor(query: DiffuseRayQuery, meshes: readonly DiffuseMesh[], prepared: boolean): ProbeRayQuery {
  const scene = sceneFor(meshes);
  let entry = standIns.get(query);
  if (entry === undefined || entry.scene !== scene || (prepared && !entry.prepared)) {
    entry = { query: new ProbeRayQuery(scene, prepared ? meshes.length : 0), scene, prepared: prepared || entry?.prepared === true };
    standIns.set(query, entry);
  }
  return entry.query;
}

function copy(to: DiffuseRayQuery, from: ProbeRayQuery): void {
  to.distance = from.distance; to.triangle = from.triangle; to.mesh = from.mesh; to.front = from.front; to.rounded = from.rounded;
  to.originOffset.set(from.originOffset);
}

const proto = DiffuseRayQuery.prototype;
const original = { prepare: proto.preparePrimary, trace: proto.trace, replay: proto.replay };
proto.preparePrimary = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array): void {
  standInFor(this, meshes, true).preparePrimary(meshes, ray);
};
proto.trace = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array, any: boolean): boolean {
  calls++;
  const query = standInFor(this, meshes, false), hit = query.trace(meshes, ray, any);
  copy(this, query);
  return hit;
};
proto.replay = function (this: DiffuseRayQuery, meshes: readonly DiffuseMesh[], ray: Float64Array, mesh: number, triangle: number, front: boolean, rounded: boolean): void {
  const query = standInFor(this, meshes, true);
  query.replay(meshes, ray, mesh, triangle, front, rounded);
  copy(this, query);
};
after(() => {
  proto.preparePrimary = original.prepare;
  proto.trace = original.trace;
  proto.replay = original.replay;
});

const files = readdirSync(import.meta.dirname).filter(name => name.endsWith('.test.ts') && !name.startsWith('trace-') && name !== 'frame-allocations.test.ts').sort();
for (const name of files) await import(`./${name}`);

test('the GI tests ran on the tracing core', () => {
  console.log(`${files.length} files on the core: ${calls} traces`);
  assert.ok(calls > 100_000);
});
