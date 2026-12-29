// Scene.screen: the live parameters of a scene's screen hook or pass list (SceneOptions.screen). Only a scene that
// gives one loads it. The engine's scene hands it makeParamsClass: an import of its own would split params-object.ts
// into a file of its own in every 3D start.

import type { Scene } from '../engine.ts';
import { fail } from '../core/assert.ts';
import type { SceneCore } from '../render/backend.ts';
import type { ScreenParamValues } from '../render/screen-hooks.ts';
import type { makeParamsClass, Params } from './params-object.ts';

/** The live Params over one screen hook's values. */
function paramsObject(values: ScreenParamValues, paramsClass: typeof makeParamsClass): Params {
  const input = new Float64Array(4);
  const ScreenParams = paramsClass<ScreenParamValues>(values.def.params, {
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
export function screenObject(scene: Pick<SceneCore, 'chain' | 'screen'>, paramsClass: typeof makeParamsClass): Scene['screen'] {
  const chain = scene.chain, single = scene.screen?.values;
  // The values a game may set: the single hook's, or each pass's and effect's.
  const named = new Map<string, ScreenParamValues>();
  if (chain) { for (const p of [...chain.plan.passes, ...chain.plan.inputs?.effects ?? []]) named.set(p.name, p.values); }
  else if (single) named.set(single.def.name, single);
  if (named.size === 0) return null;
  type Pass = { readonly params: Params; enabled: boolean };
  const made = new Map<string, Pass>();
  const pass = (name: string): Pass => {
    const known = made.get(name);
    if (known) return known;
    const values = named.get(name);
    if (!values) return fail(`scene.screen.pass: no screen pass is called '${name}' (${[...named.keys()].join(', ')})`);
    // The pass's place in the chain: -1 for the single hook and for an effect inside the main pass, which cannot rest.
    const at = chain ? chain.plan.passes.findIndex((p) => p.name === name) : -1;
    const entry: Pass = {
      params: paramsObject(values, paramsClass),
      get enabled(): boolean {
        return at < 0 || chain!.rests.off[at] === 0;
      },
      set enabled(value: boolean) {
        if (typeof value !== 'boolean') fail(`scene.screen.pass('${name}').enabled: ${String(value)} is not true or false`);
        if (at >= 0) chain!.rests.set(at, value);
        else if (!value) fail(`scene.screen.pass('${name}').enabled: ${chain ? 'an effect inside the main pass cannot rest' : 'a screen hook outside a list cannot rest'}`);
      },
    };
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
