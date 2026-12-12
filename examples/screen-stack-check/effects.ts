import type { HookParamType, ScreenHookDesc } from '../../src/index.ts';

const stages = ['distort', 'grade', 'display'] as const;
type Stage = typeof stages[number];

export interface Effect {
  readonly id: string;
  readonly stage: Stage;
  readonly params?: Readonly<Record<string, HookParamType>>;
  /** Trusted WGSL function body using c (original ScreenHookIn) and value (previous result within this stage). */
  readonly body: (param: (key: string) => string) => string;
}

/** Assemble one ordinary ScreenHookDesc at load time. The engine checks its WGSL and four-vec4 budget. */
export function screenStack(name: string, effects: readonly Effect[]) {
  if (!effects.length) throw new Error('empty screen stack');
  const params: Record<string, HookParamType> = { solo: 'f32' };
  const names = new Map<string, Map<string, string>>(), ids = new Map<string, number>();
  const param = (id: string, key: string) => {
    const field = names.get(id)?.get(key);
    if (!field) throw new Error(`unknown effect parameter ${id}.${key}`);
    return field;
  };
  const solo = (id: string) => {
    const index = ids.get(id);
    if (!index) throw new Error('unknown effect ' + id);
    return index;
  };
  const code: string[] = [];
  for (const [i, fx] of effects.entries()) {
    if (!fx.id.trim() || ids.has(fx.id)) throw new Error('empty or duplicate effect ID ' + fx.id);
    if (!stages.includes(fx.stage)) throw new Error('unknown stage for ' + fx.id);
    const fields = new Map<string, string>();
    names.set(fx.id, fields);
    ids.set(fx.id, i + 1);
    for (const [key, type] of Object.entries(fx.params ?? {})) {
      const field = `fx${i}p${fields.size}`;
      fields.set(key, field);
      params[field] = type;
    }
    const type = fx.stage === 'distort' ? 'vec2f' : 'vec3f';
    const body = fx.body(key => 'c.params.' + param(fx.id, key));
    code.push(`fn effect${i}(c: ScreenHookIn, value: ${type}) -> ${type} {\n${body}\n}`);
  }
  for (const stage of stages) {
    const active = effects.filter(fx => fx.stage === stage);
    if (!active.length) continue;
    const uv = stage === 'distort';
    code.push(`fn ${stage}(c: ScreenHookIn${uv ? '' : ', sourceColor: vec3f'}) -> ${uv ? 'vec2f' : 'vec3f'} {`,
      `  var result = ${uv ? 'c.uv' : 'sourceColor'};`);
    for (const fx of active) {
      const index = solo(fx.id);
      code.push(`  if (c.params.solo == 0.0 || c.params.solo == ${index}.0) { result = effect${index - 1}(c, result); }`);
    }
    code.push('  return result;', '}');
  }
  const screen: ScreenHookDesc = { name, params, wgsl: code.join('\n') };
  return { screen, param, solo };
}

// Interleave stages, reuse local names and give two unrelated effects their own gain.
export const stack = screenStack('presentation', [
  { id: 'flash', stage: 'grade', params: { gain: 'vec3f' }, body: p => `let gain = ${p('gain')}; return value + gain;` },
  { id: 'shift', stage: 'distort', params: { pixels: 'vec2f' }, body: p => `return value + ${p('pixels')} / c.size;` },
  { id: 'band', stage: 'display', body: () => 'return select(value, vec3f(1.0) - value, c.uv.y < 0.25);' },
  { id: 'exposure', stage: 'grade', params: { gain: 'f32' }, body: p => `let gain = ${p('gain')}; return value * gain;` },
  { id: 'mirror', stage: 'distort', body: () => 'return vec2f(1.0 - value.x, value.y);' },
]);
