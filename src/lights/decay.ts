// A lamp whose light does not fall off with the square of the distance: today's term times distance^(2 - decay), so the
// intensity stays the light at one metre and the range still ends it. The exponent sits in the lamp's header behind the
// light records (shapes.ts), and the texts load with the first scene that has such a lamp.

import { fail } from '../core/assert.ts';
import type { LightDesc } from '../scene-contract/content-types.ts';
import { LAMP_DECAY, loadLamps, type LampShape, type LampText, type ShapedLight } from './shapes.ts';
import { finite3, positive } from './shape-checks.ts';

/** The fastest fall-off taken: beyond it a lamp is a dot with no reach. */
const MOST = 4;

const TEXT: LampText = {
  bit: LAMP_DECAY,
  replaces: false,
  line: '    if (light.info.x > 255u) { radiance *= lampDecayOf(light.info.x, d2); }\n',
  wgsl: async () => (await import('../../shaders/lamp-decay.wgsl.ts')).LAMP_DECAY_WGSL,
  glsl: async () => (await import('../../shaders/gl/lamp-decay.glsl.ts')).LAMP_DECAY_GLSL,
};

/** No data behind the header of a plain lamp, shared by all of them. */
const NONE = new Float32Array(0);

/**
 * The same lamp with another fall-off, for `SceneContent.lights`: a point light, a spot light, or what `iesLight` or
 * `projectorLight` returns. Its light is intensity / distance^decay, inside the window that ends it at `range`; 2 is
 * the physical square, and returns the lamp as it is. The decay is fixed when the scene is made: `addLight` refuses such
 * a lamp. Everything else about it stays live.
 *
 * `lights: [withDecay({ kind: 'spot', position: [0, 2, 0], direction: [0, 0, -1], innerAngle: 0.2, outerAngle: 0.5, range: 12, intensity: 8 }, 1.54)]`
 */
export function withDecay(light: LightDesc, decay: number): LightDesc {
  if (!(positive(decay, 'withDecay: decay') <= MOST)) fail(`withDecay: decay must be at most ${MOST}, not ${decay}`);
  const shape = (light as Partial<ShapedLight>).shape;
  if (shape?.decay !== undefined) fail('withDecay: the light has a decay already; wrap the plain light once');
  const kind: string = light.kind;
  if (kind !== 'point' && kind !== 'spot' && kind !== 'ies' && kind !== 'projector') {
    fail(`withDecay: a ${kind} light takes no decay; point, spot, profile and picture lights do`);
  }
  if (decay === 2) return light;
  if (shape !== undefined) return { ...light, shape: { ...shape, decay: { text: TEXT, value: decay } } } as unknown as LightDesc;
  const local = light as { position?: ArrayLike<number>; range?: number };
  finite3(local.position!, 'withDecay: position');
  positive(local.range!, 'withDecay: range');
  const plain: LampShape = {
    // loadLamps puts the kind back. Until then nothing that reads descriptions takes it for a lamp of the square.
    kind: kind as 'point' | 'spot', text: TEXT, data: NONE, numbers: [0, 0, 0], up: [0, 1, 0], dims: [0, 0],
    decay: { text: TEXT, value: decay },
  };
  return { ...light, kind: `${kind} with decay`, shape: plain, lamp: loadLamps } as unknown as LightDesc;
}
