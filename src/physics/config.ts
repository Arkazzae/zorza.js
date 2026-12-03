// World settings. Defaults are tuned for game objects from about 1 cm to
// 10 m under Earth gravity (ARCHITECTURE §2 units: metres, seconds). Length
// tolerances are absolute; a scene of much smaller or larger objects should
// scale contactSlop, speculativeDistance, aabbMargin and the sleep threshold with it.

import { fail } from '../core/assert.ts';

export interface WorldOptions {
  /** m/s², default (0, −9.81, 0): +Y up. */
  gravity?: ArrayLike<number>;
  /** Fixed step in seconds. Default 1/60. */
  timestep?: number;
  /** Solver substeps per fixed step. Default 4. */
  substeps?: number;
  /** Biased solver iterations per substep. Default 1. */
  iterations?: number;
  /** Minimum relax (unbiased) iterations per substep. Default 1. */
  relaxIterations?: number;
  /** Relax passes continue while a pass changes a body's contact velocity by more than relaxTolerance·g·h, up to this many. Default 16. */
  maxRelaxIterations?: number;
  /** Default 0.005. */
  relaxTolerance?: number;
  /** Extra constraint solves per substep the adaptive relax may spend (beyond the full passes). Default 4096. */
  relaxBudget?: number;
  /** Upper bound on fixed steps per step(dt) call; excess time is dropped. Default 8. */
  maxStepsPerCall?: number;
  /** Multiplies dt passed to step(). Default 1. */
  timeScale?: number;

  maxBodies?: number;
  maxColliders?: number;
  maxContacts?: number;
  maxManifolds?: number;
  maxJoints?: number;
  maxEvents?: number;
  /** Number of water volumes (0–32). Defaults to 16. */
  maxWaters?: number;

  /** Penetration the solver tolerates without pushing (m). Default 0.00001. */
  contactSlop?: number;
  /** Base contact distance: contacts within this gap are created ahead of impact (m). Default 0.002. */
  speculativeDistance?: number;
  /** Cap on the velocity-based speculative distance of non-CCD bodies (m). Default 0.25. */
  maxSpeculativeDistance?: number;
  /** Fat AABB margin cap (m); actual margin is min(this, 25 % of the collider's size). Default 0.05. */
  aabbMargin?: number;
  /**
   * Contact softness. 0 (default in 'ngs' mode) uses rigid rows and removes
   * penetration by position projection, so rest penetration does not grow
   * with the load. A positive value (default 30 in 'soft' mode) makes the
   * non-penetration rows soft springs with this stiffness and
   * contactDampingRatio (default 10): smoother, but contacts sag by about
   * load / (effective mass · (2π·hertz)²).
   */
  contactHertz?: number;
  contactDampingRatio?: number;
  /** Joint softness for position correction. Defaults 60 Hz and 2 (relative to substep rate). */
  jointHertz?: number;
  jointDampingRatio?: number;
  /** Maximum velocity used to push overlapping bodies apart (m/s). Default 1. */
  maxPushVelocity?: number;
  /** Below this approach speed collisions do not bounce (m/s). Default 0.2. */
  restitutionThreshold?: number;
  /** Separation within which a contact counts as touching for events and islands (m). Default 0.0005. */
  touchSlop?: number;
  /** Face-axis preference in the narrow phase (m). Default 0.0002. */
  faceTolerance?: number;
  /** New contact points within this distance of an old one inherit its impulse when feature ids differ (m). Default 0.005. */
  matchDistance?: number;

  enableSleep?: boolean;
  /** Bodies slower than this (m/s, also ω·extent) accumulate sleep time. Default 0.05. */
  sleepThreshold?: number;
  /** Seconds of rest before an island sleeps. Default 0.5. */
  timeToSleep?: number;
  /** Speed limits (m/s, rad/s). */
  maxLinearSpeed?: number;
  maxAngularSpeed?: number;
  /**
   * Share of the warm-started impulse exempt from the soft constraint's
   * impulse leak: 0 is the standard soft step (rest penetration grows with the
   * load on a contact), 1 removes the load dependence. Default 0.
   */
  softnessBlend?: number;
  /**
   * Narrow-phase passes per fixed step; the solver substeps are shared out
   * between them. Default 2 (contacts refreshed every 1/120 s at 60 Hz).
   */
  collisionSubsteps?: number;
  /** Base speculative distance as a fraction of a body's thickness (at most speculativeDistance). Default 0.25. */
  speculativeScale?: number;
  /**
   * Fraction of a body's velocity removed per step once it has been slower
   * than its sleep threshold, and stayed in place, for 0.6·timeToSleep
   * (residual motion in a resting pile; jointed bodies are exempt). Default 0.3.
   */
  sleepDamping?: number;
  /** Gauss–Seidel sweeps over a manifold's points per solver pass. Default 4. */
  blockSweeps?: number;
  /** Fraction of the remaining penetration removed per projection pass. Default 0.2. */
  baumgarte?: number;
  /**
   * 'rigid' (default): rigid non-penetration rows; penetration is pushed out
   * inside the substeps at a critically damped rate set by contactHertz and
   * contactDampingRatio (capped at maxPushVelocity), and an unbiased relax
   * pass after each position update removes the push velocity again.
   * 'soft': the rows themselves are springs (they sag under load).
   * 'ngs': rigid rows plus a separate position projection after the substeps.
   */
  contactMode?: 'rigid' | 'ngs' | 'soft';
  /**
   * Support pass ('rigid' mode): after the velocity passes of each substep,
   * walk the resting contacts upwards from the ground and stop any remaining
   * approach of each upper body, so tall stacks and heavy-on-light stacks do
   * not sink. Default true.
   */
  supportPass?: boolean;
  /** Position projection passes per fixed step (ngs mode). Default 3. */
  positionIterations?: number;
  /** Largest position correction per pass (m). Default 0.02. */
  maxCorrection?: number;
  /** Joint projection passes after each substep's position update. Default 2. */
  jointSubstepProjection?: number;
  /** Extra velocity passes over the joints alone per substep. Default 4. */
  jointPasses?: number;
  /** Joint drift projection: passes per fixed step and fraction per pass. Defaults 3 and 0.5. */
  jointIterations?: number;
  jointBaumgarte?: number;

  /** Write contact persist events for every touching pair (else only for colliders that ask). Default false. */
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
  return cfg;
}
