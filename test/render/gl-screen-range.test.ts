// Range compression across the stages of a WebGL 2 pass list without float targets: a pass decodes what it reads by
// how its writer stored it (c / (1 + max(c)) before the output pass, the value itself after it), not by its own stage.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { composeGlScreenPass } from '../../src/render/gl/screen-chain.ts';
import { planScreenChain } from '../../src/render/screen-chain-plan.ts';

const hook = (name: string, body: string) => ({ name, wgsl: body });
const GLOW = hook('glow', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return max(hdr - vec3f(1.0), vec3f(0.0)); }');
const MIX = hook('mix', 'fn grade(c: ScreenHookIn, hdr: vec3f) -> vec3f { return hdr + glowAt(c.uv).rgb; }');
const SHOW = hook('show', 'fn display(c: ScreenHookIn, color: vec3f) -> vec3f { return color + glowAt(c.uv).rgb; }');

/** The body of the function that reads the pass's first named source, one statement a line. */
const read = (text: string): string => /vec4 screenInputRead0\(vec2 uv\) \{\n([\s\S]*?)\n\}/.exec(text)![1].trim();

test('a pass after the output decodes a range-compressed source; one of the writer\'s stage reads it as before', async () => {
  const plan = await planScreenChain([
    { name: 'glow', hook: GLOW, output: { scale: 0.5 } },
    { name: 'mix', hook: MIX, inputs: { glow: 'glow' } },
    { name: 'show', hook: SHOW, stage: 'after-output', inputs: { glow: 'glow' } },
  ], { engineNames: new Set(), fogSpace: null, maxTextures: 16, floatTargets: false, maxSize: 4096 }, new Map(), null);
  const text = (name: string, rangeCompressed: boolean): string =>
    composeGlScreenPass(plan, plan.passes.find((p) => p.name === name)!, { rangeCompressed, transparent: false });
  assert.equal(read(text('mix', true)), 'return vec4(decodeScene(screenInputTap0(uv).rgb), screenInputTap0(uv).a);');
  // Stored 2 / 3 for a value of 2: the reader divides by 1 - max(c) again, though its own stage compresses nothing.
  const show = read(text('show', true));
  assert.equal(show, 'vec3 stored = screenInputTap0(uv).rgb;\n  return vec4(stored / max(1.0 - max(stored.r, max(stored.g, stored.b)), 1.0 / 256.0), screenInputTap0(uv).a);');
  // Float targets: nothing is compressed, and the text is the same as ever.
  assert.equal(read(text('show', false)), read(text('mix', false)));
  assert.equal(read(text('show', false)), 'return vec4(decodeScene(screenInputTap0(uv).rgb), screenInputTap0(uv).a);');
});
