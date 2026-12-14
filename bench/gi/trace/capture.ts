// Preload for probe-data.ts (node --import): records the probe grid after every bake and update of the GI tests that
// run in this process. PROBE_TRACER=core answers every DiffuseRayQuery call with the tracing core; PROBE_TRACER=hybrid
// does too, except a closest ray on which the core and today's tracer disagree about the hit or its mesh, which keeps
// today's answer: it shows what is left once those rays are set aside.
import { writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { after } from 'node:test';

register('./capture-hooks.ts', import.meta.url);
const grids: number[][] = [];
const record = (grid: { irradiance: Float32Array; visibility: Float32Array }): void => {
  grids.push([...grid.irradiance, Number.NaN, ...grid.visibility]);
};
(globalThis as Record<string, unknown>).captureGi = (gi: { grid: { irradiance: Float32Array; visibility: Float32Array }; bake(): unknown; update(...args: unknown[]): unknown }) => {
  const bake = gi.bake.bind(gi), update = gi.update.bind(gi);
  gi.bake = () => { const result = bake(); record(gi.grid); return result; };
  gi.update = (...args: unknown[]) => { const result = update(...args); record(gi.grid); return result; };
  return gi;
};

const mode = process.env.PROBE_TRACER;
if (mode === 'core' || mode === 'hybrid') {
  const { DiffuseRayQuery } = await import('../../../src/gi/geometry.ts');
  const { ProbeRayQuery, ProbeScene } = await import('../../../src/gi/trace/probe.ts');
  type Meshes = ConstructorParameters<typeof ProbeScene>[0];
  const scenes = new WeakMap<Meshes, { scene: InstanceType<typeof ProbeScene>; meshes: unknown[] }>();
  const standIns = new WeakMap<object, { query: InstanceType<typeof ProbeRayQuery>; scene: InstanceType<typeof ProbeScene>; prepared: boolean }>();
  const sceneFor = (meshes: Meshes): InstanceType<typeof ProbeScene> => {
    let entry = scenes.get(meshes);
    if (entry === undefined || entry.meshes.length !== meshes.length || entry.meshes.some((mesh, i) => mesh !== meshes[i])) {
      entry = { scene: new ProbeScene(meshes), meshes: [...meshes] };
      scenes.set(meshes, entry);
    }
    entry.scene.sync();
    return entry.scene;
  };
  const standInFor = (query: object, meshes: Meshes, prepared: boolean): InstanceType<typeof ProbeRayQuery> => {
    const scene = sceneFor(meshes);
    let entry = standIns.get(query);
    if (entry === undefined || entry.scene !== scene || (prepared && !entry.prepared)) {
      entry = { query: new ProbeRayQuery(scene, prepared ? meshes.length : 0), scene, prepared: prepared || entry?.prepared === true };
      standIns.set(query, entry);
    }
    return entry.query;
  };
  const copy = (to: InstanceType<typeof DiffuseRayQuery>, from: InstanceType<typeof ProbeRayQuery>): void => {
    to.distance = from.distance; to.triangle = from.triangle; to.mesh = from.mesh; to.front = from.front; to.rounded = from.rounded;
    to.originOffset.set(from.originOffset);
  };
  const proto = DiffuseRayQuery.prototype, original = { prepare: proto.preparePrimary, trace: proto.trace };
  proto.preparePrimary = function (meshes, ray) {
    if (mode === 'hybrid') original.prepare.call(this, meshes, ray);
    standInFor(this, meshes, true).preparePrimary(meshes, ray);
  };
  proto.trace = function (meshes, ray, any) {
    const query = standInFor(this, meshes, false), hit = query.trace(meshes, ray, any);
    if (mode === 'hybrid' && !any) {
      const today = original.trace.call(this, meshes, ray, any);
      if (today !== hit || (today && this.mesh !== query.mesh)) return today;
    }
    copy(this, query);
    return hit;
  };
  proto.replay = function (meshes, ray, mesh, triangle, front, rounded) {
    const query = standInFor(this, meshes, true);
    query.replay(meshes, ray, mesh, triangle, front, rounded);
    copy(this, query);
  };
}

after(() => { if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify(grids)); });
