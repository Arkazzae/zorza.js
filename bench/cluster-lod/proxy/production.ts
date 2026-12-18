// Exercise the installed entry's packed renderer buffers, GI defaults and scene converter, before timing anything.
// Run with node bench/cluster-lod/proxy/production.ts. A failing scene sets a nonzero exit status.
import { buildClusterMesh } from '../../../src/cluster-lod/index.ts';
import { diffuseGiMeshes } from '../../../src/gi/index.ts';
import { bakeField } from './field.ts';
import { gate, passes } from './gate.ts';
import { DENSE } from './run.ts';
import { placeMesh, SCENES, sceneOptions, sourceSphere } from './scenes.ts';

for (const [name, make] of Object.entries(DENSE)) {
  const mesh = buildClusterMesh({ ...make(), name });
  if (!mesh.clusterLod) throw new Error(mesh.fallbackReason ?? 'No hierarchy');
  const content = { meshes: [mesh], materials: [{}], statics: [{ mesh: 0 }] };
  const [original] = await diffuseGiMeshes(content, { clusterProxy: false });
  const source = Float32Array.from(original.positions);
  const sphere = sourceSphere(source, original.indices);
  for (const rays of [64, 256]) {
    const [reduced] = await diffuseGiMeshes(content, { raysPerProbe: rays });
    const simplified = Float32Array.from(reduced.positions);
    for (const spec of SCENES.filter(s => s.mesh === name)) {
      const room = sceneOptions(spec, placeMesh(source, original.indices, sphere, spec), rays);
      const full = bakeField(room);
      const turns = [1, 2, 3].map(turn => bakeField(room, turn));
      const empty = bakeField(sceneOptions(spec, null, rays));
      const proxy = bakeField(sceneOptions(spec, placeMesh(simplified, reduced.indices, sphere, spec), rays));
      const result = gate({ full, turns, empty, proxy });
      const pass = passes(result);
      console.log(JSON.stringify({ mesh: name, scene: spec.name, rays, full: original.indices.length / 3,
        proxy: reduced.indices.length / 3, ratio: result.ratio, worst: result.paired.worst, pass }));
      if (!pass) process.exitCode = 1;
    }
  }
}
