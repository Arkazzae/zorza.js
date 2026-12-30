// The TypeScript traversal of the check's rays in a worker, timed: the path the GPU's rate is compared with.

import { ANY_HIT, ORIGIN_FRONT, trace, TraceQuery } from '../../src/gi/trace/traverse.ts';
import { buildScene, DESCRIPTIONS } from './scenes.ts';

export interface WorkerJob {
  readonly scene: string;
  readonly rays: Float32Array;
  readonly any: boolean;
}

export interface WorkerResult {
  readonly milliseconds: number;
  readonly hits: number;
}

const descriptions = new Map(Object.entries(DESCRIPTIONS));

self.onmessage = (event: MessageEvent<WorkerJob>) => {
  const { scene: name, rays, any } = event.data;
  const describe = descriptions.get(name);
  if (!describe) throw new Error('unknown ray scene');
  const scene = buildScene(describe()), query = new TraceQuery(scene), ray = new Float64Array(8);
  const flags = any ? ANY_HIT : ORIGIN_FRONT, count = rays.length / 8;
  const run = (limit: number): number => {
    let hits = 0;
    for (let i = 0; i < limit; i++) {
      const at = i * 8;
      ray[0] = rays[at]; ray[1] = rays[at + 1]; ray[2] = rays[at + 2]; ray[3] = rays[at + 4];
      ray[4] = rays[at + 5]; ray[5] = rays[at + 6]; ray[6] = rays[at + 7]; ray[7] = rays[at + 3];
      if (trace(scene, ray, query, flags)) hits++;
    }
    return hits;
  };
  run(Math.min(count, 100_000));
  const start = performance.now();
  const hits = run(count);
  self.postMessage({ milliseconds: performance.now() - start, hits } satisfies WorkerResult);
};
