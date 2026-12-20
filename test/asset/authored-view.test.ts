import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authoredCameras, type TocAuthoredScene } from '../../src/asset/pack-reader.ts';
import { authoredLights } from '../../src/asset/authored-view.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';

function source(): TocAuthoredScene {
  return {
    source: 0, name: 'stage',
    nodes: [
      { source: 9, name: 'pivot', parent: -1, visible: true,
        local: [0, 2, 0, 0, -2, 0, 0, 0, 0, 0, 2, 0, 4, 2, 1, 1] },
      { source: 1, name: 'lens', parent: 9, visible: true, camera: 0, light: 0,
        local: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 2, 1] },
      { source: 7, name: 'lens', parent: -1, visible: true, camera: 1, light: 1,
        local: [0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 0, 33554432, 1, 2, 1] },
    ],
    cameras: [
      { source: 2, name: 'room', type: 'perspective', perspective: { yfov: 0.9, znear: 0.1, zfar: 11, aspectRatio: 2 } },
      { source: 0, name: 'plan', type: 'orthographic', orthographic: { xmag: 7, ymag: -2, znear: 0, zfar: 9 } },
    ],
    lights: [
      { source: 0, name: '', type: 'spot', color: [1, 1, 1], intensity: 3, spot: { innerConeAngle: 0.1, outerConeAngle: 0.3 } },
      { source: 2, name: '', type: 'directional', color: [1, 0, 0], intensity: 1 },
    ],
  };
}

test('camera options include parent scale, position and roll, preserving source projection records', () => {
  const scene = source();
  const original = structuredClone(scene);
  const views = authoredCameras(scene);
  assert.deepEqual(views.map(v => v.node), [1, 7]);
  const first = createCamera(views[0]);
  assert.deepEqual([...first.position], [4, 4, 5]);
  assert.deepEqual([...first.target], [4, 4, 4]);
  assert.deepEqual([...first.up], [-1, 0, 0]);
  assert.equal(first.fovY, 0.9);
  assert.equal(first.near, 0.1);
  first.up[0] = 1;
  assert.equal(views[0].up![0], -1);
  const far = createCamera(views[1]);
  assert.ok(far.target[0] > far.position[0]);
  assert.equal(far.height, 4);
  assert.equal(far.far, 9);
  assert.ok(far.near > 0 && far.near < far.far);
  updateCamera(far, 2);
  assert.ok(far.proj.every(Number.isFinite));
  assert.deepEqual(scene, original);
});

test('each lamp uses the source node pose and cone, with finite range only for local lights', () => {
  const scene = source();
  const [spot, sun] = authoredLights(scene, 42);
  assert.equal(spot.node, 1);
  assert.equal(spot.light.kind, 'spot');
  assert.deepEqual(spot.light.position, [4, 4, 5]);
  assert.equal(spot.light.range, 42);
  assert.equal(spot.light.direction[2], -1);
  assert.equal(spot.light.innerAngle, 0.1);
  assert.equal(spot.light.outerAngle, 0.3);
  assert.equal(sun.light.kind, 'directional');
  assert.equal(sun.light.direction[0], 1);
  assert.equal(sun.light.range, undefined);
  assert.equal(scene.lights[0].range, undefined);
  scene.nodes[0].local[10] = 0;
  assert.throws(() => authoredCameras(scene), /degenerate axis/);
  assert.throws(() => authoredLights(scene), /degenerate axis/);
});

test('sparse cameras and lights compose only the requested branches, including a shared parent once', () => {
  const scene = source();
  const [pivot, lens, sun] = scene.nodes;
  delete lens.light;
  delete sun.camera;
  const second = { ...lens, source: 20000, local: [...lens.local] };
  second.local[12] = 3;
  for (let i = 0; i < 4096; i++) {
    scene.nodes.push({ ...pivot, source: 100 + i, parent: i === 0 ? pivot.source : 99 + i });
  }
  scene.nodes.push(second);
  let reads = 0;
  for (const node of scene.nodes) {
    const local = node.local;
    Object.defineProperty(node, 'local', { get() { reads++; return local; } });
  }
  const views = authoredCameras(scene);
  assert.equal(reads, 3, 'one shared pivot and two cameras');
  assert.deepEqual(views.map(v => v.position), [[4, 4, 5], [4, 8, 5]]);
  reads = 0;
  const lamps = authoredLights(scene);
  assert.equal(reads, 1, 'one root light');
  assert.deepEqual(lamps.map(l => l.node), [sun.source]);
});
