// The engine, scene and mesh the scene helper tests share: a fake-WebGPU engine (test/render/fakes.ts) with a scene
// of two dynamic meshes, 'player' and 'crate'.

import assert from 'node:assert/strict';
import { installFakeWebGpu } from '../render/fakes.ts';
import { createEngine, type Camera, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import type { Instance } from '../../src/scene/instance.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';

function mesh(name: string): MeshDesc {
  return {
    name, layout: 'static', vertexCount: 4, vertices: new Uint8Array(4 * 24),
    indices: new Uint8Array(new Uint16Array([0, 1, 2, 0, 2, 3]).buffer), indexFormat: 'uint16',
    aabbMin: [-0.5, 0, -0.5], aabbMax: [0.5, 1, 0.5], uvMin: [0, 0], uvMax: [1, 1],
    submeshes: [{ firstIndex: 0, indexCount: 6, material: 0 }],
  };
}

export const content = (): SceneContent => ({
  meshes: [mesh('player'), mesh('crate')], textures: [], materials: [{ name: 'stone', roughness: 0.5 }],
  statics: [], lights: [],
});

/** Runs `body` with a fresh engine, scene and camera, checks the fake saw no misuse, and tears it all down. */
export async function withEngine<T>(body: (engine: Engine, scene: Scene, camera: Camera) => T): Promise<T> {
  const fake = installFakeWebGpu();
  const engine = await createEngine(fake.canvas, { tier: 'high' });
  try {
    const scene = await engine.createScene(content());
    const result = body(engine, scene, engine.createCamera());
    assert.deepEqual(fake.misuse, []);
    return result;
  } finally {
    engine.destroy();
    fake.restore();
  }
}

/** An instance's 8-float transform slot: px, py, pz, scale, qx, qy, qz, qw. */
export const transformOf = (scene: Scene, instance: Instance): number[] => {
  const o = 8 * instance.slot;
  return Array.from(scene.transforms.subarray(o, o + 8));
};
