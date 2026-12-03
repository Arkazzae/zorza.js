import { comparePhysics2D } from './compare.ts';

const harness = { frame: 0, ready: false, error: null as string | null, stats: {} };
Object.assign(globalThis, { __zorza: harness });

const params = new URLSearchParams(location.search);
const reps = Number(params.get('reps') ?? 5);
const numberParam = (key: string) => params.has(key) ? Number(params.get(key)) : undefined;

void comparePhysics2D(reps, {
  iterations: numberParam('rapier'), stackFrequency: numberParam('stackFrequency'),
  lengthUnit: numberParam('length'), ccdLengthUnit: numberParam('ccdLength'),
}, numberParam('zorza'), { scene: params.get('scene') ?? undefined, pileGate: params.has('pileGate') }).then(result => {
  harness.stats = result;
  harness.ready = true;
  function frame() {
    harness.frame++;
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}, error => {
  harness.error = error instanceof Error ? error.message : String(error);
});
