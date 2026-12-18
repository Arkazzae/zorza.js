// `scene=particles`: the particle module (ARCHITECTURE §18) in every state it draws, on a floor under a shadowed sun:
//   fire     additive, rising, colour over life yellow → red → dark and size over life, from a brazier (left)
//   smoke    premultiplied, sorted far to near on the CPU, lit, a sprite sheet of four puffs from a random frame,
//            soft where it meets surfaces (high and ultra), rising from the fire and drifting with turbulence
//   sparks   velocity-aligned and stretched by speed, falling under gravity and bouncing on the floor (right)
//   burst    every two seconds a radial burst of 300 particles above the floor (centre back)
//   trail    an emitter attached to a spawned cube that circles the scene, inheriting half its velocity
//   mist     large soft premultiplied puffs lying on the floor (front): soft fading shows where they cut it
// buildParticlesScene(false) builds every kind without soft fading (viewer `soft=0`), so the pictures can be compared.
// The particle clock follows the simulation time: in shot mode it stops with it at `hold`, so the picture repeats.

import type { Instance } from '../../src/scene/instance.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import type { Instance } from '../../src/scene/instance.ts';
import type { Emitter, Particles, ParticleKindDesc, Scene } from '../../src/engine.ts';
import { box, builder, cylinder, finish, plane } from './mesh-gen.ts';
import { bitmapTexture, checker, type Pixel } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, type DemoScene } from './content.ts';

/** A 2 × 2 sheet of soft smoke puffs, each from its own value noise; white, straight alpha. */
function puffSheet(size: number): Pixel {
  const half = size / 2;
  const lattice = (seed: number, x: number, y: number): number => {
    let h = Math.imul(x * 374761393 + y * 668265263 + seed * 2246822519, 3266489917) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
    return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
  };
  const noise = (seed: number, u: number, v: number): number => {
    const x = Math.floor(u), y = Math.floor(v), fx = u - x, fy = v - y;
    const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
    const a = lattice(seed, x, y), b = lattice(seed, x + 1, y), c = lattice(seed, x, y + 1), d = lattice(seed, x + 1, y + 1);
    return a + (b - a) * sx + (c - a) * sy + (a - b - c + d) * sx * sy;
  };
  return (x, y, o, i) => {
    const frame = (x >= half ? 1 : 0) + (y >= half ? 2 : 0);
    const u = ((x % half) + 0.5) / half * 2 - 1, v = ((y % half) + 0.5) / half * 2 - 1;
    const r = Math.sqrt(u * u + v * v);
    const n = 0.55 * noise(frame, (u + 1) * 3, (v + 1) * 3) + 0.3 * noise(frame + 9, (u + 1) * 7, (v + 1) * 7) + 0.15 * noise(frame + 17, (u + 1) * 15, (v + 1) * 15);
    const falloff = Math.max(0, 1 - r);
    const a = Math.min(1, Math.max(0, falloff * falloff * (0.35 + 1.3 * n)));
    o[i] = 235; o[i + 1] = 235; o[i + 2] = 235; o[i + 3] = Math.round(a * 255);
  };
}

export async function buildParticlesScene(soft = true): Promise<DemoScene> {
  const c = contentBuilder();
  const [tFloor, tPuff] = (await Promise.all([
    bitmapTexture('floor', 'color', 256, checker(8, 256, [120, 116, 108], [92, 88, 82])),
    bitmapTexture('puffs', 'color', 256, puffSheet(256)),
  ])).map(t => addTexture(c, t));
  const mFloor = addMaterial(c, { name: 'floor', colorTexture: tFloor, roughness: 0.9 });
  const mStone = addMaterial(c, { name: 'stone', color: '#6e6860', roughness: 0.8 });
  const mCube = addMaterial(c, { name: 'cube', color: '#3c78c8', roughness: 0.4, metallic: 0.2 });

  let b = builder(); plane(b, 24, 24, 1, 1, 6);
  addStatic(c, { mesh: addMesh(c, finish(b, 'floor', { material: mFloor })) });
  b = builder(); cylinder(b, 0.45, 0.6, 24);
  addStatic(c, { mesh: addMesh(c, finish(b, 'brazier', { material: mStone })), position: [-2.5, 0, 0] });
  b = builder(); box(b, 0.6, 2.2, 0.6);
  addStatic(c, { mesh: addMesh(c, finish(b, 'pillar', { material: mStone })), position: [1.4, 1.1, -1.6] });
  b = builder(); box(b, 0.4, 0.4, 0.4);
  const cube = addMesh(c, finish(b, 'cube', { material: mCube }));
  c.lights.push({
    kind: 'directional', direction: [-0.35, -0.8, -0.45], color: [1, 0.96, 0.9], intensity: 2.2, layer: 0,
    castShadows: true, shadow: { cascades: 2, distance: 30 },
  });
  c.lights.push({ kind: 'point', position: [-2.5, 1.2, 0], color: [1, 0.55, 0.2], intensity: 6, range: 6, layer: 0 });

  const softDistance = (m: number): number => (soft ? m : 0);
  const kinds: ParticleKindDesc[] = [
    {
      name: 'fire', capacity: 1500, maxEmitters: 1, rate: 700, life: [0.5, 0.9],
      shape: { kind: 'disc', radius: 0.3 }, speed: [0.6, 1.4], spread: 0.25, gravity: [0, 2.2, 0], drag: 1.2,
      size: [0.25, 0.45], sizeOverLife: [[0, 0.5], [0.25, 1], [1, 0.25]],
      color: [[0, 5, 3.2, 0.9, 0.9], [0.35, 3.5, 0.9, 0.12, 0.8], [0.75, 0.35, 0.06, 0.02, 0.35], [1, 0, 0, 0, 0]],
      rotation: [0, 6.28], spin: [-2, 2], soft: softDistance(0.2),
    },
    {
      name: 'smoke', capacity: 400, maxEmitters: 1, rate: 45, life: [3.5, 5],
      shape: { kind: 'disc', radius: 0.25 }, speed: [0.5, 0.9], spread: 0.2, gravity: [0.15, 0.15, 0], drag: 0.4,
      turbulence: { amplitude: 0.25, frequency: 0.3 },
      size: [0.6, 0.9], sizeOverLife: [[0, 0.6], [1, 2.6]],
      color: [[0, 0.5, 0.48, 0.45, 0], [0.12, 0.45, 0.43, 0.4, 0.55], [1, 0.6, 0.6, 0.6, 0]],
      rotation: [0, 6.28], spin: [-0.4, 0.4],
      blend: 'premultiplied', sort: true, lit: true, texture: tPuff, sheet: { columns: 2, rows: 2, randomStart: true }, soft: softDistance(0.5),
    },
    {
      name: 'sparks', capacity: 1200, maxEmitters: 1, rate: 140, life: [1.2, 2.2],
      shape: { kind: 'sphere', radius: 0.05 }, speed: [3, 5.5], spread: 0.7, direction: [0.3, 1, 0.1],
      gravity: [0, -9.81, 0], ground: { height: 0, bounce: 0.45, friction: 0.7 },
      size: [0.025, 0.04], align: 'velocity', stretch: 0.025,
      color: [[0, 6, 4, 1.5, 1], [0.6, 3, 1, 0.2, 1], [1, 0.4, 0.05, 0, 0]],
    },
    {
      name: 'burst', capacity: 600, maxEmitters: 2, life: [0.8, 1.4],
      shape: { kind: 'sphere', radius: 0.15, surface: true }, radial: true, speed: [2, 4.5], drag: 2.2, gravity: [0, -1.5, 0],
      size: [0.06, 0.12], sizeOverLife: [[0, 1], [1, 0.3]],
      color: [[0, 2.5, 3, 6, 1], [0.5, 0.8, 1.5, 4, 0.8], [1, 0.1, 0.2, 0.8, 0]],
    },
    {
      name: 'trail', capacity: 600, maxEmitters: 1, rate: 220, life: [0.8, 1.2], inherit: 0.5,
      shape: { kind: 'sphere', radius: 0.12 }, speed: [0.05, 0.3], spread: Math.PI, drag: 1.5,
      size: [0.08, 0.16], sizeOverLife: [[0, 1], [1, 0.2]],
      color: [[0, 0.4, 2.2, 3, 0.9], [1, 0.1, 0.4, 1.2, 0]],
    },
    {
      name: 'mist', capacity: 60, maxEmitters: 1, rate: 6, life: [7, 9],
      shape: { kind: 'box', size: [7, 0, 2.5] }, speed: [0.05, 0.15], spread: Math.PI / 2, direction: [1, 0, 0],
      size: [1.8, 2.6], sizeOverLife: [[0, 0.7], [1, 1.2]],
      color: [[0, 0.55, 0.6, 0.65, 0], [0.25, 0.55, 0.6, 0.65, 0.35], [0.75, 0.55, 0.6, 0.65, 0.35], [1, 0.55, 0.6, 0.65, 0]],
      rotation: [0, 6.28], spin: [-0.1, 0.1],
      blend: 'premultiplied', lit: true, texture: tPuff, sheet: { columns: 2, rows: 2, randomStart: true }, soft: softDistance(1.2),
    },
  ];

  let mover: Instance, sparks: Emitter, burst: Emitter, lastBurst = -1, lastTime = -1;
  let particles: Particles | null = null;
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 8, particles: kinds },
    envIntensity: 0.5,
    exposure: 1,
    orbit: { yaw: 0.25, pitch: 0.28, distance: 9, target: [0, 1, 0] },
    post: { bloom: 0.08 },
    setup(scene: Scene) {
      const p = scene.particles!;
      particles = p;
      scene.addEmitter('fire', { position: [-2.5, 0.62, 0] });
      scene.addEmitter('smoke', { position: [-2.5, 1.5, 0] });
      sparks = scene.addEmitter('sparks', { position: [2.2, 0.9, 0.6] });
      scene.addEmitter('mist', { position: [0, 0.15, 2.2] });
      burst = scene.addEmitter('burst', { position: [0, 1.6, -2.5] });
      mover = scene.add(cube);
      scene.addEmitter('trail', { parent: mover });
      scene.envIntensity = 0.5;
    },
    update(_scene: Scene, t: number) {
      // The particle clock follows the simulation time (it stops with it in shot mode, at hold).
      const p = particles!;
      p.timeScale = t > lastTime ? 1 : 0;
      lastTime = t;
      const a = t * 0.9;
      mover.position.set(Math.cos(a) * 3.2, 1.1 + 0.4 * Math.sin(2 * a), Math.sin(a) * 2.4);
      mover.quaternion.set(0, Math.sin(a), 0, Math.cos(a));
      const n = Math.floor(t / 2);
      if (n !== lastBurst) {
        lastBurst = n;
        burst.position.set(-1 + (n % 3), 1.4 + 0.3 * (n % 2), -2.5);
        burst.burst(300);
      }
      sparks.quaternion.set(0, Math.sin(0.2 * Math.sin(t)), 0, Math.cos(0.2 * Math.sin(t)));
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0.6, 3.2, 8.2, 0, 1.0, 0);
    },
  };
}
