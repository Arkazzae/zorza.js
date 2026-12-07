// Run by instance-fields.test.ts in a process of its own: writing fields by handle and by slot range, resetting reused
// slots and collecting the changed runs allocates nothing.

import {
  collectChangedRuns, createInstanceFieldLayout, createInstanceFields, resetInstanceSlot, writeInstanceField, writeInstanceFieldRange,
} from '../../src/scene/instance-fields.ts';
import { checkFrameAllocations } from '../support/frame-allocations.ts';

const layout = createInstanceFieldLayout([{ name: 'phase', size: 1 }, { name: 'bend', size: 3, default: [0, 1, 0] }, { name: 'tint', size: 4, default: 1 }]);
const capacity = 256, f = createInstanceFields(layout, capacity);
const handles = new Int32Array(capacity);
for (let s = 0; s < capacity; s++) handles[s] = (1 << 8) | s;
const set = { handles, slotMask: 255, capacity };
const bend = new Float32Array([0.1, 0.9, 0.2]), phases = new Float32Array(16), out = new Int32Array(capacity * 2);
checkFrameAllocations('instance fields', frames => {
  for (let k = 0; k < frames; k++) {
    const slot = (k * 37) & 255;
    bend[0] = (k & 15) * 0.01;
    writeInstanceField(f, set, handles[slot], 1, bend);
    phases[k & 15] = k & 7;
    writeInstanceFieldRange(f, (k * 11) & 127, 16, 0, phases);
    writeInstanceField(f, set, handles[slot] + 256, 1, bend); // stale: refused
    if ((k & 31) === 0) resetInstanceSlot(f, slot);
    if ((k & 7) === 0) collectChangedRuns(f, out, 2);
  }
}, 4);
