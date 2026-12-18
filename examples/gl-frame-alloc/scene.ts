import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { createLabels } from '../../src/ui/labels-3d.ts';
const panel = buildMesh({ name: 'panel', positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], indices: [0, 1, 2, 0, 2, 3] });
const content: SceneContent = {
  meshes: [panel],
  materials: [{ name: 'grey' }, { name: 'glass', alphaMode: 'blend', color: [0.4, 0.6, 0.9], alpha: 0.5 }],
  statics: [
    { mesh: 0, position: [0, -1, 0], rotation: [-Math.SQRT1_2, 0, 0, Math.SQRT1_2], scale: 8, materials: [0] },
    { mesh: 0, position: [0, 0, -4], materials: [0] },
  ],
  lights: [
    { kind: 'directional', direction: [-0.3, -1, -0.4], intensity: 2, castShadows: true },
    { kind: 'spot', position: [0, 4, 2], direction: [0, -1, -0.3], color: [1, 0.9, 0.8], intensity: 40, range: 15, innerAngle: 0.5, outerAngle: 0.7, castShadows: true },
  ],
};
const generic: unknown[] = [null];
generic.pop();
for (let k = 0; k < 64; k++) generic.push(Math.sin(k * 0.37) * 2.5 + 0.01);
const offsets = generic as number[];
export async function makeAllocationScene(canvas: HTMLCanvasElement) {
  const engine = await createEngine(canvas, {
    backend: 'webgl2', tier: 'high', fixedDt: 1 / 60, timestamps: false, onError: message => { throw new Error(message); },
  });
  const scene = await engine.createScene(content, { fog: { space: 'srgb', color: [0.6, 0.7, 0.8], density: 0.03 } });
  const handles = Array.from({ length: 8 }, (_, i) => scene.add('panel', { materials: [i & 1] }));
  const labels = createLabels(scene, { container: document.createElement('div') });
  labels.add(document.createElement('span'), { position: [0, 1, 0], enabled: false });
  labels.add(document.createElement('span'), { follow: handles[0], offset: [0, 1, 0], enabled: false });
  labels.add(document.createElement('span'), { follow: handles[5], offset: [0.5, 0, 0], enabled: false });
  const camera = engine.createCamera();
  lookAt(camera, 0, 2, 7, 0, 0, 0);
  const left = engine.createCamera(), right = engine.createCamera({ projection: 'orthographic', height: 7, far: 50 });
  lookAt(left, -2, 2, 6, 0, 0, 0);
  lookAt(right, 2, 3, 6, 0, 0, 0);
  const views = await engine.prepareViews(scene, [
    { camera: left, rect: { x: 0, y: 0, width: 160, height: 200 } },
    { camera: right, rect: { x: 160, y: 0, width: 160, height: 200 } },
  ]);

  const move = (n: number): void => {
    for (let i = 0; i < handles.length; i++) handles[i].position.set(offsets[(n + i) & 63], offsets[(n + 3 * i) & 63], offsets[(n + 5 * i + 1) & 63]);
  };
  let now = 0;
  const frame = (n: number) => { move(n); engine.frame(scene, camera, now += 16); };
  const frameViews = (n: number) => { move(n); engine.frameViews(scene, views, now += 16); };
  for (let n = 0; n < 8; n++) { frame(n); frameViews(n); }
  return { engine, scene, frame, frameViews };
}
