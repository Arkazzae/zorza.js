// Run by paged-alloc.test.ts through checkAllocationProbe: once a paged mesh has what its view can hold, frames that
// upload, cut and update allocate nothing, both with every page in and over a budget that keeps pages wanted.
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { budgetFor, packed, rig, settle } from './paged-rig.ts';

const full = budgetFor(packed.manifest.pages.length);
for (const [name, budgetBytes] of [['every page resident', full], ['pages still wanted over budget', budgetFor(40)]] as const) {
  const r = await rig({ budgetBytes });
  r.look(0, 0, 1.15);
  for (let frame = 0; frame < 200; frame++) {
    r.draw();
    r.stream.update();
    for (const read of [...r.io.open]) read.resolve();
    await settle();
  }
  if (r.io.open.length) throw new Error(`${name}: reads still open`);
  const run = (frames: number): void => {
    for (let n = 0; n < frames; n++) {
      r.draw();
      r.stream.update();
    }
  };
  run(3_000);
  if (r.io.open.length || r.stream.uploadBytes) throw new Error(`${name}: the stream did not settle`);
  await checkExactHeap(name, run, 50, null);
}
