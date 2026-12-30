// The engine asks for this module only when a scene declares emitters. Keep the two renderer-specific
// casts next to the choice of renderer. The scene's memory scope owns everything either factory creates.
import type { RenderBackend, SceneCore } from '../render/backend.ts';
import type { GlBackend } from '../render/gl/renderer.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { RenderScene } from '../render/renderer.ts';
import type { WebGpuBackend } from '../render/webgpu-backend.ts';
import type { ParticleKinds, ParticleSystemCore } from './particle-system.ts';

export { particleList } from './particle-system.ts';

export async function attachParticles(backend: RenderBackend, scene: SceneCore, kinds: ParticleKinds): Promise<ParticleSystemCore> {
  if (backend.backend === 'webgpu') {
    const { createParticles } = await import('./particles.ts');
    const target = scene as RenderScene;
    const system = await createParticles((backend as WebGpuBackend).renderer, target, kinds);
    target.effects = system;
    return system;
  }
  const { createGlParticles } = await import('./particles-gl.ts');
  const target = scene as GlRenderScene;
  const system = await createGlParticles((backend as GlBackend).particleHost, target, kinds);
  target.effects = system;
  return system;
}
