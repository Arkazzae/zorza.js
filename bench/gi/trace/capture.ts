// Preload for probe-data.ts (node --import): records the probe grid after every bake and update of the GI tests that
// run in this process. The solver traces with the core; PROBE_TRACER=today answers every ProbeRayQuery call with the
// GI tracer the core replaced (DiffuseRayQuery), and PROBE_TRACER=hybrid keeps the core's answer except on a closest ray
// where the two disagree about the hit or its mesh: it shows what is left once those rays are set aside.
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
if (mode === 'today' || mode === 'hybrid') {
  const { DiffuseRayQuery } = await import('../../../src/gi/geometry.ts');
  const { ProbeRayQuery } = await import('../../../src/gi/trace/probe.ts');
  type Today = InstanceType<typeof DiffuseRayQuery>;
  const standIns = new WeakMap<object, { query: Today; prepared: boolean }>();
  const standInFor = (query: object, meshes: { length: number }, prepared: boolean): Today => {
    let entry = standIns.get(query);
    if (entry === undefined || (prepared && !entry.prepared)) {
      entry = { query: new DiffuseRayQuery(prepared ? meshes.length : 0), prepared };
      standIns.set(query, entry);
    }
    return entry.query;
  };
  const copy = (to: InstanceType<typeof ProbeRayQuery>, from: Today): void => {
    to.distance = from.distance; to.triangle = from.triangle; to.mesh = from.mesh; to.front = from.front; to.rounded = from.rounded;
    to.originOffset.set(from.originOffset);
  };
  const proto = ProbeRayQuery.prototype, original = { prepare: proto.preparePrimary, trace: proto.trace, replay: proto.replay };
  proto.preparePrimary = function (meshes, ray) {
    if (mode === 'hybrid') original.prepare.call(this, meshes, ray);
    standInFor(this, meshes, true).preparePrimary(meshes, ray);
  };
  proto.trace = function (meshes, ray, any) {
    const today = standInFor(this, meshes, false), hit = today.trace(meshes, ray, any);
    if (mode === 'hybrid') {
      const core = original.trace.call(this, meshes, ray, any);
      if (any || (core === hit && (!hit || this.mesh === today.mesh))) return core;
    }
    copy(this, today);
    return hit;
  };
  proto.replay = function (meshes, ray, mesh, triangle, front, rounded) {
    if (mode === 'hybrid') { original.replay.call(this, meshes, ray, mesh, triangle, front, rounded); return; }
    const today = standInFor(this, meshes, true);
    today.replay(meshes, ray, mesh, triangle, front, rounded);
    copy(this, today);
  };
}

after(() => { if (process.env.PROBE_OUT) writeFileSync(process.env.PROBE_OUT, JSON.stringify(grids)); });
