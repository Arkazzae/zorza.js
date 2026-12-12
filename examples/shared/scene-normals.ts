// `scene=normals`: a controlled tangent-space check. Three rivet quads face
// the camera: plain UVs, mirrored u (bitangent sign −1) and UVs rotated 90°.
// One light sits above them (layer 0) and one to their left (layer 1); the
// layers alternate every 120 frames. Raised rivets must be bright on the side
// facing the active light on all three quads; any sign or axis error shows as
// one quad lit from the opposite side.

import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { builder, finish, grid } from './mesh-gen.ts';
import { bitmapTexture, rivetNormal, solid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, type DemoScene } from './content.ts';

export async function buildNormalsScene(): Promise<DemoScene> {
  const c = contentBuilder();
  const tNormal = addTexture(c, await bitmapTexture('rivets.normal', 'normal', 512, rivetNormal(512, 3, 2.5)));
  const tBase = addTexture(c, await bitmapTexture('grey', 'baseColor', 4, solid([180, 180, 180])));
  const m = addMaterial(c, { name: 'rivets', baseColorTexture: tBase, normalTexture: tNormal, roughnessFactor: 0.6 });
  const quad = (uv: (u: number, v: number) => [number, number]) => {
    const b = builder();
    grid(b, 1, 1, (u, v, o) => { o.p = [u - 0.5, 0.5 - v, 0]; o.n = [0, 0, 1]; }, { uv });
    return addMesh(c, finish(b, 'quad', { material: m }));
  };
  const plain = quad((u, v) => [u, v]);
  const mirrored = quad((u, v) => [1 - u, v]);
  const rotated = quad((u, v) => [v, 1 - u]);
  addStatic(c, { mesh: plain, position: [-1.2, 1, 0] });
  addStatic(c, { mesh: mirrored, position: [0, 1, 0] });
  addStatic(c, { mesh: rotated, position: [1.2, 1, 0] });
  c.lights.push(
    { kind: 'point', position: [0, 2.2, 0.45], color: [1, 1, 1], intensity: 9, range: 10, layer: 0 },
    { kind: 'point', position: [-2.6, 1, 0.45], color: [1, 1, 1], intensity: 9, range: 10, layer: 1 },
  );
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 1 },
    envIntensity: 0.05,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0, distance: 3.4, target: [0, 1, 0] },
    setup(scene: Scene) { scene.envIntensity = 0.05; },
    update(scene: Scene, t: number) {
      const top = Math.floor(t * 0.5) % 2 === 0;
      scene.setLayerIntensity(0, top ? 1 : 0);
      scene.setLayerIntensity(1, top ? 0 : 1);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 1, 3.4, 0, 1, 0);
    },
  };
}
