// Run by stretch-exact.test.ts in processes of its own, under each inlining flag set: in a scene with per-axis scale
// (SceneOptions.stretch, the half loaded by createScene), resolving attachments (scene/attachments-stretch.ts, reached
// through resolveAttachments) and projecting instance anchors (ui/anchors.ts, through projectAnchors) allocate
// nothing a frame while stretched parents, every other one mirrored, move and turn: rows with factors per axis and
// without, and anchors on parents and children.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { updateCamera } from '../../src/scene-contract/camera.ts';
import { markDirty, liveSlot, setDynamicScale } from '../../src/render/dynamic-draws.ts';
import { resolveAttachments, attach } from '../../src/scene/attachments.ts';
import type { Scale } from '../../src/scene/instance.ts';
import { projectAnchors, createAnchors, addInstanceAnchor } from '../../src/ui/anchors.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';

const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const ground = buildMesh({ name: 'ground', positions: [-4, 0, -4, 4, 0, -4, 4, 0, 4, -4, 0, 4], indices: [0, 2, 1, 0, 3, 2] });
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { onError: (m) => { throw new Error(m); } });
const scene = await engine.createScene({ meshes: [quad, ground], materials: [{ name: 'paint' }], statics: [{ mesh: 1 }] }, { stretch: true });
if (scene.internal.dynamic.st === null) throw new Error('the probe needs a stretch store');
const camera = engine.createCamera({ projection: 'orthographic', height: 10, near: 0.1, far: 100 });
lookAt(camera, 0, 0, 9, 0, 0, 0);
updateCamera(camera, 800, 600);
const dyn = scene.internal.dynamic, att = scene.attachments, anchors = createAnchors();
const PARENTS = 20;
const parents = new Int32Array(PARENTS);
const views: Scale[] = [];
for (let p = 0; p < PARENTS; p++) {
  const parent = scene.add(0);
  views.push(parent.scale);
  parents[p] = parent._handle;
  let up = parents[p];
  for (let c = 0; c < 3; c++) {
    const child = scene.add(0)._handle;
    // Offsets with factors per axis and without, so both kinds of row resolve.
    attach(att, dyn, child, up, { offset: c === 1 ? [0.5, 1, 0, 1, 0, 0, 0, 1] : [0.5, 1, 0, 1, 0, 0.3826834323650898, 0, 0.9238795325112867, 1, 2, 0.5] });
    addInstanceAnchor(anchors, child, 0, 0.5, 0);
    up = child;
  }
  addInstanceAnchor(anchors, parents[p], 0.25, 1, 0);
  // The attachment loop reads these scales each frame. A separate loop changes them.
  setDynamicScale(dyn, liveSlot(dyn, parents[p]), 1 + p * 0.125, (p & 1) === 0 ? 0.5 : -0.75, 1.5);
}
if (scene.attachments.stretchRows === 0) throw new Error('the probe needs rows of kind 1');
// Unit quaternions, written out: the parents turn each frame.
const TURNS = new Float64Array([
  0, 0, 0, 1, 0, 0.09983341664682815, 0, 0.9950041652780258, 0, 0.19866933079506122, 0, 0.9800665778412416,
  0, 0.29552020666133955, 0, 0.955336489125606, 0.1, 0.2, 0.3, 0.9273618495495703,
]);
const slots = new Int32Array(PARENTS);
for (let p = 0; p < PARENTS; p++) slots[p] = liveSlot(dyn, parents[p]);
const CHILDREN = PARENTS * 3;
// The parents are moved and turned through the store's typed arrays (a setter V8 does not inline would box each
// fractional argument in the probe's own frame, which is not what is measured), then marked as the setters mark them.
const frames = (n: number): void => {
  const tr = dyn.transforms;
  for (let i = 0; i < n; i++) {
    // The dirty flags cleared first, as prepareDynamic clears them after a frame: a flag left set (by spawn and setScale
    // before the first frame) would keep markDirty from counting the parent's move.
    dyn.dirty.fill(0); dyn.dirtyCount = 0; dyn.rangeFirst = 0; dyn.rangeEnd = 0;
    const q = (i % 5) * 4;
    for (let p = 0; p < PARENTS; p++) {
      const s = slots[p], o = s * 8;
      tr[o] = p - 10; tr[o + 1] = 0.25 + (i % 7) * 0.125; tr[o + 2] = (i % 3) * 0.5;
      tr[o + 4] = TURNS[q]; tr[o + 5] = TURNS[q + 1]; tr[o + 6] = TURNS[q + 2]; tr[o + 7] = TURNS[q + 3];
      markDirty(dyn, s);
    }
    if (dyn.parentMoves === 0) throw new Error('the frame moved no parent');
    resolveAttachments(att, dyn);
    if (att.resolved !== CHILDREN) throw new Error('the frame did not resolve every row');
    if (projectAnchors(anchors, camera, dyn, 800, 600) === 0) throw new Error('the frame projected no anchor');
  }
};
await checkExactHeap('resolveAttachments and projectAnchors with per-axis scale', frames);

// Keep the fractions in a tagged array so even a non-inlined call gets numbers boxed before the probe.
// The largest axis changes from y to x during the cycle, and all 20 parents need fresh ratios each frame.
const tagged = [1, 1.125, 1.25, 1.375, 1.5, 1.625, 1.75, -1.375, 0.625, null];
tagged.pop();
const scales = tagged as number[];
const st = dyn.st!;
let phase = 0;
const writes = (viaView: boolean) => (n: number): void => {
  for (let i = 0; i < n; i++) {
    dyn.dirty.fill(0); dyn.dirtyCount = 0; dyn.parentMoves = 0;
    st.dirty.fill(0); st.dirtyCount = 0;
    phase = (phase + 1) % 7;
    for (let p = 0; p < PARENTS; p++) {
      if (viaView) views[p].set(scales[phase], scales[7], scales[8]);
      else setDynamicScale(dyn, slots[p], scales[phase], scales[7], scales[8]);
    }
    if (st.dirtyCount !== PARENTS || dyn.parentMoves !== PARENTS) throw new Error('scale did not change every parent');
  }
};
await checkExactHeap('setDynamicScale with tagged fractions', writes(false), 10_000, 'empty');
await checkExactHeap('instance.scale.set with tagged fractions', writes(true), 10_000, 'empty');
scene.destroy();
engine.destroy();
fake.restore();
