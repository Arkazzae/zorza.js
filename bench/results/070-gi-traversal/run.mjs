import { createHash } from 'node:crypto';
import { box } from './base/src/asset/primitives.ts';
import { boxesFor, gridBounds, gridSize, maxRayDistance, states } from './base/bench/gi/rig.ts';
const [variant, repetitions] = process.argv.slice(2);
const { createDiffuseGi } = await import('./'+variant+'/src/gi/index.ts');
const timings = [], hash = createHash('sha256');
for (let run = -2; run < Number(repetitions); run++) {
  const producer = createDiffuseGi({
    bounds: gridBounds, size: gridSize, raysPerProbe: 512, maxRayDistance,
    meshes: boxesFor(states[0]).map(item => ({ ...box(...item.size), albedo: item.albedo, position: item.position })),
    lights: [{ kind: 'point', ...states[0].light }],
  });
  const steps = [];
  for (const [i,state] of states.entries()) {
    if(i>0){
      const old=states[i-1];
      if(state.light!==old.light)producer.setLight(0,{kind:'point',...state.light});
      if(state.partitionPosition!==old.partitionPosition)producer.setMeshTransform(5,state.partitionPosition);
      if(state.shutterPosition!==old.shutterPosition)producer.setMeshTransform(6,state.shutterPosition);
    }
    while(producer.pendingProbes){
      const t=performance.now();
      const update=producer.update(72);
      const ms=performance.now()-t;
      if(i>0)steps.push(ms);
      if(run===0){
        hash.update(JSON.stringify(update));
        hash.update(Buffer.from(producer.grid.irradiance.buffer));
        hash.update(Buffer.from(producer.grid.visibility.buffer));
      }
    }
  }
  if(run>=0)timings.push(steps);
}
console.log(JSON.stringify({variant,result:hash.digest('hex'),timings}));
