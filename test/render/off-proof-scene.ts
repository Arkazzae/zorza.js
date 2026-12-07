// The scene of RFC 22's off-proof (off-proof.test.ts) and its call log on the recording fake WebGPU (gpu-log.ts):
// merged, instanced and blended statics, a textured lit material, a shadowed sun, three frames. A script that compares
// two revisions imports recordOffProof from each checkout and diffs the logs (RFC 22 § Proof).
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, lookAt, type SceneContent } from '../../src/engine.ts';
import { installRecordingWebGpu } from './gpu-log.ts';

const quad = (name: string, x: number) =>
  buildMesh({ name, positions: [x - 1, -1, 0, x + 1, -1, 0, x + 1, 1, 0, x - 1, 1, 0], indices: [0, 1, 2, 0, 2, 3], uvs: [0, 1, 1, 1, 1, 0, 0, 0] });

export function offProofContent(): SceneContent {
  return {
    meshes: [quad('a', 0), quad('b', 3)],
    textures: [{ name: 't', usage: 'baseColor', image: { width: 2, height: 2, data: new Uint8Array(16).fill(150) } }],
    materials: [{ name: 'lit', baseColorTexture: 0 }, { name: 'glow', unlit: true, alphaMode: 'blend', baseColorFactor: [1, 0.5, 0.2, 0.5] }],
    // Mesh a placed once (merged), mesh b twice (instanced), once with the blended material.
    statics: [{ mesh: 0 }, { mesh: 1, position: [0, 0, -2] }, { mesh: 1, position: [0, 0, -4], materials: [1] }],
    lights: [{ kind: 'directional', direction: [-0.4, -1, -0.3], color: [1, 1, 1], intensity: 3, castShadows: true, shadow: { cascades: 2, distance: 40 } }],
  };
}

/** Every GPU call of a build of the off-proof scene, three frames and its release. */
export async function recordOffProof(editable: boolean): Promise<string[]> {
  const { fake, log } = installRecordingWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'high', fixedDt: 1 / 60 });
    const scene = await engine.createScene(offProofContent(), editable ? { editable: true } : {});
    const camera = engine.createCamera();
    lookAt(camera, 0, 2, 8, 0, 0, 0);
    for (let f = 1; f <= 3; f++) engine.frame(scene, camera, f * 16);
    scene.destroy();
    engine.destroy();
    return log;
  } finally {
    fake.restore();
  }
}
