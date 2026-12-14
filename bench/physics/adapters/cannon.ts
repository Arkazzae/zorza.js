// cannon-es, the pure-JavaScript reference. SAP broad phase (its documented
// choice for many bodies), sleeping on. Settings: iterations →
// solver.iterations (default 10). No native cylinder: CANNON.Cylinder is a
// 16-sided convex polyhedron. No continuous collision. Ball joints =
// PointToPointConstraint; ray casts = world.raycastClosest.

import type { PhysicsAdapter, Settings } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';

export function createCannonAdapter(C: any): PhysicsAdapter {
  let world: any = null;
  let bodies: any[] = [];
  let from: any, to: any, result: any;
  let makeBody: (b: PBody) => any = () => null;
  let current: PScene | null = null;
  return {
    id: 'cannon', version: '0.20.0',
    supports: { rays: true, ccd: false, joints: true, cylinder: 'convex polyhedron, 16 sides' },
    unsupported(scene) {
      if (scene.check === 'ragdoll') return 'cannon-es lacks capsule shapes and hinge limits';
      if (scene.check === 'surface') return 'cannon-es lacks capsule shapes for the mixed pile';
      return null;
    },
    async init() {},
    build(scene: PScene, settings: Settings) {
      world = new C.World({ gravity: new C.Vec3(0, -9.81, 0), allowSleep: true });
      world.broadphase = new C.SAPBroadphase(world);
      if (settings.iterations) world.solver.iterations = settings.iterations;
      world.defaultContactMaterial.friction = scene.friction;
      world.defaultContactMaterial.restitution = scene.restitution;
      const cache = new Map<string, any>();
      const shapeOf = (s: PShape): any => {
        const key = JSON.stringify(s);
        let sh = cache.get(key);
        if (!sh) {
          if (s.kind !== 'box' && s.kind !== 'cylinder' && s.kind !== 'sphere') throw new Error(`cannon: unsupported shape ${s.kind}`);
          sh = s.kind === 'box' ? new C.Box(new C.Vec3(s.hx, s.hy, s.hz)) : s.kind === 'cylinder' ? new C.Cylinder(s.r, s.r, 2 * s.hh, 16) : new C.Sphere(s.r);
          cache.set(key, sh);
        }
        return sh;
      };
      makeBody = (b: PBody): any => {
        const body = new C.Body({ mass: b.dynamic ? b.mass : 0, type: b.dynamic ? C.Body.DYNAMIC : C.Body.STATIC, shape: b.shape.kind === 'compound' ? undefined : shapeOf(b.shape),
          position: new C.Vec3(b.p[0], b.p[1], b.p[2]), quaternion: new C.Quaternion(b.q[0], b.q[1], b.q[2], b.q[3]) });
        if (b.shape.kind === 'compound') {
          for (const c of b.shape.children) body.addShape(shapeOf(c.shape), new C.Vec3(...c.p), new C.Quaternion(...c.q));
        }
        if (b.v) body.velocity.set(b.v[0], b.v[1], b.v[2]);
        world.addBody(body);
        return body;
      };
      current = scene;
      // Bodies with a spawn step join the world later (spawn()).
      bodies = scene.bodies.map(b => (b.spawnStep ? null : makeBody(b)));
      for (const j of scene.joints) {
        const a = bodies[j.a], b = bodies[j.b];
        const anchor = new C.Vec3(j.anchor[0], j.anchor[1], j.anchor[2]);
        const pa = a.pointToLocalFrame(anchor), pb = b.pointToLocalFrame(anchor);
        world.addConstraint(new C.PointToPointConstraint(a, pa, b, pb));
      }
      from = new C.Vec3(); to = new C.Vec3(); result = new C.RaycastResult();
    },
    // world.step(dt) with one argument is one fixed step (fixedStep() reads the wall clock).
    step() { world.step(1 / 60); },
    castRays(rays, count, maxDist, hits) {
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        from.set(rays[o], rays[o + 1], rays[o + 2]);
        to.set(rays[o] + rays[o + 3] * maxDist, rays[o + 1] + rays[o + 4] * maxDist, rays[o + 2] + rays[o + 5] * maxDist);
        result.reset();
        hits[i] = world.raycastClosest(from, to, { skipBackfaces: true }, result) ? result.distance : -1;
      }
    },
    spawn(i) { bodies[i] = makeBody(current!.bodies[i]); },
    pose(i, out) {
      const p = bodies[i].position, q = bodies[i].quaternion;
      out[0] = p.x; out[1] = p.y; out[2] = p.z; out[3] = q.x; out[4] = q.y; out[5] = q.z; out[6] = q.w;
    },
    awake(i) { return bodies[i].type === C.Body.DYNAMIC && bodies[i].sleepState !== C.Body.SLEEPING; },
    describe() { return { solverIterations: world.solver.iterations, broadphase: 'SAP', allowSleep: true }; },
    dispose() { world = null; },
  };
}
