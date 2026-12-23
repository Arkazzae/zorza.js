// Run by panels.test.ts in processes of its own, under each inlining flag set: the panels' part of a frame (the hook the
// engine calls after rendering) allocates nothing when nothing moved. The panels reach every branch: in the world,
// followed instances with and without per-axis scale, a group node, nested, turned away and disabled.
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt } from '../../src/engine.ts';
import { updateCamera } from '../../src/scene-contract/camera.ts';
import { createPanels } from '../../src/css3d/index.ts';
import { installFakeWebGpu } from '../render/fakes.ts';
import { checkExactHeap } from '../allocations/exact-heap.ts';
import { FakeElement, container, installFakeDom } from './fake-dom.ts';

installFakeDom();
const quad = buildMesh({ name: 'quad', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const fake = installFakeWebGpu();
const engine = await createEngine(fake.canvas, { onError: (m) => { throw new Error(m); } });
const scene = await engine.createScene({ meshes: [quad], materials: [{ name: 'paint' }] }, { stretch: true, groups: true });
const camera = engine.createCamera();
lookAt(camera, 0, 3, 12, 0, 0, 0);
updateCamera(camera, 800 / 600);
const panels = createPanels(scene, { container: container(800, 600) as unknown as HTMLElement });
const group = scene.createGroup({ position: [1, 1, 0] });
const element = (): HTMLElement => new FakeElement() as unknown as HTMLElement;
const size = { width: 100, height: 50 };
for (let i = 0; i < 20; i++) {
  const object = scene.add(0);
  object.position.set(i - 10, 0, 0);
  if ((i & 1) === 1) object.scale.set(1, 2, 0.5);
  const follower = panels.add(element(), { ...size, follow: object, offset: [0, 1, 0] });
  panels.add(element(), { ...size, parent: follower, position: [0, 1, 0] });
  panels.add(element(), { ...size, position: [i - 10, (i % 5) * 2, 0], quaternion: [0, i % 3 === 0 ? 1 : 0, 0, 1] });
  panels.add(element(), { ...size, follow: group, enabled: i % 4 !== 0 });
}
// The frame that composes the group and shows what is in view.
engine.frame(scene, camera, 16);
const hook = scene.labelHost.labels;
if (hook === null) throw new Error('createPanels set no hook');
await checkExactHeap('panels, a still frame', (frames) => {
  for (let f = 0; f < frames; f++) hook.frame(camera, 0, 0, 800, 600);
});
scene.destroy();
engine.destroy();
fake.restore();
