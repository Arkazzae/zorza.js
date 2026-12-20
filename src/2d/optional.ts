import { loadGlVariants, prepareScene } from './scene-features.ts';
import { fail } from '../core/assert.ts';
import type { EngineOptions2D } from './engine.ts';
import type { Renderer2D, RendererOptions2D } from './renderer.ts';

function checkTransparentScene(blendMask: number, emission: boolean, shapes?: readonly unknown[]): void {
  if (blendMask !== 1 || emission || shapes?.length) fail('Transparent targets require stock alpha blending');
}

function timerStats(timer: NonNullable<Renderer2D['timer']>) {
  return {
    get gpuPassMs() { return timer.samples ? timer.spanMs : null; },
    get gpuSamples() { return timer.samples; },
    get gpuSampleFrame() { return timer.sampleTag; },
  };
}

/** Validate and start just the modules selected by this engine. Surface and shader features belong to scene.ready. */
export async function loadOptions({
  text = false, transparent = false, spriteHooks, renderTargets = false, bloom: glow, timestamps,
}: EngineOptions2D) {
  if (typeof text !== 'boolean') fail('2D engine: text must be a boolean');
  if (typeof renderTargets !== 'boolean') fail('2D engine: renderTargets must be a boolean');
  if (typeof transparent !== 'boolean' || (transparent && glow)) fail('2D transparency requires a boolean flag and no bloom');
  if (transparent) renderTargets = true;
  const [textModule, targets, bloom, registration] = await Promise.all([
    text ? import('./text.ts') : undefined,
    renderTargets ? import('./targets.ts') : undefined,
    glow === undefined ? undefined : import('./bloom-options.ts'),
    spriteHooks === undefined || (Array.isArray(spriteHooks) && !spriteHooks.length) ? undefined : import('./sprite-hooks.ts'),
  ]);
  const definitions = registration?.checkSpriteHooks(spriteHooks!);
  const hooks = definitions && registration!.sceneHooks(definitions);
  const rendererOptions: RendererOptions2D = {
    glTimer: timestamps ? async record => (await import('../gpu/gl-timer.ts')).createGlTimer(record) : undefined,
    gpuTimers: timestamps ? () => import('../gpu/timestamps.ts') : undefined,
    transparent, spriteHookDefinitions: definitions, renderTargets, bloom: bloom?.bloomConfig(glow!),
    loadGlVariants: renderTargets || glow !== undefined || definitions?.size ? loadGlVariants : undefined,
  };
  if (transparent) rendererOptions.present = /* glsl */ `#version 300 es
precision highp float;
uniform highp sampler2D scene;
out vec4 fragColor;
void main(){
  vec4 v=texelFetch(scene,ivec2(gl_FragCoord.xy),0);
  vec3 c=v.a>0.?min(v.rgb/v.a,vec3(1.)):vec3(0.);
  fragColor=vec4(mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(vec3(.0031308),c)),1)*v.a;
}
`;

  const alphaMode: GPUCanvasAlphaMode = transparent ? 'premultiplied' : 'opaque';
  return {
    timerStats, checkAlpha: transparent ? checkTransparentScene : undefined, alphaMode, prepareScene, rendererOptions, hooks,
    installTargets: targets?.installTargets, bloomSetter: bloom?.bloomSetter, attachText: textModule?.attachText,
  };
}

export type Optional2D = Awaited<ReturnType<typeof loadOptions>>;
