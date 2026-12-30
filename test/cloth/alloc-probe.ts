// Run by alloc.test.ts in a process of its own: the bytes that steady steps of cloth allocate, hanging free and in
// front of a wall of a physics world.
import { fabrics } from '../../src/cloth/fabric.ts';
import { createClothWorld } from '../../src/cloth/index.ts';
import { createClothWorld as createSimulation } from '../../src/cloth/simulation.ts';
import { Surface } from '../../src/cloth/surface.ts';
import { boxShape, World } from '../../src/physics/index.ts';
import { createCamera, updateCamera } from '../../src/scene-contract/camera.ts';
import { fakeScene } from './scene.ts';

/** Four curtains 3 cm in front of a wall, or free in a wind, and a capsule that stands in one. */
function curtains(wall: 'none' | 'box'): () => void {
  const physics = wall === 'none' ? undefined : new World();
  physics?.createBody({ type: 'static', position: [4.5, 1.5, -0.13], shape: boxShape(20, 6, 0.2) });
  const world = createClothWorld({ world: physics, wind: [1, 0, 2] }), scene = fakeScene();
  for (let i = 0; i < 4; i++) world.add({ columns: 12, rows: 16, width: 2, height: 2.6, position: [i * 3, 2.8, 0] }).draw(scene, 0);
  world.addCapsule([0, 0.3, 0], [0, 1.6, 0], 0.3);
  return () => {
    world.fixedStep();
    world.write();
  };
}

/** A net that spans several patches writes them all into the same block of joints. */
function patches(): () => void {
  const columns = 33, rows = 17, rest = new Float64Array(columns * rows * 3);
  for (let i = 0; i < columns * rows; i++) {
    rest[i * 3] = i % columns * 0.1;
    rest[i * 3 + 1] = -Math.floor(i / columns) * 0.1;
  }
  const net = new Surface(rest, columns, rows), pose = rest.slice(), origin = new Float64Array(3);
  const joints = new Float32Array((columns * rows + 1) * 12);
  return () => {
    pose[2] += 0.0001;
    net.write(pose, origin, joints, 12);
  };
}

/** Rank the net in a view, solve it in a draught against a capsule and write the resulting pose. */
function simulation(): () => void {
  const camera = createCamera(), world = createSimulation({ floor: 0 });
  updateCamera(camera, 1.6);
  const cloth = world.add({ columns: 9, rows: 15, width: 0.6, height: 1, position: [0, 1, 0], fabric: fabrics.cotton });
  cloth.wind.set([0, 0, 1.5]);
  world.addCapsule([0, 0.3, 0], [0, 0.6, 0], 0.1);
  const joints = new Float32Array(cloth.fine.count * 12);
  return () => {
    world.look(camera);
    world.step(1 / 60);
    cloth.write(joints, 0);
  };
}

/** Switch nets in a gust in front of a physics wall while a capsule moves through the sheet. */
function moving(): () => void {
  const physics = new World();
  physics.createBody({ type: 'static', position: [0, 0.5, 0.15], shape: boxShape(4, 4, 0.1) });
  const world = createSimulation({ world: physics, wind: [0, 0, 1.5] });
  const cloth = world.add({ columns: 9, rows: 15, width: 0.6, height: 1, position: [0, 1, 0], fabric: fabrics.cotton });
  const capsule = world.addCapsule([0, 0.5, -0.5], [0, 0.5, -0.5], 0.1, { wake: true });
  let frame = 0;
  return () => {
    if (frame % 30 === 0) cloth.setDetail(frame % 60 === 0 ? 'fine' : 'coarse');
    capsule.set(0, 0.5, 0.2 - Math.abs(frame++ % 60 - 30) * 0.025);
    world.step(1 / 60);
  };
}

/** Wide cells going from fold to fold under wind, including the search for self contact. */
function free(): () => void {
  const world = createSimulation({ wind: [1, 0, 2] });
  world.add({ columns: 11, rows: 15, width: 2, height: 2.8, fabric: fabrics.cotton });
  return () => { world.step(1 / 60); };
}

const gc = (globalThis as { gc?: () => void }).gc!;
const out: Record<string, number> = {};
for (const wall of ['none', 'box', 'patches', 'simulation', 'moving', 'free'] as const) {
  const one = wall === 'free' ? free() : wall === 'moving' ? moving() : wall === 'simulation' ? simulation() : wall === 'patches' ? patches() : curtains(wall);
  for (let i = 0; i < 900; i++) one();
  let least = Infinity;
  for (let batch = 0; batch < 6; batch++) {
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 300; i++) one();
    least = Math.min(least, (process.memoryUsage().heapUsed - before) / 300);
  }
  out[wall] = least;
}
console.log(JSON.stringify(out));
