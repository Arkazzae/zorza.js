// Run by live-vector.test.ts through checkAllocationProbe, under each inlining flag set: writing x, y and z, set() and
// copy() on vectors of three owners with callbacks of their own (as a light's position, a light's direction and a
// volume's position would be) allocates nothing; under default inlining, reading them neither. Every branch comes round
// in 16 frames across the owners. The written values are heap numbers made before the measured frames, as a caller's own are
// (test/2d/pose-sync-alloc-probe.ts): a caller that computes a double and passes it to a setter V8 did not inline boxes
// it, which is the caller's allocation.

import { LiveVector } from '../../src/scene/instance-transform.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

// `--sites` skips the global heap check and goes straight to sampling, which names the allocation sites.
const observer = process.argv.includes('--sites') ? null : 0.01;
const generic = (values: number[]): number[] => {
  const list: unknown[] = [...values, null];
  list.pop();
  return list as number[];
};

const records = new Float32Array(64);
let marks = 0, normals = 0, volumes = 0;
const position = new LiveVector(records, 4, () => { marks |= 1; }, "light 'lamp': position");
const direction = new LiveVector(new Float32Array(3), 0, () => { normals++; }, "light 'sun': direction");
const volume = new LiveVector(records, 40, () => { volumes ^= 1; }, "volume 'smoke': position");
const vectors = [position, direction, volume];
const values = generic(Array.from({ length: 32 }, (_, i) => i * 0.37 - 5.5));
const typed = new Float32Array([0.5, -1.25, 2.75]), typed64 = new Float64Array([-0.5, 1.25, -2.75]);
const plain = generic([1.5, -0.75, 0.125]);
const doubles = [2.5, -0.5, 0.375]; // an array of doubles, as a literal of fractions is

let n = 0, sum = 0;
const frame = (frames: number): void => {
  for (const end = n + frames; n < end; n++) {
    const v = vectors[n % 3], a = values[n & 31], b = values[(n + 7) & 31], c = values[(n + 13) & 31];
    switch (n & 7) {
      case 0: v.x = a; break;
      case 1: v.y = b; break;
      case 2: v.z = c; break;
      case 3: v.set(a, b, c); break;
      case 4: v.copy((n & 8) === 0 || !process.argv.includes('--all-sources') ? typed : typed64); break;
      case 5: v.copy((n & 8) === 0 || process.argv.includes('--no-doubles') ? plain : doubles); break;
      case 6: v.copy(vectors[(n + 1) % 3]); break;
      default: v.x = a; v.y = b; v.z = c;
    }
  }
};
// Reads, by name and by index, kept so V8 cannot drop them. Under default inlining only: a getter V8 does not inline
// returns a fraction boxed, which is V8's rule for any call (test/input/alloc-probe.ts).
const read = (frames: number): void => {
  for (const end = n + frames; n < end; n++) {
    const v = vectors[n % 3];
    if (v.x + v[1] + v.z + v[0] + v.y + v[2] > 1e9) sum++;
  }
};

const writes = process.argv.includes('--all-sources')
  ? 'LiveVector writes with Float32Array and Float64Array'
  : 'LiveVector x, y, z, set and copy over three owners';
await checkExactHeap(writes, frame, undefined, observer);
if (!process.execArgv.some(a => a.startsWith('--max-inlined-bytecode-size'))) await checkExactHeap('LiveVector reads by name and by index', read, undefined, observer);
if (sum + marks + normals + volumes < 0) console.log('unreachable');
