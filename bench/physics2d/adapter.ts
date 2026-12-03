import { SENSOR_ENTER_2D, SENSOR_EXIT_2D, World2D, boxShape2D, circleShape2D } from '../../src/physics2d/index.ts';
import type { WorkInput2D, WorkScene2D } from '../../examples/physics2d/workload-scenes.ts';

export interface BenchWorld2D extends WorkInput2D {
  step(): void;
  pose(index: number, out: Float64Array): void;
  sleeping(index: number): boolean;
  readonly enters: number;
  readonly exits: number;
  readonly dropped: number;
  dispose(): void;
}

export interface BenchEngine2D {
  id: string;
  version: string;
  settings(scene: WorkScene2D): { iterations: number; lengthUnit?: number; contactFrequency?: number };
  create(scene: WorkScene2D, sleep: boolean): BenchWorld2D;
}

export const ZORZA_ITERATIONS = 32;

export function zorza2D(iterations = ZORZA_ITERATIONS): BenchEngine2D {
  return {
    id: 'zorza',
    version: 'workspace',
    settings() { return { iterations }; },
    create(scene, sleep) {
      const count = scene.bodies.length;
      const world = new World2D({
        gravity: [0, scene.gravity], maxBodies: count, maxColliders: count, maxContacts: count * 8,
        sleepDelay: sleep ? undefined : 0, iterations,
      });
      const handles = scene.bodies.map(def => {
        const handle = world.createBody({ type: def.type, position: [def.x, def.y], angle: def.angle, ccd: def.ccd });
        const shape = def.shape.kind === 'box' ? boxShape2D(def.shape.width, def.shape.height) : circleShape2D(def.shape.radius);
        world.createCollider(handle, { shape, sensor: def.sensor });
        return handle;
      });
      let enters = 0, exits = 0, dropped = 0;
      return {
        step() {
          world.stepFixed();
          enters = 0; exits = 0;
          const events = world.events;
          for (let i = 0; i < events.count; i++) {
            if (events.type[i] === SENSOR_ENTER_2D) enters++;
            if (events.type[i] === SENSOR_EXIT_2D) exits++;
          }
          dropped += events.dropped + world.stats.droppedContacts;
        },
        move(index, x, y) { world.setPose(handles[index], x, y, 0); },
        velocity(index, x, y) { world.setVelocity(handles[index], x, y, 0); },
        pose(index, out) { world.writePose(handles[index], out); },
        sleeping(index) { return world.isSleeping(handles[index]); },
        get enters() { return enters; },
        get exits() { return exits; },
        get dropped() { return dropped; },
        dispose() {},
      };
    },
  };
}

interface Vector { x: number; y: number }
interface RigidBodyDesc {
  setTranslation(x: number, y: number): RigidBodyDesc;
  setRotation(angle: number): RigidBodyDesc;
  setCanSleep(value: boolean): RigidBodyDesc;
  setCcdEnabled(value: boolean): RigidBodyDesc;
}
interface ColliderDesc {
  setDensity(value: number): ColliderDesc;
  setFriction(value: number): ColliderDesc;
  setRestitution(value: number): ColliderDesc;
  setSensor(value: boolean): ColliderDesc;
  setActiveEvents(value: number): ColliderDesc;
  setActiveCollisionTypes(value: number): ColliderDesc;
}
interface RigidBody {
  translation(): Vector;
  rotation(): number;
  isSleeping(): boolean;
  setTranslation(value: Vector, wake: boolean): void;
  setRotation(value: number, wake: boolean): void;
  setLinvel(value: Vector, wake: boolean): void;
  setAngvel(value: number, wake: boolean): void;
}
interface EventQueue {
  drainCollisionEvents(callback: (first: number, second: number, started: boolean) => void): void;
  free(): void;
}
interface RapierWorld {
  timestep: number;
  lengthUnit: number;
  numSolverIterations: number;
  maxCcdSubsteps: number;
  integrationParameters: { contact_natural_frequency: number };
  createRigidBody(desc: RigidBodyDesc): RigidBody;
  createCollider(desc: ColliderDesc, body: RigidBody): { handle: number };
  step(events: EventQueue): void;
  free(): void;
}
interface Rapier2D {
  init(): Promise<void>;
  version(): string;
  World: new (gravity: Vector) => RapierWorld;
  EventQueue: new (autoDrain: boolean) => EventQueue;
  RigidBodyDesc: {
    fixed(): RigidBodyDesc;
    kinematicPositionBased(): RigidBodyDesc;
    dynamic(): RigidBodyDesc;
  };
  ColliderDesc: {
    ball(radius: number): ColliderDesc;
    cuboid(halfWidth: number, halfHeight: number): ColliderDesc;
  };
  ActiveEvents: { COLLISION_EVENTS: number };
  ActiveCollisionTypes: { ALL: number };
}

export interface RapierOptions2D { iterations?: number; stackFrequency?: number; lengthUnit?: number; ccdLengthUnit?: number }

export async function rapier2D(options: RapierOptions2D = {}): Promise<BenchEngine2D> {
  // The runner stages the pinned, self-contained vendor module beside this file.
  const url = new URL('./rapier2d.js', import.meta.url);
  const { default: rapier } = await import(url.href) as { default: Rapier2D };
  await rapier.init();
  const probe = new rapier.World({ x: 0, y: 0 });
  const defaultIterations = options.iterations ?? probe.numSolverIterations;
  probe.free();
  function settings(scene: WorkScene2D) {
    return {
      iterations: defaultIterations,
      lengthUnit: (scene.name === 'ccd' ? options.ccdLengthUnit : undefined) ?? options.lengthUnit ?? 1,
      contactFrequency: scene.name === 'stack' ? options.stackFrequency : undefined,
    };
  }
  return {
    id: 'rapier',
    version: rapier.version(),
    settings,
    create(scene, sleep) {
      const world = new rapier.World({ x: 0, y: scene.gravity });
      const { iterations, lengthUnit, contactFrequency } = settings(scene);
      world.timestep = 1 / 60;
      world.lengthUnit = lengthUnit;
      world.numSolverIterations = iterations;
      world.maxCcdSubsteps = 4;
      if (contactFrequency !== undefined) world.integrationParameters.contact_natural_frequency = contactFrequency;
      const queue = new rapier.EventQueue(true), sensorHandles = new Set<number>();
      const handles = scene.bodies.map(def => {
        const desc = def.type === 'static' ? rapier.RigidBodyDesc.fixed() : def.type === 'kinematic'
          ? rapier.RigidBodyDesc.kinematicPositionBased() : rapier.RigidBodyDesc.dynamic();
        const handle = world.createRigidBody(desc.setTranslation(def.x, def.y).setRotation(def.angle ?? 0).setCanSleep(sleep).setCcdEnabled(def.ccd ?? false));
        const shape = def.shape.kind === 'box' ? rapier.ColliderDesc.cuboid(def.shape.width / 2, def.shape.height / 2)
          : rapier.ColliderDesc.ball(def.shape.radius);
        // Rapier's default pair policy excludes pairs of kinematic bodies.
        // These sensor fixtures use that pair type in both engines.
        if (def.sensor) shape.setSensor(true).setActiveCollisionTypes(rapier.ActiveCollisionTypes.ALL);
        const collider = world.createCollider(shape.setDensity(1).setFriction(0.5).setRestitution(0)
          .setActiveEvents(rapier.ActiveEvents.COLLISION_EVENTS), handle);
        if (def.sensor) sensorHandles.add(collider.handle);
        return handle;
      });
      const vector = { x: 0, y: 0 };
      let enters = 0, exits = 0;
      function record(first: number, second: number, started: boolean): void {
        if (!sensorHandles.has(first) && !sensorHandles.has(second)) return;
        if (started) enters++;
        else exits++;
      }
      return {
        step() {
          enters = 0; exits = 0;
          world.step(queue);
          queue.drainCollisionEvents(record);
        },
        move(index, x, y) {
          vector.x = x; vector.y = y;
          handles[index].setTranslation(vector, true);
          handles[index].setRotation(0, true);
        },
        velocity(index, x, y) {
          vector.x = x; vector.y = y;
          handles[index].setLinvel(vector, true);
          handles[index].setAngvel(0, true);
        },
        pose(index, out) {
          const pose = handles[index].translation();
          out[0] = pose.x; out[1] = pose.y; out[2] = handles[index].rotation();
        },
        sleeping(index) { return handles[index].isSleeping(); },
        get enters() { return enters; },
        get exits() { return exits; },
        get dropped() { return 0; },
        dispose() { queue.free(); world.free(); },
      };
    },
  };
}
