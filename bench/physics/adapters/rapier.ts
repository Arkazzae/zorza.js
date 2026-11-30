// Rapier 3D (@dimforge/rapier3d-compat, and its SIMD build). Settings:
// iterations → integrationParameters.numSolverIterations (default 4 in 0.21),
// pgs → numInternalPgsIterations. Native cylinder; CCD per body
// (setCcdEnabled); ball joints = spherical impulse joints; ray casts =
// world.castRay (closest hit, solid).

import type { PhysicsAdapter, Settings } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';

export function createRapierAdapter(R: any, id: string): PhysicsAdapter {
  let world: any = null;
  let bodies: any[] = [];
  let ray: any = null;
  let makeBody: (b: PBody) => any = () => null;
  let current: PScene | null = null;
  return {
    id,
    // version() needs the module instantiated.
    get version() { try { return R.version(); } catch { return '?'; } },
    supports: { rays: true, ccd: true, joints: true, cylinder: 'native cylinder' },
    async init() { await R.init(); },
    build(scene: PScene, settings: Settings) {
      world = new R.World({ x: 0, y: -9.81, z: 0 });
      world.timestep = 1 / 60;
      if (settings.iterations) world.integrationParameters.numSolverIterations = settings.iterations;
      if (settings.pgs) world.integrationParameters.numInternalPgsIterations = settings.pgs;
      // Rapier's tolerances are relative to lengthUnit (1 m by default); millimetre-scale contacts need a smaller one.
      if (settings.lengthUnit) world.integrationParameters.lengthUnit = settings.lengthUnit;
      const collider = (s: PShape): any => s.kind === 'box' ? R.ColliderDesc.cuboid(s.hx, s.hy, s.hz) : s.kind === 'cylinder' ? R.ColliderDesc.cylinder(s.hh, s.r) : R.ColliderDesc.ball(s.r);
      makeBody = (b: PBody): any => {
        const desc = (b.dynamic ? R.RigidBodyDesc.dynamic() : R.RigidBodyDesc.fixed())
          .setTranslation(b.p[0], b.p[1], b.p[2]).setRotation({ x: b.q[0], y: b.q[1], z: b.q[2], w: b.q[3] });
        if (b.v) desc.setLinvel(b.v[0], b.v[1], b.v[2]);
        if (b.ccd) desc.setCcdEnabled(true);
        const body = world.createRigidBody(desc);
        const c = collider(b.shape).setFriction(scene.friction).setRestitution(scene.restitution);
        if (b.dynamic) c.setMass(b.mass);
        world.createCollider(c, body);
        return body;
      };
      current = scene;
      // Bodies with a spawn step join the world later (spawn()).
      bodies = scene.bodies.map(b => (b.spawnStep ? null : makeBody(b)));
      for (const j of scene.joints) {
        const a = bodies[j.a], b = bodies[j.b];
        const local = (body: any, w: number[]): { x: number; y: number; z: number } => {
          const t = body.translation(), q = body.rotation();
          // inverse-rotate (w - t) by q
          const vx = w[0] - t.x, vy = w[1] - t.y, vz = w[2] - t.z;
          const qx = -q.x, qy = -q.y, qz = -q.z, qw = q.w;
          const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
          return { x: vx + qw * tx + (qy * tz - qz * ty), y: vy + qw * ty + (qz * tx - qx * tz), z: vz + qw * tz + (qx * ty - qy * tx) };
        };
        world.createImpulseJoint(R.JointData.spherical(local(a, j.anchor), local(b, j.anchor)), a, b, true);
      }
      ray = new R.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
    },
    step() { world.step(); },
    castRays(rays, count, maxDist, hits) {
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        ray.origin.x = rays[o]; ray.origin.y = rays[o + 1]; ray.origin.z = rays[o + 2];
        ray.dir.x = rays[o + 3]; ray.dir.y = rays[o + 4]; ray.dir.z = rays[o + 5];
        const hit = world.castRay(ray, maxDist, true);
        hits[i] = hit ? hit.timeOfImpact : -1;
      }
    },
    spawn(i) { bodies[i] = makeBody(current!.bodies[i]); },
    pose(i, out) {
      const t = bodies[i].translation(), q = bodies[i].rotation();
      out[0] = t.x; out[1] = t.y; out[2] = t.z; out[3] = q.x; out[4] = q.y; out[5] = q.z; out[6] = q.w;
    },
    awake(i) { return bodies[i].isDynamic() && !bodies[i].isSleeping(); },
    describe() {
      const p = world.integrationParameters;
      // lengthUnit scales the allowed penetration, the prediction distance and the sleep threshold.
      return { numSolverIterations: p.numSolverIterations, numInternalPgsIterations: p.numInternalPgsIterations, lengthUnit: p.lengthUnit, maxCcdSubsteps: p.maxCcdSubsteps,
        allowedPenetration: p.normalizedAllowedLinearError * p.lengthUnit, predictionDistance: p.normalizedPredictionDistance * p.lengthUnit };
    },
    dispose() { world?.free(); world = null; },
  };
}
