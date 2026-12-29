// Particles on WebGPU (ARCHITECTURE §18): the shared CPU side (particle-system.ts) writing into the buffers
// particle-gpu.ts makes, and the frame's draws at the end of the main pass (forward-pass.ts LateDraws): one instanced
// draw of 4 vertices a visible emitter, far to near, a kind's soft twin where the frame has part A's depth
// (particle-depth.ts copies it with one sample).

import { PARTICLE_RECORD_FLOATS, ParticleFrameStruct } from '../render/particle-layout.ts';
import type { Renderer, RenderScene, SceneEffects } from '../render/renderer.ts';
import { softDepth } from './particle-depth.ts';
import { createParticleGpu, depthGroupFor, softCapable, type ParticleGpu } from './particle-gpu.ts';
import { compileKinds, createParticleSystem, type ParticleKinds, type ParticleSystemCore, type ParticleWriter, type SystemState } from './particle-system.ts';

export type { Emitter, ParticleKinds, EmitterOptions, Particles, ParticleForce, ParticleForces, ParticleSystemCore, SystemState } from './particle-system.ts';
export type { ParticleKindDesc, ParticleRange, ParticleShape, ParticleColorKey, ParticleSizeKey } from './particle-kinds.ts';

/** A scene's particles on WebGPU: the renderer's hook (SceneEffects) and the game's API. */
export interface ParticleSystem extends ParticleSystemCore, SceneEffects {}

const RECORD_BYTES = PARTICLE_RECORD_FLOATS * 4;

/**
 * Builds a scene's particles from its kinds (load time: compiles their pipelines, creates their buffers in the
 * scene's scope). Fails with an EngineError naming the kind and field on a description it cannot draw.
 */
export async function createParticles(r: Renderer, rs: RenderScene, descs: ParticleKinds): Promise<ParticleSystem> {
  const kinds = compileKinds(descs, rs.textures.length, rs.fog !== null, softCapable(r));
  // Loaded with the first scene that has a kind with forces.
  const forces = kinds.some(k => k.features.forces) ? (await import('./particle-forces.ts')).createParticleForces() : null;
  const gpu = await createParticleGpu(r, rs, kinds);
  const queue = r.device.queue;
  const writer: ParticleWriter = {
    records(kind, first, count, data) {
      queue.writeBuffer(gpu.kinds[kind].records, first * RECORD_BYTES, data.buffer, data.byteOffset + first * RECORD_BYTES, count * RECORD_BYTES);
    },
    clock(data) {
      queue.writeBuffer(gpu.clock, 0, data.buffer, data.byteOffset, ParticleFrameStruct.size);
    },
    order(kind, first, count, data) {
      queue.writeBuffer(gpu.kinds[kind].order!, first * 4, data.buffer, data.byteOffset + first * 4, count * 4);
    },
    masks(kind, data) {
      queue.writeBuffer(gpu.kinds[kind].masks!, 0, data.buffer, data.byteOffset, data.byteLength);
    },
    forces(data) {
      queue.writeBuffer(gpu.forces!, 0, data.buffer, data.byteOffset, data.byteLength);
    },
  };
  const system = createParticleSystem(kinds, rs.dynamic, r.stats.particles, writer, gpu.pipelineNames, forces) as ParticleSystem;
  (system as { encode: SceneEffects['encode'] }).encode = (p, targets, depth) => {
    const st = system.debug;
    // With one sample the target is part B's attachment, so the fade reads the copy made between the parts.
    const view = !depth ? null : targets.sampleCount > 1 ? targets.sceneDepthView : copied!();
    if (st !== null) encodeDraws(st, gpu, rs.textures, p, view, rs.volumes?.fadeGroup);
  };
  const copied = r.forward.sampleCount === 1 && kinds.some(k => k.features.soft) ? softDepth(r, rs, system) : null;
  return system;
}

/** The frame's draws at the end of the main pass (forward-pass.ts LateDraws). */
function encodeDraws(st: SystemState, gpu: ParticleGpu, textures: RenderScene['textures'], p: GPURenderPassEncoder, depth: GPUTextureView | null, fadeGroup?: () => GPUBindGroup): void {
  const n = st.drawN;
  if (n === 0) return;
  const softOk = depth !== null && gpu.depthLayout !== null;
  let lastKind = -1, lastPipeline: GPURenderPipeline | null = null, bound0: GPUBindGroup | null = null, bound2: GPUBindGroup | null = null, fadeBound = false;
  for (let i = 0; i < n; i++) {
    const slot = st.drawSlot[i], k = st.kindOf[slot], kg = gpu.kinds[k];
    const soft = softOk && kg.softPipeline !== null;
    if (kg.frameGroup !== bound0) p.setBindGroup(0, bound0 = kg.frameGroup);
    const group2 = soft ? depthGroupFor(gpu, depth!) : kg.volumeFade ? gpu.emptyGroup : null;
    if (group2 && group2 !== bound2) {
      p.setBindGroup(2, group2);
      bound2 = group2;
    }
    if (kg.volumeFade && !fadeBound) {
      p.setBindGroup(3, fadeGroup!());
      fadeBound = true;
    }
    const pipeline = soft ? kg.softPipeline! : kg.pipeline;
    if (pipeline !== lastPipeline) { p.setPipeline(pipeline); lastPipeline = pipeline; }
    if (k !== lastKind) {
      // Only after an edit replaced the sprite.
      if (kg.texture >= 0 && textures[kg.texture] !== kg.sprite) { kg.sprite = textures[kg.texture]; kg.group = kg.bind(); }
      p.setBindGroup(1, kg.group);
      lastKind = k;
    }
    p.draw(4, st.drawCount[i], 0, st.drawFirst[i]);
  }
}
