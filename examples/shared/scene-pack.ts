// `scene=pack&file=<url>`: loads a pack through the streaming reader and
// draws every model in it on a ground plane: static meshes as statics,
// skinned meshes as dynamic instances in bind pose (identity joints). Proves
// the file path end to end: pack → SceneContent → renderer. Textures with a
// block-compressed variant the device samples (engine.caps) load it. Without
// file= there is nothing to load and the scene is the lit ground alone.

import { fetchPackStream, placeModel, type TextureCompression } from '../../src/asset/pack-reader.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Scene } from '../../src/engine.ts';
import { builder, finish, plane } from './mesh-gen.ts';
import { bitmapTexture, checker } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, type DemoScene } from './content.ts';

export interface PackSceneInfo {
  models: number;
  meshes: number;
  warnings: string[];
}

export async function buildPackScene(url: string | null, info: PackSceneInfo, compression: TextureCompression): Promise<DemoScene> {
  const pack = url === null ? null : await fetchPackStream(url);
  const pc = pack === null ? null : await pack.content(undefined, { compression });
  const c = contentBuilder();
  if (pc) {
    c.meshes.push(...pc.meshes);
    c.textures.push(...pc.textures);
    c.materials.push(...pc.materials);
  }
  info.models = pc ? pc.models.size : 0;
  info.meshes = pc ? pc.meshes.length : 0;
  info.warnings = pc ? pc.warnings : ['no pack given: add file=<url of a .bin pack>'];

  // Models side by side along X, resting on y = 0.
  const skinned: { mesh: number; position: number[] }[] = [];
  let x = 0, maxHeight = 1, maxDepth = 1;
  for (const [name, entry] of pc ? pc.models : []) {
    const toc = pack!.toc.models[pack!.modelIndex(name)];
    const width = toc.boundsMax[0] - toc.boundsMin[0];
    const position = [x - toc.boundsMin[0], -toc.boundsMin[1], -(toc.boundsMin[2] + toc.boundsMax[2]) / 2];
    c.statics.push(...placeModel(pc!, name, position));
    for (const mesh of entry.meshes) if (pc!.meshes[mesh].layout === 'skinned') skinned.push({ mesh, position });
    x += width + 0.3;
    maxHeight = Math.max(maxHeight, toc.boundsMax[1] - toc.boundsMin[1]);
    maxDepth = Math.max(maxDepth, toc.boundsMax[2] - toc.boundsMin[2]);
  }
  const span = Math.max(x - 0.3, 1);
  const centre = span / 2;

  const tChecker = addTexture(c, await bitmapTexture('ground', 'baseColor', 256, checker(16, 256, [150, 146, 138], [110, 106, 100])));
  const ground = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const b = builder(); plane(b, span + 8, maxDepth + 8, 2, 2, (span + 8) / 2);
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })), position: [centre, 0, 0] });
  c.lights.push(
    { kind: 'spot', position: [centre + span * 0.6, maxHeight * 3, maxHeight * 3], direction: [-span * 0.6, -maxHeight * 2.5, -maxHeight * 3], color: [1, 0.92, 0.82], intensity: 40 * maxHeight * maxHeight, range: 50 * maxHeight, innerAngle: 0.5, outerAngle: 0.8, layer: 0 },
    { kind: 'point', position: [centre - span * 0.6, maxHeight * 1.5, maxHeight * 2], color: [0.6, 0.7, 1], intensity: 6 * maxHeight * maxHeight, range: 30 * maxHeight, layer: 1 },
  );
  const distance = Math.max(span, maxHeight * 2) * 1.3 + 1;
  const target = [centre, maxHeight * 0.45, 0];
  return {
    content: finishContent(c),
    options: { dynamicCapacity: Math.max(1, skinned.length) },
    envIntensity: 0.8,
    exposure: 1,
    orbit: { yaw: 0.35, pitch: 0.18, distance, target },
    setup(scene: Scene) {
      for (const s of skinned) {
        const h = scene.spawn(s.mesh);
        scene.setTransform(h, s.position[0], s.position[1], s.position[2], 0, 0, 0, 1, 1);
      }
      scene.envIntensity = 0.8;
    },
    update() {},
    shotCamera(camera: Camera, frame: number) {
      const yaw = 0.35 + 0.25 * Math.sin((frame / 600) * Math.PI * 2);
      lookAt(camera, target[0] + Math.sin(yaw) * Math.cos(0.18) * distance, target[1] + Math.sin(0.18) * distance, Math.cos(yaw) * Math.cos(0.18) * distance, target[0], target[1], target[2]);
    },
  };
}
