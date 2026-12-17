// World settings. Defaults are tuned for game objects from about 1 cm to
// 10 m under Earth gravity (ARCHITECTURE §2 units: metres, seconds). Length
// tolerances are absolute; a scene of much smaller or larger objects should
// scale contactSlop, speculativeDistance, aabbMargin and the sleep threshold with it.

import { fail } from '../core/assert.ts';

/** The most water volumes a world holds: one bit each in a body's wet mask. */
export const MAX_WATERS = 32;

/**
 * What `new World()` takes. Every field is optional. Lengths are in metres and times in seconds; the tolerances suit
 * objects from about 1 cm to 10 m. Capacities are fixed for the world's life, except contacts and manifolds, which grow.
 */
export interface WorldOptions {
  /** Gravity x, y, z, m/s², +Y up. @default [0, -9.81, 0] */
  gravity?: ArrayLike<number>;
  /** Length of one fixed step, s, above 0; 0 or less throws. @default 1 / 60 */
  timestep?: number;
  /** Solver substeps per fixed step, 1 or more. @default 4 */
  substeps?: number;
  /** Biased solver iterations per substep, 1 or more. @default 1 */
  iterations?: number;
  /** Fewest relax (unbiased) iterations per substep, 0 or more. @default 1 */
  relaxIterations?: number;
  /** Most relax passes per substep; passes go on while one changes a contact velocity by more than relaxTolerance · g · h. @default 16 */
  maxRelaxIterations?: number;
  /** Fraction of g · h below which a relax pass counts as settled. @default 0.005 */
  relaxTolerance?: number;
  /** Extra constraint solves per substep the adaptive relax may spend beyond the full passes. @default 4096 */
  relaxBudget?: number;
  /** Fixed steps one step(dt) runs at most, 1 or more; time beyond them is dropped. @default 8 */
  maxStepsPerCall?: number;
  /** Multiplies the dt passed to step(); 0 pauses, 0.5 runs at half speed. @default 1 */
  timeScale?: number;

  /** Live bodies at most; one more throws. @default 4096 */
  maxBodies?: number;
  /** Live colliders at most; one more throws. @default 2 × maxBodies */
  maxColliders?: number;
  /** Contact pairs reserved at the start; the store grows past it. @default the largest of 1024, 12 × maxBodies and 4 × maxColliders */
  maxContacts?: number;
  /** Contact manifolds reserved at the start; the store grows past it. @default the larger of 1024 and 8 × maxBodies */
  maxManifolds?: number;
  /** Live joints at most; one more throws. @default 1024 */
  maxJoints?: number;
  /** Events one step keeps; more are counted in events.dropped. @default 4096 */
  maxEvents?: number;
  /** Live water volumes at most, an integer from 0 to 32. @default 16 */
  maxWaters?: number;

  /** Overlap the solver leaves without pushing, m. @default 0.00001 */
  contactSlop?: number;
  /** Gap within which contacts are made ahead of impact, m. @default 0.002 */
  speculativeDistance?: number;
  /** Cap on the velocity-based speculative distance of a body without ccd, m. @default 0.25 */
  maxSpeculativeDistance?: number;
  /** Cap on the margin of a collider's box in the broad phase, m; the margin is the smaller of this and 25 % of the collider. @default 0.05 */
  aabbMargin?: number;
  /**
   * Stiffness of the contact push-out, Hz. In 'rigid' mode it sets how fast overlap is pushed out; in 'soft' mode the
   * contacts become springs that sag by about load / (effective mass · (2π · hertz)²); in 'ngs' mode 0 leaves the
   * push-out to the position passes. @default 30, or 0 with contactMode 'ngs'
   */
  contactHertz?: number;
  /** Damping ratio of the contact push-out. @default 10 */
  contactDampingRatio?: number;
  /** Stiffness of joint drift correction, Hz, relative to the substep rate. @default 60 */
  jointHertz?: number;
  /** Damping ratio of joint drift correction. @default 2 */
  jointDampingRatio?: number;
  /** Fastest speed at which overlapping bodies are pushed apart, m/s. @default 1 */
  maxPushVelocity?: number;
  /** Approach speed below which a collision does not bounce, m/s. @default 0.2 */
  restitutionThreshold?: number;
  /** Gap within which a contact counts as touching for events and islands, m. @default 0.0005 */
  touchSlop?: number;
  /** How much better another face axis must separate before the narrow phase switches to it, m. @default 0.0002 */
  faceTolerance?: number;
  /** Distance within which a new contact point takes over the impulse of an old one with another feature id, m. @default 0.005 */
  matchDistance?: number;

  /** Whether resting islands fall asleep. @default true */
  enableSleep?: boolean;
  /** Speed below which a body gathers sleep time, m/s (angular speed times the body's extent counts too). @default 0.05 */
  sleepThreshold?: number;
  /** Rest an island needs before it sleeps, s. @default 0.5 */
  timeToSleep?: number;
  /** Fastest linear speed of a body, m/s. @default 400 */
  maxLinearSpeed?: number;
  /** Fastest angular speed of a body, rad/s. @default 200 */
  maxAngularSpeed?: number;
  /**
   * Share of the warm-started impulse exempt from the soft constraint's leak, 0 to 1: 0 is the standard soft step (rest
   * overlap grows with the load), 1 removes the load dependence. @default 0
   */
  softnessBlend?: number;
  /** Narrow-phase passes per fixed step, 1 or more; the substeps are shared out between them. @default 2 */
  collisionSubsteps?: number;
  /** Base speculative distance as a fraction of a body's thickness, at most speculativeDistance. @default 0.25 */
  speculativeScale?: number;
  /**
   * Fraction of a body's velocity removed each step once it has rested, slower than its sleep threshold and in place,
   * for 0.6 · timeToSleep; jointed bodies are exempt. @default 0.3
   */
  sleepDamping?: number;
  /** Gauss–Seidel sweeps over a manifold's points per solver pass, 1 or more. @default 4 */
  blockSweeps?: number;
  /** Fraction of the remaining overlap removed per position pass ('ngs' mode). @default 0.2 */
  baumgarte?: number;
  /**
   * How contacts are solved. 'rigid': rigid rows, with overlap pushed out inside the substeps at the rate contactHertz
   * sets (capped at maxPushVelocity) and taken back by a relax pass. 'soft': the rows are springs and sag under load.
   * 'ngs': rigid rows and separate position passes after the substeps. @default 'rigid'
   */
  contactMode?: 'rigid' | 'ngs' | 'soft';
  /**
   * In 'rigid' mode, after each substep's velocity passes, walk resting contacts up from the ground and stop what is
   * left of each upper body's approach, so tall and heavy-on-light stacks do not sink. @default true
   */
  supportPass?: boolean;
  /** Position passes per fixed step in 'ngs' mode, 0 or more. @default 3 */
  positionIterations?: number;
  /** Largest position correction per pass, m. @default 0.02 */
  maxCorrection?: number;
  /** Joint projection passes after each substep's position update, 0 or more. @default 2 */
  jointSubstepProjection?: number;
  /** Extra velocity passes over the joints alone per substep, 0 or more. @default 4 */
  jointPasses?: number;
  /** Joint drift projection passes per fixed step, 0 or more. @default 3 */
  jointIterations?: number;
  /** Fraction of joint drift removed per projection pass. @default 0.5 */
  jointBaumgarte?: number;

  /** Write contact persist events for every touching pair; otherwise only for colliders with events.persist. @default false */
  persistEvents?: boolean;
}

export interface WorldConfig {
  gravity: Float64Array;
  timestep: number;
  substeps: number;
  iterations: number;
  relaxIterations: number;
  maxRelaxIterations: number;
  relaxTolerance: number;
  relaxBudget: number;
  maxStepsPerCall: number;
  timeScale: number;
  maxBodies: number;
  maxColliders: number;
  maxContacts: number;
  maxManifolds: number;
  maxJoints: number;
  maxEvents: number;
  maxWaters: number;
  contactSlop: number;
  speculativeDistance: number;
  maxSpeculativeDistance: number;
  aabbMargin: number;
  contactHertz: number;
  contactDampingRatio: number;
  jointHertz: number;
  jointDampingRatio: number;
  maxPushVelocity: number;
  restitutionThreshold: number;
  touchSlop: number;
  faceTolerance: number;
  matchDistance: number;
  enableSleep: boolean;
  sleepThreshold: number;
  timeToSleep: number;
  maxLinearSpeed: number;
  maxAngularSpeed: number;
  softnessBlend: number;
  speculativeScale: number;
  collisionSubsteps: number;
  sleepDamping: number;
  contactMode: 'rigid' | 'ngs' | 'soft';
  supportPass: boolean;
  positionIterations: number;
  maxCorrection: number;
  jointIterations: number;
  jointPasses: number;
  jointSubstepProjection: number;
  jointBaumgarte: number;
  baumgarte: number;
  blockSweeps: number;
  persistEvents: boolean;
}

export function resolveConfig(o: WorldOptions = {}): WorldConfig {
  const g = new Float64Array(3);
  if (o.gravity) { g[0] = o.gravity[0]; g[1] = o.gravity[1]; g[2] = o.gravity[2]; } else g[1] = -9.81;
  const maxBodies = o.maxBodies ?? 4096;
  const maxColliders = o.maxColliders ?? maxBodies * 2;
  const maxContacts = o.maxContacts ?? Math.max(1024, maxBodies * 12, maxColliders * 4);
  const cfg: WorldConfig = {
    gravity: g,
    timestep: o.timestep ?? 1 / 60,
    substeps: Math.max(1, Math.floor(o.substeps ?? 4)),
    iterations: Math.max(1, Math.floor(o.iterations ?? 1)),
    relaxIterations: Math.max(0, Math.floor(o.relaxIterations ?? 1)),
    maxRelaxIterations: Math.max(1, Math.floor(o.maxRelaxIterations ?? 16)),
    relaxTolerance: o.relaxTolerance ?? 0.005,
    relaxBudget: o.relaxBudget ?? 4096,
    maxStepsPerCall: Math.max(1, Math.floor(o.maxStepsPerCall ?? 8)),
    timeScale: o.timeScale ?? 1,
    maxBodies,
    maxColliders,
    maxContacts,
    maxManifolds: o.maxManifolds ?? Math.max(1024, maxBodies * 8),
    maxJoints: o.maxJoints ?? 1024,
    maxEvents: o.maxEvents ?? 4096,
    maxWaters: o.maxWaters ?? 16,
    contactSlop: o.contactSlop ?? 0.00001,
    speculativeDistance: o.speculativeDistance ?? 0.002,
    maxSpeculativeDistance: o.maxSpeculativeDistance ?? 0.25,
    aabbMargin: o.aabbMargin ?? 0.05,
    contactHertz: o.contactHertz ?? (o.contactMode === 'ngs' ? 0 : 30),
    contactDampingRatio: o.contactDampingRatio ?? 10,
    jointHertz: o.jointHertz ?? 60,
    jointDampingRatio: o.jointDampingRatio ?? 2,
    maxPushVelocity: o.maxPushVelocity ?? 1,
    restitutionThreshold: o.restitutionThreshold ?? 0.2,
    touchSlop: o.touchSlop ?? 0.0005,
    faceTolerance: o.faceTolerance ?? 0.0002,
    matchDistance: o.matchDistance ?? 0.005,
    enableSleep: o.enableSleep ?? true,
    sleepThreshold: o.sleepThreshold ?? 0.05,
    timeToSleep: o.timeToSleep ?? 0.5,
    maxLinearSpeed: o.maxLinearSpeed ?? 400,
    maxAngularSpeed: o.maxAngularSpeed ?? 200,
    softnessBlend: o.softnessBlend ?? 0,
    speculativeScale: o.speculativeScale ?? 0.25,
    collisionSubsteps: Math.max(1, Math.floor(o.collisionSubsteps ?? 2)),
    sleepDamping: o.sleepDamping ?? 0.3,
    contactMode: o.contactMode ?? 'rigid',
    supportPass: o.supportPass ?? true,
    positionIterations: Math.max(0, Math.floor(o.positionIterations ?? 3)),
    maxCorrection: o.maxCorrection ?? 0.02,
    jointIterations: Math.max(0, Math.floor(o.jointIterations ?? 3)),
    jointPasses: Math.max(0, Math.floor(o.jointPasses ?? 4)),
    jointSubstepProjection: Math.max(0, Math.floor(o.jointSubstepProjection ?? 2)),
    jointBaumgarte: o.jointBaumgarte ?? 0.5,
    baumgarte: o.baumgarte ?? 0.2,
    blockSweeps: Math.max(1, Math.floor(o.blockSweeps ?? 4)),
    persistEvents: o.persistEvents ?? false,
  };
  if (!(cfg.timestep > 0)) fail('physics: timestep must be > 0');
  if (!Number.isInteger(cfg.maxWaters) || cfg.maxWaters < 0 || cfg.maxWaters > MAX_WATERS) fail(`physics: maxWaters must be an integer from 0 to ${MAX_WATERS}`);
  return cfg;
}
