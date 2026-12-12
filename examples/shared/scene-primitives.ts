// `scene=primitives`: every primitive of src/asset/primitives.ts (three.js's geometry classes with their parameters)
// and models composed of them (src/asset/model.ts), under a shadowed spot light. Each textured primitive carries the
// UV grid (red rising with u, green with v, a white marker in the image's top-left cell, so a flipped v shows as a
// marker at the bottom of a face) and the rivet normal map (a wrong tangent frame lights the rivets from below).
//   back row     sphere, cylinder, cone, capsule, torus, torus knot, a lathe (a vase), a tube along a closed
//                Catmull-Rom curve
//   middle row   box (its +z face towards the camera, marker top left), tetrahedron, octahedron, icosahedron,
//                dodecahedron (detail 0: flat normals), an icosahedron of detail 3 (smooth), a polyhedron of your own
//                (a triangular bipyramid)
//   front row    plane, circle and ring (double-sided, upright); a cart: a box with a material per face (three.js's
//                groups: grid on the sides, clay on top and bottom), a model of a wheel added four times, the two far
//                ones through a group mirrored across the cart's length; a toy robot: flat-shaded, vertex-coloured
//                parts in nested groups, a head stretched per axis, an arm mirrored by its group, a tube antenna,
//                spawned and turning
// The primitives are statics (merged); the robot is a dynamic instance.

import { createModel, geometry, buildMesh, type Scene } from '../../src/engine.ts';
import { lookAt, type Camera } from '../../src/scene-contract/camera.ts';
import { bitmapTexture, checker, rivetNormal, uvGrid } from './texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, type DemoScene } from './content.ts';

const g = geometry;
const ROBOT_X = 3.6;

export async function buildPrimitivesScene(): Promise<DemoScene> {
  const c = contentBuilder();
  // Material 0, the default of model.add: white, so the vertex colours of the robot's parts are its colours.
  const mPaint = addMaterial(c, { name: 'paint', baseColorFactor: [1, 1, 1, 1], roughnessFactor: 0.5 });
  const tFloor = addTexture(c, await bitmapTexture('floor', 'baseColor', 256, checker(8, 256, [150, 146, 140], [110, 106, 100])));
  const tGrid = addTexture(c, await bitmapTexture('uv grid', 'baseColor', 256, uvGrid(256)));
  const tRivets = addTexture(c, await bitmapTexture('rivets', 'normal', 256, rivetNormal(256, 4, 2)));
  const mFloor = addMaterial(c, { name: 'floor', baseColorTexture: tFloor, roughnessFactor: 0.9, uvScaleOffset: [4, 4, 0, 0] });
  const mGrid = addMaterial(c, { name: 'grid', baseColorTexture: tGrid, normalTexture: tRivets, roughnessFactor: 0.45 });
  const mGridBoth = addMaterial(c, { name: 'grid, both sides', baseColorTexture: tGrid, normalTexture: tRivets, roughnessFactor: 0.45, doubleSided: true });
  const mClay = addMaterial(c, { name: 'clay', baseColorFactor: [0.75, 0.42, 0.3, 1], roughnessFactor: 0.55 });

  // The floor: three's PlaneGeometry faces +z; turned by −90° about x it faces up.
  addStatic(c, { mesh: addMesh(c, createModel().add(g.plane(14, 10), { rotation: [-Math.PI / 2, 0, 0], material: mFloor }).build('floor')) });

  // A primitive straight into buildMesh, placed as a static.
  const put = (name: string, shape: geometry.Geometry, x: number, y: number, z: number, material = mGrid): void => {
    addStatic(c, { mesh: addMesh(c, buildMesh({ name, ...shape, material })), position: [x, y, z] });
  };

  // Back row: round solids, a lathe and a tube.
  const back = -3;
  put('sphere', g.sphere({ radius: 0.55 }), -5.25, 0.55, back);
  put('cylinder', g.cylinder({ radius: 0.45, height: 1.1 }), -3.75, 0.55, back);
  put('cone', g.cone({ radius: 0.5, height: 1.1 }), -2.25, 0.55, back);
  put('capsule', g.capsule({ radius: 0.35, height: 0.6, capSegments: 6, radialSegments: 24 }), -0.75, 0.65, back);
  addStatic(c, {
    mesh: addMesh(c, createModel().add(g.torus(0.42, 0.16, 16, 48), { material: mGrid }).build('torus')),
    position: [0.75, 0.6, back],
  });
  put('torus knot', g.torusKnot({ radius: 0.34, tube: 0.11, tubularSegments: 128, radialSegments: 12 }), 2.25, 0.65, back);
  const vase: [number, number][] = [[0, 0], [0.3, 0.02], [0.42, 0.25], [0.35, 0.6], [0.2, 0.85], [0.26, 1.05], [0.24, 1.1]];
  put('vase', g.lathe(vase, 32), 3.75, 0, back, mGridBoth);
  // A closed loop around y that rises and falls twice.
  const loop = g.catmullRomCurve(Array.from({ length: 8 }, (_, i) => {
    const a = (i / 8) * Math.PI * 2;
    return [0.5 * Math.cos(a), 0.55 + 0.3 * Math.sin(2 * a), 0.5 * Math.sin(a)];
  }), true);
  put('tube', g.tube(loop, { tubularSegments: 96, radius: 0.09, radialSegments: 12, closed: true }), 5.25, 0, back);

  // Middle row: a box and the polyhedra.
  const mid = -0.8;
  put('box', g.box(0.9, 0.9, 0.9, 2, 2, 2), -4.5, 0.45, mid);
  put('tetrahedron', g.tetrahedron(0.6), -3, 0.25, mid);
  put('octahedron', g.octahedron(0.55), -1.5, 0.55, mid);
  put('icosahedron', g.icosahedron(0.55), 0, 0.55, mid);
  put('dodecahedron', g.dodecahedron(0.55), 1.5, 0.55, mid);
  put('geodesic sphere', g.icosahedron(0.55, 3), 3, 0.55, mid);
  const bipyramid = g.polyhedron(
    [1, 0, 0, -0.5, 0, 0.866, -0.5, 0, -0.866, 0, 1.3, 0, 0, -1.3, 0],
    [0, 3, 1, 1, 3, 2, 2, 3, 0, 0, 1, 4, 1, 2, 4, 2, 0, 4],
    0.6,
  );
  put('bipyramid', bipyramid, 4.5, 0.6, mid);

  // Front row: flat shapes, upright and double-sided.
  const front = 2.2;
  put('plane', g.plane(1, 1, 2, 2), -4.6, 0.55, front, mGridBoth);
  put('circle', g.circle(0.5, 32), -3.4, 0.55, front, mGridBoth);
  put('ring', g.ring(0.25, 0.5, 32, 2), -2.2, 0.55, front, mGridBoth);

  // A cart: one box with a material per face (+x, −x, +y, −y, +z, −z), a wheel model added four times, the far pair
  // through a group mirrored across the cart's length (so its triangles are reversed and stay counter-clockwise).
  const wheel = createModel()
    .add(g.cylinder(0.28, 0.28, 0.12, 24), { rotation: [Math.PI / 2, 0, 0], material: mClay })
    .add(g.cylinder(0.1, 0.1, 0.16, 12), { rotation: [Math.PI / 2, 0, 0], material: mGrid });
  const cart = createModel().add(g.box(1.6, 0.5, 0.9), { position: [0, 0.65, 0], material: [mGrid, mGrid, mClay, mClay, mGrid, mGrid] });
  for (const side of [1, -1]) {
    const axle = cart.group({ position: [0, 0.28, 0], scale: [1, 1, side] });
    for (const x of [-0.55, 0.55]) axle.add(wheel, { position: [x, 0, 0.5] });
  }
  addStatic(c, { mesh: addMesh(c, cart.build('cart')), position: [0.2, 0, front] });

  // A toy robot: flat shading and vertex colours, parts in nested groups.
  const robot = createModel();
  robot.add(g.box(0.7, 0.8, 0.45), { position: [0, 0.95, 0], color: 0x4a7bd0 });
  robot.add(g.cylinder(0.16, 0.2, 0.25, 8), { position: [0, 0.42, 0], color: 0x404040 });
  robot.add(g.torus(0.3, 0.08, 6, 16), { position: [0, 0.22, 0], rotation: [Math.PI / 2, 0, 0], color: 0x2b2b2b });
  const head = robot.group({ position: [0, 1.55, 0] });
  head.add(g.sphere(0.3, 12, 8), { scale: [1.2, 0.85, 1], color: '#e8c27a' });
  for (const x of [-0.12, 0.12]) head.add(g.icosahedron(0.06), { position: [x, 0.04, 0.26], color: [0.05, 0.05, 0.05] });
  head.add(g.tube(g.quadraticBezierCurve([0, 0.2, 0], [0.05, 0.45, 0], [0.18, 0.55, 0.05]), 12, 0.02, 5), { color: 0xc0c0c0 });
  head.add(g.octahedron(0.06), { position: [0.18, 0.55, 0.05], color: 0xff3020 });
  for (const side of [1, -1]) {
    // The left arm is the right one mirrored by its group: one description, both sides.
    const arm = robot.group({ position: [0, 1.2, 0], scale: [side, 1, 1] }).group({ position: [0.42, 0, 0], rotation: [0, 0, 0.35] });
    arm.add(g.capsule(0.08, 0.4, 3, 8), { position: [0.05, -0.25, 0], color: 0x4a7bd0 });
    arm.add(g.cone(0.12, 0.18, 8), { position: [0.05, -0.62, 0], rotation: [Math.PI, 0, 0], color: 0xffb020 });
  }
  const robotMesh = addMesh(c, robot.build('robot', { flat: true }));
  if (mPaint !== 0) throw new Error('the robot is drawn with material 0');

  c.lights.push(
    { kind: 'spot', position: [0.5, 7, 5], direction: [-0.08, -1, -0.62], color: [1, 0.95, 0.86], intensity: 160, range: 18, innerAngle: 0.6, outerAngle: 0.95, layer: 0, castShadows: true },
    { kind: 'point', position: [-5, 3, 3], color: [0.6, 0.75, 1], intensity: 10, range: 12, layer: 0 },
  );

  let robotHandle = 0;
  return {
    content: finishContent(c),
    options: { dynamicCapacity: 8 },
    envIntensity: 0.35,
    exposure: 1,
    orbit: { yaw: 0, pitch: 0.45, distance: 9.5, target: [0, 0.4, -0.5] },
    setup(scene: Scene) {
      robotHandle = scene.spawn(robotMesh);
      scene.setTransform(robotHandle, ROBOT_X, 0, front, 0, 0, 0, 1, 1);
    },
    update(scene: Scene, t: number) {
      const a = 0.6 * Math.sin(t * 0.8) - 0.3;
      scene.setTransform(robotHandle, ROBOT_X, 0, front, 0, Math.sin(a / 2), 0, Math.cos(a / 2), 1);
    },
    shotCamera(camera: Camera) {
      lookAt(camera, 0, 4.4, 8.6, 0, 0.5, -0.4);
    },
  };
}
