// Jolt Physics (jolt-physics, single-threaded wasm-compat build; the npm
// builds have WebAssembly SIMD only in the multithreaded flavours). Two object
// layers (static, moving) as in Jolt's examples. Settings: velocity → mNumVelocitySteps
// (default 10), position → mNumPositionSteps (default 2), collision → collision steps
// per Update (default 1). Native cylinder with a 0.5 mm convex radius (Jolt's
// default 5 cm exceeds a thin cylinder's half height); CCD = EMotionQuality_LinearCast;
// ball joints = PointConstraint; ray casts = NarrowPhaseQuery.CastRay with a
// closest-hit collector.

import { perpendicular } from '../geometry.ts';
import type { PhysicsAdapter, Settings } from '../runner.ts';
import type { PBody, PScene, PShape } from '../scenes.ts';

export function createJoltAdapter(init: (opts?: Record<string, unknown>) => Promise<any>): PhysicsAdapter {
  let J: any;
  let jolt: any = null, system: any = null, bi: any = null;
  let ids: any[] = [];
  let collisionSteps = 1;
  let rayObjs: any = null;
  let character: any, update: any, velocity: any;
  const shapes = new Map<string, any>();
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
      const cache = shapes;
      const create = (settings: any): any => {
        const result = settings.Create();
        if (!result.IsValid()) throw new Error(`Jolt shape: ${result.GetError().c_str()}`);
        const shape = result.Get();
        shape.AddRef();
        result.Clear();
        J.destroy(settings);
        return shape;
      };
      const shapeOf = (s: PShape): any => {
        const key = JSON.stringify(s);
        let sh = cache.get(key);
        if (!sh) {
          if (s.kind === 'hull') {
            const h = new J.ConvexHullShapeSettings();
            h.mMaxConvexRadius = 0;
            const v = new J.Vec3();
            for (let i = 0; i < s.points.length; i += 3) {
              v.Set(s.points[i], s.points[i + 1], s.points[i + 2]);
              h.mPoints.push_back(v);
            }
            J.destroy(v);
            sh = create(h);
          } else if (s.kind === 'heightfield') {
            if (s.cols !== s.rows) throw new Error('Jolt requires a square heightfield');
            const h = new J.HeightFieldShapeSettings();
            h.mSampleCount = s.cols;
            h.mScale.Set(s.cell, 1, s.cell);
            h.mBitsPerSample = 8;
            h.mHeightSamples.reserve(s.heights.length);
            for (const y of s.heights) h.mHeightSamples.push_back(y);
            sh = create(h);
          } else if (s.kind === 'mesh') {
            const list = new J.TriangleList();
            list.reserve(s.indices.length / 3);
            const points = [new J.Vec3(), new J.Vec3(), new J.Vec3()];
            for (let i = 0; i < s.indices.length; i += 3) {
              for (let k = 0; k < 3; k++) {
                const v = s.indices[i + k] * 3;
                points[k].Set(s.vertices[v], s.vertices[v + 1], s.vertices[v + 2]);
              }
              const t = new J.Triangle(...points, 0, 0);
              list.push_back(t);
              J.destroy(t);
            }
            const m = new J.MeshShapeSettings(list);
            for (const v of points) J.destroy(v);
            J.destroy(list);
            m.Sanitize();
            sh = create(m);
          } else if (s.kind === 'compound') {
            const c = new J.StaticCompoundShapeSettings();
            for (const part of s.children) {
              const p = new J.Vec3(...part.p), q = new J.Quat(...part.q);
              c.AddShapeShape(p, q, shapeOf(part.shape), 0);
              J.destroy(p); J.destroy(q);
            }
            sh = create(c);
          } else {
            sh = s.kind === 'box' ? new J.BoxShape(new J.Vec3(s.hx, s.hy, s.hz), s.sharp ? 0 : Math.min(0.05, 0.5 * Math.min(s.hx, s.hy, s.hz)), null)
              : s.kind === 'cylinder' ? new J.CylinderShape(s.hh, s.r, Math.min(0.0005, 0.5 * s.hh), null)
                : s.kind === 'capsule' ? new J.CapsuleShape(s.hh, s.r, null)
                  : new J.SphereShape(s.r, null);
            sh.AddRef();
          }
          cache.set(key, sh);
        }
        return sh;
      };
      const group = scene.joints.some(j => j.noContact) ? new J.GroupFilterTable(scene.bodies.length) : null;
      if (group) for (const j of scene.joints) if (j.noContact) group.DisableCollision(j.a, j.b);
      const indices = group && new Map(scene.bodies.map((b, i) => [b, i]));
      makeBody = (b: PBody): any => {
        const cs = new J.BodyCreationSettings(shapeOf(b.shape), new J.RVec3(b.p[0], b.p[1], b.p[2]), new J.Quat(b.q[0], b.q[1], b.q[2], b.q[3]),
          b.dynamic ? J.EMotionType_Dynamic : J.EMotionType_Static, b.dynamic ? L_MOVING : L_STATIC);
        if (group) {
          cs.mCollisionGroup.SetGroupFilter(group);
          cs.mCollisionGroup.SetGroupID(1);
          cs.mCollisionGroup.SetSubGroupID(indices.get(b));
        }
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
        const c = j.type === 'hinge' ? new J.HingeConstraintSettings()
          : j.type === 'cone' ? new J.SwingTwistConstraintSettings() : new J.PointConstraintSettings();
        c.mSpace = J.EConstraintSpace_WorldSpace;
        if (j.type === 'cone') {
          c.mPosition1.Set(...j.anchor); c.mPosition2.Set(...j.anchor);
          c.mTwistAxis1.Set(...j.axis!); c.mTwistAxis2.Set(...j.axis!);
          const normal = perpendicular(...j.axis!);
          c.mPlaneAxis1.Set(...normal); c.mPlaneAxis2.Set(...normal);
          c.mNormalHalfConeAngle = j.cone; c.mPlaneHalfConeAngle = j.cone;
          c.mTwistMinAngle = -j.twist!; c.mTwistMaxAngle = j.twist;
        } else {
          c.mPoint1.Set(...j.anchor); c.mPoint2.Set(...j.anchor);
          if (j.type === 'hinge') {
            c.mHingeAxis1.Set(...j.axis!); c.mHingeAxis2.Set(...j.axis!);
            const normal = perpendicular(...j.axis!);
            c.mNormalAxis1.Set(...normal); c.mNormalAxis2.Set(...normal);
            c.mLimitsMin = j.lower; c.mLimitsMax = j.upper;
          }
        }
        system.AddConstraint(c.Create(ids[j.a], ids[j.b]));
        J.destroy(c);
      }
      if (scene.character) {
        const spec = scene.character, c = new J.CharacterVirtualSettings();
        c.mShape = new J.CapsuleShape(spec.halfHeight, spec.radius, null);
        c.mCharacterPadding = spec.skin; c.mMaxSlopeAngle = spec.maxSlope; c.mMass = 70;
        const p = new J.RVec3(...spec.position), q = new J.Quat(0, 0, 0, 1);
        character = new J.CharacterVirtual(c, p, q, system);
        J.destroy(c); J.destroy(p); J.destroy(q);
        update = new J.ExtendedUpdateSettings();
        update.mWalkStairsStepUp.Set(0, spec.stepHeight, 0);
        update.mStickToFloorStepDown.Set(0, -spec.stepHeight, 0);
        velocity = new J.Vec3();
      }
      rayObjs = {
        ray: new J.RRayCast(), settings: new J.RayCastSettings(), collector: new J.CastRayClosestHitCollisionCollector(),
        bp: new J.DefaultBroadPhaseLayerFilter(jolt.GetObjectVsBroadPhaseLayerFilter(), L_MOVING),
        obj: new J.DefaultObjectLayerFilter(jolt.GetObjectLayerPairFilter(), L_MOVING),
        body: new J.BodyFilter(), shape: new J.ShapeFilter(),
      };
    },
    moveCharacter(dx, dy, dz) {
      velocity.Set(dx * 60, dy * 60, dz * 60);
      character.SetLinearVelocity(velocity);
      character.ExtendedUpdate(1 / 60, system.GetGravity(), update, rayObjs.bp, rayObjs.obj, rayObjs.body, rayObjs.shape, jolt.GetTempAllocator());
    },
    characterState(out) {
      const p = character.GetPosition();
      out[0] = p.GetX(); out[1] = p.GetY(); out[2] = p.GetZ(); out[3] = character.IsSupported() ? 1 : 0;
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
    dispose() {
      if (character) { J.destroy(character); J.destroy(update); J.destroy(velocity); character = null; }
      for (const shape of shapes.values()) shape.Release();
      shapes.clear();
      if (jolt) J.destroy(jolt);
      jolt = null;
    },
  };
}
