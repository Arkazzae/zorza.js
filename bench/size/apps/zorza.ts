// Minimal Zorza.js app (tools/size.ts): createEngine and buildMesh from the package entry (`zorzajs`), the sphere from
// `zorzajs/geometry` by name (the `geometry` namespace of the entry keeps every builder), one scene.
import { buildMesh, createEngine } from '../../../src/index.ts';
import { sphere } from '../../../src/asset/geometry.ts';
import { fail, SCENE, state, wanted } from './common.ts';

async function main(): Promise<void> {
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { backend: wanted });
  state.backend = engine.backend;
  const fit = (): void => engine.resize(innerWidth, innerHeight, devicePixelRatio);
  fit();
  addEventListener('resize', fit);
  const b = SCENE.ball, f = SCENE.floor, ball = sphere(b.radius, 48, 32);
  const scene = await engine.createScene({
    meshes: [
      buildMesh({ name: 'ball', positions: ball.positions, normals: ball.normals, uvs: ball.uvs, indices: ball.indices, material: 0 }),
      buildMesh({ name: 'floor', positions: [-f.half, 0, -f.half, f.half, 0, -f.half, f.half, 0, f.half, -f.half, 0, f.half], indices: [0, 2, 1, 0, 3, 2], material: 1 }),
    ],
    textures: [],
    materials: [
      { name: 'ball', baseColorFactor: [...b.color, 1], roughnessFactor: b.roughness, metallicFactor: b.metallic },
      { name: 'floor', baseColorFactor: [...f.color, 1], roughnessFactor: f.roughness, metallicFactor: 0 },
    ],
    statics: [{ mesh: 0, position: [0, b.y, 0] }, { mesh: 1, position: [0, 0, 0] }],
    lights: [{ kind: 'directional', direction: [...SCENE.sun.direction], color: [1, 1, 1], intensity: SCENE.sun.intensity, castShadows: true }],
  }, { ambient: { sky: [...SCENE.ambient.sky], ground: [...SCENE.ambient.ground], intensity: SCENE.ambient.intensity } });
  const camera = engine.createCamera({ fovY: (SCENE.fovY * Math.PI) / 180, position: [...SCENE.eye], target: [...SCENE.target] });
  const tick = (now: number): void => {
    try { engine.frame(scene, camera, now); state.frames++; requestAnimationFrame(tick); } catch (e) { fail(e); }
  };
  requestAnimationFrame(tick);
}

main().catch(fail);
