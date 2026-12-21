// Scene.screen: the live parameters of a scene's screen hook or pass list (SceneOptions.screen). Only a scene that
// gives one loads it.

import type { Scene } from '../engine.ts';
import { fail } from '../core/assert.ts';
import type { SceneCore } from '../render/backend.ts';
import type { ScreenParamValues } from '../render/screen-hooks.ts';
import { makeParamsClass, type Params } from './params-object.ts';

/** The live Params over one screen hook's values. */
function paramsObject(values: ScreenParamValues): Params {
  const input = new Float64Array(4);
  const ScreenParams = makeParamsClass<ScreenParamValues>(values.def.params, {
    input, base: () => 0, values: v => v.data, where: v => v.def.name,
    write(v, p) {
      for (let k = 0; k < p.width; k++) {
        const x = Math.fround(input[k]), i = p.offset + k;
        if (v.data[i] !== x) { v.data[i] = x; v.dirty = true; }
      }
    },
  });
  return new ScreenParams(values);
}

/** `scene.screen` of a built scene, or null when it has no values a game may set. */
export function screenObject(scene: Pick<SceneCore, 'chain' | 'screen'>): Scene['screen'] {
  const chain = scene.chain, single = scene.screen?.values;
  // The values a game may set: the single hook's, or each pass's but water's, which the Water object writes.
  const named = new Map<string, ScreenParamValues>();
  if (chain) { for (const p of chain.plan.passes) if (!p.values.water) named.set(p.name, p.values); }
  else if (single && !single.water) named.set(single.def.name, single);
  if (named.size === 0) return null;
  const made = new Map<string, { readonly params: Params }>();
  const pass = (name: string): { readonly params: Params } => {
    const known = made.get(name);
    if (known) return known;
    const values = named.get(name);
    if (!values) return fail(`scene.screen.pass: no screen pass is called '${name}' (${[...named.keys()].join(', ')})`);
    const entry = { params: paramsObject(values) };
    made.set(name, entry);
    return entry;
  };
  // `params` is the one pass's whose hook declares parameters, or the only pass's: a field, so reading it each
  // frame allocates nothing.
  const declared = [...named].filter(([, v]) => v.def.params.length > 0).map(([name]) => name);
  if (declared.length > 1) {
    return {
      get params(): Params {
        return fail(`scene.screen.params: several passes have parameters; use scene.screen.pass(name) (${declared.join(', ')})`);
      },
      pass,
    };
  }
  return { params: pass(declared[0] ?? [...named.keys()][0]).params, pass };
}
