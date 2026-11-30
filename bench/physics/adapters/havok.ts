// Havok (@babylonjs/havok, the WebAssembly build Babylon.js uses), through its
// flat HP_* interface. It exposes no solver-iteration or substep setting and
// no per-body continuous-collision switch, so it runs one configuration
// (HP_World_SetIdealStepTime 1/60). Native cylinder; ball joints = a
// constraint with the three linear axes locked; ray casts = query collector.

import type { PhysicsAdapter, Settings } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';

export function createHavokAdapter(factory: (opts?: Record<string, unknown>) => Promise<any>, factoryOptions: Record<string, unknown> = {}): PhysicsAdapter {
  let HK: any;
  let world: any = null;
  let bodies: any[] = [];
  let collector: any = null;
  const filter = [0xffffffff, 0xffffffff];
  const ok = (r: any): any => {
    const res = Array.isArray(r) ? r[0] : r;
    if (res !== HK.Result.RESULT_OK) throw new Error(`havok: call failed (${res})`);
    return Array.isArray(r) ? r[1] : undefined;
  };
  let makeBody: (b: PBody) => any = () => null;
  let current: PScene | null = null;
  return {
    id: 'havok', version: '1.3.14',
    supports: { rays: true, ccd: false, joints: true, cylinder: 'native cylinder' },
    async init() { HK = await factory(factoryOptions); },
    build(scene: PScene, _settings: Settings) {
      world = ok(HK.HP_World_Create());
      HK.HP_World_SetGravity(world, [0, -9.81, 0]);
      HK.HP_World_SetIdealStepTime(world, 1 / 60);
      const material = [scene.friction, scene.friction, scene.restitution, HK.MaterialCombine.ARITHMETIC_MEAN, HK.MaterialCombine.ARITHMETIC_MEAN];
      const cache = new Map<string, any>();
      const shapeOf = (s: PShape): any => {
        const key = JSON.stringify(s);
        let sh = cache.get(key);
        if (!sh) {
          sh = s.kind === 'box' ? ok(HK.HP_Shape_CreateBox([0, 0, 0], [0, 0, 0, 1], [2 * s.hx, 2 * s.hy, 2 * s.hz]))
            : s.kind === 'cylinder' ? ok(HK.HP_Shape_CreateCylinder([0, -s.hh, 0], [0, s.hh, 0], s.r))
              : ok(HK.HP_Shape_CreateSphere([0, 0, 0], s.r));
          HK.HP_Shape_SetMaterial(sh, material);
          cache.set(key, sh);
        }
        return sh;
      };
      makeBody = (b: PBody): any => {
        const body = ok(HK.HP_Body_Create());
        const sh = shapeOf(b.shape);
        HK.HP_Body_SetShape(body, sh);
        HK.HP_Body_SetMotionType(body, b.dynamic ? HK.MotionType.DYNAMIC : HK.MotionType.STATIC);
        if (b.dynamic) {
          const mp = ok(HK.HP_Shape_BuildMassProperties(sh));
          mp[1] = b.mass; // inertia is stored per unit mass
          HK.HP_Body_SetMassProperties(body, mp);
        }
        HK.HP_Body_SetQTransform(body, [[b.p[0], b.p[1], b.p[2]], [b.q[0], b.q[1], b.q[2], b.q[3]]]);
        if (b.v) HK.HP_Body_SetLinearVelocity(body, [b.v[0], b.v[1], b.v[2]]);
        HK.HP_World_AddBody(world, body, false);
        return body;
      };
      current = scene;
      // Bodies with a spawn step join the world later (spawn()).
      bodies = scene.bodies.map(b => (b.spawnStep ? null : makeBody(b)));
      for (const j of scene.joints) {
        const c = ok(HK.HP_Constraint_Create());
        const a = bodies[j.a], b = bodies[j.b];
        const local = (body: any): number[] => {
          const [t, q] = ok(HK.HP_Body_GetQTransform(body));
          const vx = j.anchor[0] - t[0], vy = j.anchor[1] - t[1], vz = j.anchor[2] - t[2];
          const qx = -q[0], qy = -q[1], qz = -q[2], qw = q[3];
          const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
          return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)];
        };
        HK.HP_Constraint_SetParentBody(c, a);
        HK.HP_Constraint_SetChildBody(c, b);
        HK.HP_Constraint_SetAnchorInParent(c, local(a), [1, 0, 0], [0, 1, 0]);
        HK.HP_Constraint_SetAnchorInChild(c, local(b), [1, 0, 0], [0, 1, 0]);
        for (const axis of [HK.ConstraintAxis.LINEAR_X, HK.ConstraintAxis.LINEAR_Y, HK.ConstraintAxis.LINEAR_Z]) HK.HP_Constraint_SetAxisMode(c, axis, HK.ConstraintAxisLimitMode.LOCKED);
        HK.HP_Constraint_SetCollisionsEnabled(c, 0);
        HK.HP_Constraint_SetEnabled(c, 1);
      }
      collector = ok(HK.HP_QueryCollector_Create(1));
    },
    step() { HK.HP_World_Step(world, 1 / 60); },
    castRays(rays, count, maxDist, hits) {
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        const start = [rays[o], rays[o + 1], rays[o + 2]];
        const end = [rays[o] + rays[o + 3] * maxDist, rays[o + 1] + rays[o + 4] * maxDist, rays[o + 2] + rays[o + 5] * maxDist];
        HK.HP_World_CastRayWithCollector(world, collector, [start, end, filter, false, [BigInt(0)]]);
        const n = ok(HK.HP_QueryCollector_GetNumHits(collector));
        if (n > 0) {
          const hit = ok(HK.HP_QueryCollector_GetCastRayResult(collector, 0));
          hits[i] = hit[0] * maxDist;
        } else hits[i] = -1;
      }
    },
    spawn(i) { bodies[i] = makeBody(current!.bodies[i]); },
    pose(i, out) {
      const [t, q] = ok(HK.HP_Body_GetQTransform(bodies[i]));
      out[0] = t[0]; out[1] = t[1]; out[2] = t[2]; out[3] = q[0]; out[4] = q[1]; out[5] = q[2]; out[6] = q[3];
    },
    awake(i) { return ok(HK.HP_Body_GetMotionType(bodies[i])) === HK.MotionType.DYNAMIC && ok(HK.HP_Body_GetActivationState(bodies[i])) === HK.ActivationState.ACTIVE; },
    describe() { return { solverSettings: 'not exposed by the HP_* interface (engine defaults)', idealStepTime: 1 / 60 }; },
    dispose() { if (world) HK.HP_World_Release(world); world = null; },
  };
}
