// T3, resource pooling (docs/development/experiments/resource-pooling.md): the render targets of a few configurations
// at 1920x1080, when each is used in a frame and what a pool of whole textures would save. ?backend=webgl2 for WebGL 2.
//   node tools/build.ts && node tools/shot.ts --page examples/target-pooling-experiment/index.html --frames 3

import { buildMesh, sphere } from '../../src/asset/geometry.ts';
import type { SceneContent } from '../../src/engine.ts';
import { check, finishChecks, frames, harness } from '../lifecycle/harness.ts';
import { CONFIGS, measure, type Measured } from './measure.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
const shape = sphere(1, 24, 16);
const content: SceneContent = {
  meshes: [0, 1].map(material => buildMesh({ name: `orb ${material}`, positions: shape.positions, normals: shape.normals, indices: shape.indices, material })),
  materials: [{ name: 'matte', color: [0.3, 0.6, 0.4] }, { name: 'glass', alphaMode: 'blend', glass: { transmission: 1, thickness: 0.2 } }],
  statics: [{ mesh: 0, position: [-1.5, 0, 0] }, { mesh: 1, position: [1.5, 0, 0] }],
  lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], intensity: 3 }],
};

async function main(): Promise<void> {
  harness.stats.backend = backend;
  const results: Measured[] = [];
  harness.stats.configs = results;
  for (const config of CONFIGS) {
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    document.body.append(canvas);
    const result = await measure(canvas, backend, content, config, () => new Promise(requestAnimationFrame));
    results.push(result);
    check(`${config.name}: targets were found`, result.targets.length > 1 && result.pooledBytes <= result.bytes,
      { targets: result.targets.length, bytes: result.bytes, pooledBytes: result.pooledBytes });
    canvas.remove();
  }
  finishChecks();
  void frames(() => { harness.frame++; return true; });
}

void main().catch(error => { harness.error = String(error); console.error(error); });
