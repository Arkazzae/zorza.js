// Jolt Physics (jolt-physics, single-threaded wasm-compat build; the npm
// builds have WebAssembly SIMD only in the multithreaded flavours). Two object
// layers (static, moving) as in Jolt's examples. Settings: velocity → mNumVelocitySteps
// (default 10), position → mNumPositionSteps (default 2), collision → collision steps
// per Update (default 1). Native cylinder with a 0.5 mm convex radius (Jolt's
// default 5 cm exceeds a thin cylinder's half height); CCD = EMotionQuality_LinearCast;
// ball joints = PointConstraint; ray casts = NarrowPhaseQuery.CastRay with a
// closest-hit collector.

import type { PhysicsAdapter, Settings } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';

export function createJoltAdapter(init: (opts?: Record<string, unknown>) => Promise<any>): PhysicsAdapter {
  let J: any;
  let jolt: any = null, system: any = null, bi: any = null;
  let ids: any[] = [];
  let collisionSteps = 1;
  let rayObjs: any = null;
  const L_STATIC = 0, L_MOVING = 1;
  let makeBody: (b: PBody) => any = () => null;
  let current: PScene | null = null;
  return {
    id: 'jolt', version: '1.1.2',
    supports: { rays: true, ccd: true, joints: true, cylinder: 'native cylinder (0.5 mm convex radius)' },
    async init() { J = await init(); },
    build(scene: PScene, settings: Settings) {
      const js = new J.JoltSettings();
      js.mMaxBodies = scene.bodies.length + 16;
      js.mMaxBodyPairs = Math.max(65536, scene.bodies.length * 16);
      js.mMaxContactConstraints = Math.max(10240, scene.bodies.length * 8);
      const pairs = new J.ObjectLayerPairFilterTable(2);
      pairs.EnableCollision(L_STATIC, L_MOVING);
      pairs.EnableCollision(L_MOVING, L_MOVING);
      const bpStatic = new J.BroadPhaseLayer(0), bpMoving = new J.BroadPhaseLayer(1);
      const bpi = new J.BroadPhaseLayerInterfaceTable(2, 2);
      bpi.MapObjectToBroadPhaseLayer(L_STATIC, bpStatic);
      bpi.MapObjectToBroadPhaseLayer(L_MOVING, bpMoving);
      js.mObjectLayerPairFilter = pairs;
      js.mBroadPhaseLayerInterface = bpi;
      js.mObjectVsBroadPhaseLayerFilter = new J.ObjectVsBroadPhaseLayerFilterTable(bpi, 2, pairs, 2);
      jolt = new J.JoltInterface(js);
      J.destroy(js);
      system = jolt.GetPhysicsSystem();
      bi = system.GetBodyInterface();
      system.SetGravity(new J.Vec3(0, -9.81, 0));
      const ps = system.GetPhysicsSettings();
      if (settings.velocity) ps.mNumVelocitySteps = settings.velocity;
      if (settings.position) ps.mNumPositionSteps = settings.position;
      // Jolt's default penetration slop (2 cm) is larger than a thin cylinder; millimetre-scale contacts need a smaller one.
      if (settings.slop) ps.mPenetrationSlop = settings.slop;
      system.SetPhysicsSettings(ps);
      collisionSteps = settings.collision ?? 1;
      const cache = new Map<string, any>();
      const shapeOf = (s: PShape): any => {
        const key = JSON.stringify(s);
        let sh = cache.get(key);
        if (!sh) {
          sh = s.kind === 'box' ? new J.BoxShape(new J.Vec3(s.hx, s.hy, s.hz), s.sharp ? 0 : Math.min(0.05, 0.5 * Math.min(s.hx, s.hy, s.hz)), null)
            : s.kind === 'cylinder' ? new J.CylinderShape(s.hh, s.r, Math.min(0.0005, 0.5 * s.hh), null)
              : new J.SphereShape(s.r, null);
          sh.AddRef();
          cache.set(key, sh);
        }
        return sh;
      };
      makeBody = (b: PBody): any => {
        const cs = new J.BodyCreationSettings(shapeOf(b.shape), new J.RVec3(b.p[0], b.p[1], b.p[2]), new J.Quat(b.q[0], b.q[1], b.q[2], b.q[3]),
          b.dynamic ? J.EMotionType_Dynamic : J.EMotionType_Static, b.dynamic ? L_MOVING : L_STATIC);
        cs.mFriction = scene.friction;
        cs.mRestitution = scene.restitution;
        if (b.dynamic) {
          cs.mOverrideMassProperties = J.EOverrideMassProperties_CalculateInertia;
          cs.mMassPropertiesOverride.mMass = b.mass;
        }
        if (b.ccd) cs.mMotionQuality = J.EMotionQuality_LinearCast;
        if (b.v) cs.mLinearVelocity = new J.Vec3(b.v[0], b.v[1], b.v[2]);
        const body = bi.CreateBody(cs);
        J.destroy(cs);
        bi.AddBody(body.GetID(), b.dynamic ? J.EActivation_Activate : J.EActivation_DontActivate);
        return body;
      };
      current = scene;
      // Bodies with a spawn step join the world later (spawn()).
      ids = scene.bodies.map(b => (b.spawnStep ? null : makeBody(b)));
      for (const j of scene.joints) {
        const c = new J.PointConstraintSettings();
        c.mSpace = J.EConstraintSpace_WorldSpace;
        c.mPoint1 = new J.RVec3(j.anchor[0], j.anchor[1], j.anchor[2]);
        c.mPoint2 = new J.RVec3(j.anchor[0], j.anchor[1], j.anchor[2]);
        system.AddConstraint(c.Create(ids[j.a], ids[j.b]));
      }
      rayObjs = {
        ray: new J.RRayCast(), settings: new J.RayCastSettings(), collector: new J.CastRayClosestHitCollisionCollector(),
        bp: new J.DefaultBroadPhaseLayerFilter(jolt.GetObjectVsBroadPhaseLayerFilter(), L_MOVING),
        obj: new J.DefaultObjectLayerFilter(jolt.GetObjectLayerPairFilter(), L_MOVING),
        body: new J.BodyFilter(), shape: new J.ShapeFilter(),
      };
    },
    step() { jolt.Step(1 / 60, collisionSteps); },
    castRays(rays, count, maxDist, hits) {
      const r = rayObjs, q = system.GetNarrowPhaseQuery();
      for (let i = 0; i < count; i++) {
        const o = i * 6;
        r.ray.mOrigin.Set(rays[o], rays[o + 1], rays[o + 2]);
        r.ray.mDirection.Set(rays[o + 3] * maxDist, rays[o + 4] * maxDist, rays[o + 5] * maxDist);
        r.collector.Reset();
        q.CastRay(r.ray, r.settings, r.collector, r.bp, r.obj, r.body, r.shape);
        hits[i] = r.collector.HadHit() ? r.collector.mHit.mFraction * maxDist : -1;
      }
    },
    spawn(i) { ids[i] = makeBody(current!.bodies[i]); },
    pose(i, out) {
      const p = ids[i].GetPosition(), q = ids[i].GetRotation();
      out[0] = p.GetX(); out[1] = p.GetY(); out[2] = p.GetZ(); out[3] = q.GetX(); out[4] = q.GetY(); out[5] = q.GetZ(); out[6] = q.GetW();
    },
    awake(i) { return ids[i].IsActive(); },
    describe() {
      const ps = system.GetPhysicsSettings();
      return { velocitySteps: ps.mNumVelocitySteps, positionSteps: ps.mNumPositionSteps, collisionSteps, penetrationSlop: ps.mPenetrationSlop };
    },
    dispose() { if (jolt) J.destroy(jolt); jolt = null; },
  };
}
