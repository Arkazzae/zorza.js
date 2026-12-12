// S16 `sway` on Zorza: the foliage material names a portable vertex hook (RFC 20 rung 1) that deforms each card in its
// own space and casts the deformed shadow. Each static's `user` values carry its phase and amplitude; the time is the
// material's hook parameter, set from the frame index each frame (Scene.setHookParam), so a seek reproduces the pose.

import type { Scene as EngineScene } from '../../src/engine.ts';
import type { MaterialDesc, StaticInstanceDesc } from '../../src/scene-contract/content-types.ts';
import type { HookDesc } from '../../src/render/hooks.ts';
import { SWAY, SWAY_MAX_DISPLACEMENT, swayTime } from '../shared/sway-scene.ts';
import type { Scene } from '../shared/types.ts';

const f = (x: number): string => (Number.isInteger(x) ? `${x}.0` : String(x));

/** The hook: offset = (sin(phase + t·fx)·amp, 0, cos(phase·pz + t·fz)·amp·sz) · h², h the local height over SWAY.height. */
export const SWAY_HOOK: HookDesc = {
  name: 'sway', maxDisplacement: SWAY_MAX_DISPLACEMENT, castShadows: true, params: { time: 'f32' },
  wgsl: `fn vertex(v: VertexHookIn) -> VertexHookOut {
  let h = v.position.y / ${f(SWAY.height)};
  let t = v.params.time;
  let phase = v.user.x;
  let amp = v.user.y;
  let o = vec3f(sin(phase + t * ${f(SWAY.freqX)}) * amp, 0.0, cos(phase * ${f(SWAY.phaseZ)} + t * ${f(SWAY.freqZ)}) * amp * ${f(SWAY.scaleZ)}) * (h * h);
  return VertexHookOut(v.position + o, v.normal, v.tangent);
}`,
};

/**
 * The scene's content for sway: the cards as statics, casting, each with (phase, amp) as its user values, and the
 * foliage material naming the hook (not in the hook=0 control). Returns the SceneOptions.hooks to register.
 */
export function swayContent(s: Scene, materials: MaterialDesc[], statics: StaticInstanceDesc[]): HookDesc[] {
  const sway = s.sway;
  if (!sway) return [];
  const t = sway.trs;
  for (let k = 0; k < sway.count; k++) {
    const o = k * 8;
    statics.push({
      mesh: sway.mesh, position: [t[o], t[o + 1], t[o + 2]], rotation: [t[o + 4], t[o + 5], t[o + 6], t[o + 7]], scale: t[o + 3],
      materials: [sway.material], castShadows: true, ...(sway.deform ? { user: [sway.phase[k], sway.amp[k], 0] } : {}),
    });
  }
  if (!sway.deform) return [];
  materials[sway.material] = { ...materials[sway.material], hook: SWAY_HOOK.name, hookParams: { time: 0 } };
  return [SWAY_HOOK];
}

/** Each frame's time, as the hook parameter (allocation-free). */
export function bindSway(es: EngineScene, s: Scene): ((frame: number) => void) | undefined {
  const sway = s.sway;
  if (!sway || !sway.deform) return undefined;
  const material = sway.material;
  return (frame) => es.setHookParam(material, 'time', swayTime(frame));
}
