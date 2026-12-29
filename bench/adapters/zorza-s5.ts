import {
  PARTICLE_LIFE, PARTICLES_PER_PLUME, PLUME_BOX, PLUME_COLOR, PLUME_EMITTERS, PLUME_GRAVITY, PLUME_SIZE,
  PLUME_SPEED, SOFT_COLOR, SOFT_DISTANCE, SOFT_SIZE, SOFT_SOURCE, SOFT_SPEED, s5Binding, type ClosedFormParticles, type S5Binding,
} from '../shared/closed-form-particles.ts';
import type { ParticleKindDesc, Scene } from '../../src/engine.ts';
import type { ParticleSystem } from '../../src/fx/particles.ts';

export function nativeS5Kinds(soft: boolean): ParticleKindDesc[] {
  return [{
    name: 's5-plume', capacity: PARTICLES_PER_PLUME, maxEmitters: PLUME_EMITTERS, life: [PARTICLE_LIFE, PARTICLE_LIFE],
    shape: { kind: 'box', size: PLUME_BOX }, speed: PLUME_SPEED, gravity: [0, PLUME_GRAVITY, 0],
    size: [PLUME_SIZE, PLUME_SIZE], color: PLUME_COLOR, blend: 'additive',
  }, {
    name: 's5-soft-control', capacity: 1, maxEmitters: 1, life: [PARTICLE_LIFE, PARTICLE_LIFE],
    direction: [0, 0, -1], speed: [SOFT_SPEED, SOFT_SPEED], size: [SOFT_SIZE, SOFT_SIZE],
    color: SOFT_COLOR, blend: 'premultiplied', soft: soft ? SOFT_DISTANCE : 0,
  }];
}

export function bindNativeS5(scene: Scene, spec: ClosedFormParticles): S5Binding {
  const fx = scene.internal.effects as ParticleSystem, state = fx.debug;
  if (!state) throw new Error('particles: Zorza native particle clock is unavailable');
  const api = fx.api;
  const counts: (() => number)[] = [];
  function remember(slot: number): void {
    counts.push(() => state!.head[slot] - state!.tail[slot]);
  }
  // All but held, since sync sets the clock: a burst waits while the clock stands still.
  api.timeScale = 1e-9;
  for (let i = 0; i < PLUME_EMITTERS; i++) {
    const plume = scene.addEmitter('s5-plume', { position: spec.sources.subarray(i * 3, i * 3 + 3) });
    if (!plume.alive) throw new Error(`particles: could not add plume ${i}`);
    remember(plume._slot);
    plume.burst(PARTICLES_PER_PLUME);
  }
  const control = scene.addEmitter('s5-soft-control', { position: SOFT_SOURCE });
  if (!control.alive) throw new Error('particles: could not add the soft control');
  remember(control._slot);
  control.burst(1);
  // All particles are born in frame 0, before any can die. Set the same
  // absolute shader age as the reference adapters, including on rewind.
  return s5Binding(spec, time => { state.now = time; }, counts);
}
