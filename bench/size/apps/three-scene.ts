// The three.js scene of tools/size.ts, built from the classes each entry imports by name (three-webgpu.ts from
// 'three/webgpu', three-webgl.ts from 'three'), so the bundler keeps only what the scene uses.
import { fail, SCENE, state } from './common.ts';

/* eslint-disable @typescript-eslint/no-explicit-any */
export interface ThreeLib {
  Scene: any; PerspectiveCamera: any; Mesh: any; SphereGeometry: any; PlaneGeometry: any; MeshStandardMaterial: any;
  Color: any; DirectionalLight: any; HemisphereLight: any; NeutralToneMapping: number;
}

export function runThree(T: ThreeLib, renderer: any): void {
  renderer.toneMapping = T.NeutralToneMapping;
  renderer.shadowMap.enabled = true;
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(SCENE.fovY, 1, 0.1, 100);
  camera.position.set(...SCENE.eye);
  camera.lookAt(...SCENE.target);
  const fit = (): void => {
    renderer.setPixelRatio(devicePixelRatio);
    renderer.setSize(innerWidth, innerHeight, false);
    camera.aspect = innerWidth / innerHeight;
    camera.updateProjectionMatrix();
  };
  fit();
  addEventListener('resize', fit);
  const b = SCENE.ball, f = SCENE.floor;
  const ball = new T.Mesh(new T.SphereGeometry(b.radius, 48, 32), new T.MeshStandardMaterial({ color: new T.Color(...b.color), roughness: b.roughness, metalness: b.metallic }));
  ball.position.y = b.y;
  ball.castShadow = true;
  const floor = new T.Mesh(new T.PlaneGeometry(f.half * 2, f.half * 2), new T.MeshStandardMaterial({ color: new T.Color(...f.color), roughness: f.roughness }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const sun = new T.DirectionalLight(0xffffff, SCENE.sun.intensity);
  const d = SCENE.sun.direction;
  sun.position.set(-d[0] * 10, -d[1] * 10, -d[2] * 10);
  sun.castShadow = true;
  const hemi = new T.HemisphereLight(new T.Color(...SCENE.ambient.sky), new T.Color(...SCENE.ambient.ground), SCENE.ambient.intensity);
  scene.add(ball, floor, sun, hemi);
  renderer.setAnimationLoop(() => {
    try { renderer.render(scene, camera); state.frames++; } catch (e) { fail(e); }
  });
}
