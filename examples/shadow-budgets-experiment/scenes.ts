// The scenes of the shadow-budgets experiment. Everything is placed by index from a fixed seed, and everything
// that moves is a function of the frame number, so two runs of a scene draw the same frames.
import { box, cylinder, sphere } from '../../src/asset/primitives.ts';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { buildClusterMesh } from '../../src/cluster-lod/index.ts';
import { lookAt, type Camera, type Instance, type Light, type MeshDesc, type Scene, type SceneContent, type StaticInstanceDesc, type LightDesc } from '../../src/index.ts';
import { createRng } from '../../src/core/math/scalar.ts';

export type SceneName = 'city' | 'drive' | 'interior' | 'offcamera' | 'rocks';

export interface Built {
  readonly content: SceneContent;
  /** Spawns the movers once the scene exists. */
  start(scene: Scene): (frame: number, camera: Camera, throttle: number) => void;
  /** World points where casters meet the ground, for the contact windows. */
  readonly contacts: readonly (readonly [number, number, number])[];
  /** Triangles of the rock mesh as drawn in full and as cast. */
  readonly triangles?: readonly [number, number];
}

const GREY = { color: [0.75, 0.73, 0.7] as [number, number, number], roughness: 0.9, metallic: 0 };
const RED = { color: [0.6, 0.2, 0.15] as [number, number, number], roughness: 0.7, metallic: 0 };

function mesh(name: string, g: { positions: ArrayLike<number>; indices: ArrayLike<number>; normals?: ArrayLike<number> }): MeshDesc {
  return buildMesh({ name, positions: g.positions as never, indices: g.indices as never, normals: g.normals as never });
}

/** The sun's direction of travel at a frame: 0.05° a frame about the vertical, a day of two minutes. */
function sunDirection(frame: number): [number, number, number] {
  const a = 0.6 + frame * (Math.PI / 180) * 0.05;
  const x = Math.cos(a) * 0.55, y = -0.72, z = Math.sin(a) * 0.55, l = Math.hypot(x, y, z);
  return [x / l, y / l, z / l];
}

function sun(distance: number): LightDesc {
  return { kind: 'directional', name: 'sun', direction: sunDirection(0), color: [1, 0.95, 0.85], intensity: 3, castShadows: true, shadow: { distance } };
}

/** A street grid of towers with many small round props, a sun that moves, and eight cars. */
function city(drive: boolean): Built {
  const rng = createRng(7);
  const meshes = [mesh('ground', box(400, 1, 400)), mesh('tower', box(1, 1, 1)), mesh('post', cylinder(0.25, 0.25, 2, 48, 8)), mesh('bush', sphere(0.6, 40, 24)), mesh('car', box(2, 1, 4))];
  const statics: StaticInstanceDesc[] = [{ mesh: 0, position: [0, -0.5, 0] }];
  const contacts: [number, number, number][] = [];
  for (let gx = -8; gx <= 8; gx++) for (let gz = -12; gz <= 4; gz++) {
    const x = gx * 16 + 8, z = gz * 16, h = 4 + rng() * 14;
    statics.push({ mesh: 1, position: [x, h / 2, z], scale: [6, h, 6], material: 0 } as StaticInstanceDesc);
    contacts.push([x - 3, 0, z + 3]);
    for (let k = 0; k < 14; k++) {
      const px = x - 7 + rng() * 3, pz = z - 7 + rng() * 14, post = k % 2 === 0;
      statics.push({ mesh: post ? 2 : 3, position: [px, post ? 1 : 0.5, pz] });
      if (k < 4) contacts.push([px, 0, pz]);
    }
  }
  return {
    content: { meshes, materials: [GREY, RED], statics, lights: [sun(120)] },
    contacts,
    start(scene) {
      const cars: Instance[] = [];
      for (let i = 0; i < 8; i++) cars.push(scene.add(4, { material: 1 }));
      const light = scene.lights.sun as Light;
      return (frame, camera, throttle) => {
        if (frame % throttle === 0) light.direction.set(...sunDirection(frame));
        for (let i = 0; i < cars.length; i++) cars[i].position.set((i - 4) * 16, 0.5, 20 - ((frame * 0.3 + i * 23) % 160));
        const z = drive ? 30 - frame * 0.25 : 30;
        lookAt(camera, 0, 9, z, 0, 2, z - 30);
      };
    },
  };
}

/** A hall with pillars, two swinging spots and two wandering point lights, all casting. */
function interior(): Built {
  const rng = createRng(11);
  const meshes = [mesh('floor', box(48, 1, 48)), mesh('wall', box(1, 1, 1)), mesh('pillar', cylinder(0.4, 0.4, 5, 48, 12)), mesh('pot', sphere(0.5, 48, 32))];
  const statics: StaticInstanceDesc[] = [{ mesh: 0, position: [0, -0.5, 0] }];
  for (const [x, z, sx, sz] of [[0, -20, 40, 1], [-20, 0, 1, 40], [20, 0, 1, 40]] as const) statics.push({ mesh: 1, position: [x, 3, z], scale: [sx, 6, sz] } as StaticInstanceDesc);
  const contacts: [number, number, number][] = [];
  for (let gx = -4; gx <= 4; gx++) for (let gz = -4; gz <= 3; gz++) {
    const x = gx * 4.4, z = gz * 4.4;
    statics.push({ mesh: 2, position: [x, 2.5, z] });
    contacts.push([x, 0, z]);
    for (let k = 0; k < 3; k++) {
      const px = x + 0.8 + rng() * 2.4, pz = z + 0.8 + rng() * 2.4;
      statics.push({ mesh: 3, position: [px, 0.5, pz] });
      contacts.push([px, 0, pz]);
    }
  }
  const spot = (name: string, x: number, z: number): LightDesc => ({ kind: 'spot', name, position: [x, 5.5, z], direction: [0, -1, 0], range: 18, innerAngle: 0.5, outerAngle: 0.8, color: [1, 0.85, 0.6], intensity: 120, castShadows: true });
  const point = (name: string, x: number, z: number): LightDesc => ({ kind: 'point', name, position: [x, 3, z], range: 11, color: [0.55, 0.7, 1], intensity: 35, castShadows: true });
  return {
    content: { meshes, materials: [GREY, RED], statics, lights: [spot('spotA', -9, -2), spot('spotB', 9, -11), point('pointA', 2, 2), point('pointB', -6, -13)] },
    contacts,
    start(scene) {
      const l = scene.lights as Record<string, Light>;
      return (frame, camera, throttle) => {
        if (frame % throttle === 0) {
          const t = frame / 60;
          l.spotA.direction.set(Math.sin(t * 1.3) * 0.5, -1, Math.cos(t * 0.9) * 0.4);
          l.spotB.direction.set(Math.cos(t * 1.1) * 0.5, -1, Math.sin(t * 0.7) * 0.4);
          l.pointA.position.set(2 + Math.sin(t) * 3, 3, 2 + Math.cos(t * 1.4) * 3);
          l.pointB.position.set(-6 + Math.cos(t * 0.8) * 3, 3, -13 + Math.sin(t * 1.2) * 3);
        }
        lookAt(camera, 0, 9, 17, 0, 0, -5);
      };
    },
  };
}

/** A courtyard seen from above; the towers and the flying slab that shade it stay behind the camera. */
function offcamera(): Built {
  const meshes = [mesh('ground', box(200, 1, 200)), mesh('tower', box(1, 1, 1)), mesh('post', cylinder(0.3, 0.3, 3, 48, 8)), mesh('slab', box(8, 0.5, 3))];
  const statics: StaticInstanceDesc[] = [{ mesh: 0, position: [0, -0.5, 0] }];
  const contacts: [number, number, number][] = [];
  for (let i = -5; i <= 5; i++) statics.push({ mesh: 1, position: [i * 6, 9, 14], scale: [2, 18, 2] } as StaticInstanceDesc);
  for (let gx = -12; gx <= 12; gx++) for (let gz = -20; gz <= 0; gz++) {
    statics.push({ mesh: 2, position: [gx * 2.5, 1.5, gz * 2.5] });
    contacts.push([gx * 2.5, 0, gz * 2.5]);
  }
  return {
    content: { meshes, materials: [GREY, RED], statics, lights: [{ ...sun(70), direction: [0.1, -0.6, -0.79] } as LightDesc] },
    contacts,
    start(scene) {
      const slab = scene.add(3, { material: 1 });
      const light = scene.lights.sun as Light;
      return (frame, camera, throttle) => {
        const a = frame * (Math.PI / 180) * 0.05;
        if (frame % throttle === 0) light.direction.set(0.1 + Math.sin(a) * 0.6, -0.6, -0.79);
        slab.position.set(Math.sin(frame / 25) * 18, 8, 10);
        lookAt(camera, 0, 8, 6, 0, 0, -14);
      };
    },
  };
}

/** Dense cluster-mesh rocks under a moving sun: where shadow draws are almost all triangles. */
function rocks(shadowError: number | undefined): Built {
  const rng = createRng(3);
  // A welded sphere: the icosahedron's faces share no vertex, which nothing can be collapsed across.
  const g = sphere(1, 160, 100);
  const positions = Float32Array.from(g.positions);
  for (let i = 0; i < positions.length; i += 3) {
    const [x, y, z] = [positions[i], positions[i + 1], positions[i + 2]];
    const k = 1 + 0.18 * Math.sin(5 * x + 2 * z) * Math.sin(4 * y - 3 * x) + 0.05 * Math.sin(17 * z + 11 * y) * Math.sin(13 * x);
    positions.set([x * k, y * k, z * k], i);
  }
  const rock = buildClusterMesh({ name: 'rock', positions, indices: g.indices, normals: g.normals!, uvs: g.uvs! }, { pixelError: 1, shadowError });
  if (rock.clusterLod === undefined) throw new Error(`rock did not simplify: ${rock.fallbackReason}`);
  const meshes: MeshDesc[] = [mesh('ground', box(300, 1, 300)), rock];
  const cast = rock.clusterLod.caster?.[1] ?? rock.submeshes[0].indexCount;
  const statics: StaticInstanceDesc[] = [{ mesh: 0, position: [0, -0.5, 0] }];
  const contacts: [number, number, number][] = [];
  for (let gx = -12; gx <= 12; gx++) for (let gz = -26; gz <= 2; gz++) {
    const x = gx * 4 + rng(), z = gz * 4 + rng(), s = 0.6 + rng() * 0.9;
    statics.push({ mesh: 1, position: [x, s * 0.7, z], scale: s });
    contacts.push([x, 0, z + s * 0.9]);
  }
  return {
    content: { meshes, materials: [GREY], statics, lights: [sun(100)] },
    contacts,
    triangles: [rock.submeshes[0].indexCount / 3, cast / 3],
    start(scene) {
      const light = scene.lights.sun as Light;
      return (frame, camera, throttle) => {
        if (frame % throttle === 0) light.direction.set(...sunDirection(frame));
        lookAt(camera, 0, 7, 16, 0, 0, -10);
      };
    },
  };
}

export function build(name: SceneName, shadowError?: number): Built {
  return name === 'interior' ? interior() : name === 'offcamera' ? offcamera() : name === 'rocks' ? rocks(shadowError) : city(name === 'drive');
}
